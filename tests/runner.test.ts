import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { openDatabase } from '../src/db.ts';
import { detectProjectContext } from '../src/git.ts';
import {
  StackTraceAccumulator,
  runWrappedProcess,
  stripAnsi,
} from '../src/runner.ts';
import { startServer } from '../src/server.ts';
import type { EventRecord, RunRecord, TraceDetail } from '../src/types.ts';

function makeTempDir(t: test.TestContext, prefix = 'ldbg-runner-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function collectStream(stream: PassThrough): () => string {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  return () => Buffer.concat(chunks).toString('utf8');
}

test('stripAnsi strips ANSI color, cursor, and OSC sequences cleanly without mangling text', () => {
  const colored =
    '\x1b[31mERROR\x1b[0m: \x1b[1;38;5;196mboom\x1b[39;22m at \x1b]8;;file:///app/index.ts\x07index.ts:12\x1b]8;;\x07\x1b[K';
  assert.equal(stripAnsi(colored), 'ERROR: boom at index.ts:12');

  const plainJson = '{"level":"warn","msg":"slow query","ms":210}';
  assert.equal(stripAnsi(plainJson), plainJson);
});

test('detectProjectContext detects git repo metadata and falls back gracefully outside git', (t) => {
  const nonGitDir = makeTempDir(t, 'ldbg-nongit-');
  const nonGitCtx = detectProjectContext(nonGitDir);
  assert.equal(nonGitCtx.rootDir, fs.realpathSync(nonGitDir));
  assert.equal(nonGitCtx.project, path.basename(nonGitDir));
  assert.equal(nonGitCtx.gitBranch, null);
  assert.equal(nonGitCtx.gitCommit, null);
  assert.equal(nonGitCtx.gitDirty, false);

  const explicitNonGit = detectProjectContext(nonGitDir, 'custom-name');
  assert.equal(explicitNonGit.project, 'custom-name');

  const repoDir = makeTempDir(t, 'ldbg-git-');
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: gitEnv });
  fs.writeFileSync(path.join(repoDir, 'app.py'), 'print("ok")\n');
  execFileSync('git', ['add', 'app.py'], { cwd: repoDir, env: gitEnv });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, env: gitEnv });

  const subDir = path.join(repoDir, 'nested');
  fs.mkdirSync(subDir);

  const cleanCtx = detectProjectContext(subDir);
  assert.equal(cleanCtx.rootDir, fs.realpathSync(repoDir));
  assert.equal(cleanCtx.project, path.basename(repoDir));
  assert.equal(cleanCtx.gitBranch, 'main');
  assert.ok(cleanCtx.gitCommit && cleanCtx.gitCommit.length >= 7);
  assert.equal(cleanCtx.gitDirty, false);

  fs.writeFileSync(path.join(repoDir, 'app.py'), 'print("dirty")\n');
  const dirtyCtx = detectProjectContext(subDir, 'my-proj');
  assert.equal(dirtyCtx.project, 'my-proj');
  assert.equal(dirtyCtx.gitDirty, true);
});

test('StackTraceAccumulator folds split-chunk Python tracebacks into one error event with innermost project frame', () => {
  const emitted: EventRecord[] = [];
  const acc = new StackTraceAccumulator({
    runId: 'run-py',
    project: 'py-app',
    rootDir: '/workspace/py-app',
    idleFlushMs: 150,
    onEvents: (events) => emitted.push(...events),
  });

  const pyTrace = [
    '\x1b[31mTraceback (most recent call last):\x1b[0m',
    '  File "/workspace/py-app/main.py", line 10, in <module>',
    '    run()',
    '  File "/workspace/py-app/rag/retrieve.py", line 42, in retrieve',
    '    client.fetch()',
    '  File "/usr/lib/python3.11/site-packages/httpx/client.py", line 201, in fetch',
    '    raise RuntimeError("timeout")',
    'RuntimeError: timeout',
    'normal line after trace',
    '',
  ].join('\n');

  // Split mid-line across arbitrary chunks
  acc.push('stderr', pyTrace.slice(0, 22));
  acc.push('stderr', pyTrace.slice(22, 95));
  acc.push('stderr', pyTrace.slice(95, 190));
  acc.push('stderr', pyTrace.slice(190));
  acc.flush();

  assert.equal(emitted.length, 2);
  const errEv = emitted[0];
  assert.equal(errEv.level, 'error');
  assert.equal(errEv.source, 'stderr');
  assert.ok(errEv.message.startsWith('Traceback (most recent call last):'));
  assert.ok(errEv.message.includes('RuntimeError: timeout'));
  assert.equal(errEv.sourceFile, '/workspace/py-app/rag/retrieve.py');
  assert.equal(errEv.sourceLine, 42);

  assert.equal(emitted[1].message, 'normal line after trace');
  assert.equal(emitted[1].level, 'error');
});

test('StackTraceAccumulator folds split-chunk Node stack traces and falls back to first frame when no project frame exists', async () => {
  const emitted: EventRecord[] = [];
  const acc = new StackTraceAccumulator({
    runId: 'run-js',
    project: 'js-app',
    rootDir: '/workspace/js-app',
    idleFlushMs: 60,
    onEvents: (events) => emitted.push(...events),
  });

  const nodeTrace = [
    'TypeError: Cannot read properties of undefined',
    '    at validate (/workspace/js-app/node_modules/zod/index.js:88:12)',
    '    at parseInput (/workspace/js-app/src/handler.ts:27:9)',
    '    at main (/workspace/js-app/src/index.ts:5:3)',
    '    at node:internal/process/task_queues:95:5',
    '',
  ].join('\n');

  // Feed split mid-line without a trailing normal line to verify idle flush too
  acc.push('stderr', nodeTrace.slice(0, 30));
  acc.push('stderr', nodeTrace.slice(30, 120));
  acc.push('stderr', nodeTrace.slice(120));

  await new Promise((r) => setTimeout(r, 100));

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].level, 'error');
  assert.ok(emitted[0].message.includes('TypeError: Cannot read properties'));
  assert.ok(emitted[0].message.includes('at main (/workspace/js-app/src/index.ts:5:3)'));
  assert.equal(emitted[0].sourceFile, '/workspace/js-app/src/handler.ts');
  assert.equal(emitted[0].sourceLine, 27);

  // When only external/internal frames exist, fall back to the first frame
  const fallbackEvents: EventRecord[] = [];
  const acc2 = new StackTraceAccumulator({
    runId: 'run-js-2',
    project: 'js-app',
    rootDir: '/workspace/js-app',
    idleFlushMs: 150,
    onEvents: (events) => fallbackEvents.push(...events),
  });
  acc2.push(
    'stderr',
    [
      'Error: internal failure',
      '    at Module._compile (node:internal/modules/cjs/loader:1358:14)',
      '    at external (/other/node_modules/pkg/index.js:12:4)',
      '',
    ].join('\n'),
  );
  acc2.flush();

  assert.equal(fallbackEvents.length, 1);
  assert.equal(fallbackEvents[0].sourceFile, 'node:internal/modules/cjs/loader');
  assert.equal(fallbackEvents[0].sourceLine, 1358);
});

test('StackTraceAccumulator parses structured JSON stdout lines into level and data', () => {
  const emitted: EventRecord[] = [];
  const acc = new StackTraceAccumulator({
    runId: 'run-json',
    project: 'json-app',
    onEvents: (events) => emitted.push(...events),
  });

  acc.push(
    'stdout',
    '{"level":"warn","msg":"slow query","ms":210}\n{"level":"debug","message":"cache hit","key":"k1"}\nplain stdout\n',
  );
  acc.flush();

  assert.equal(emitted.length, 3);
  assert.equal(emitted[0].level, 'warn');
  assert.equal(emitted[0].source, 'stdout');
  assert.equal(emitted[0].message, 'slow query');
  assert.deepEqual(emitted[0].data, {
    level: 'warn',
    msg: 'slow query',
    ms: 210,
  });

  assert.equal(emitted[1].level, 'debug');
  assert.equal(emitted[1].message, 'cache hit');
  assert.deepEqual(emitted[1].data, {
    level: 'debug',
    message: 'cache hit',
    key: 'k1',
  });

  assert.equal(emitted[2].level, 'info');
  assert.equal(emitted[2].message, 'plain stdout');
  assert.equal(emitted[2].data, undefined);
});

test('runWrappedProcess executes child, sets LDBG env vars, tees streams, and synthesizes cli trace', async (t) => {
  const dir = makeTempDir(t, 'ldbg-wrap-');
  const db = openDatabase(path.join(dir, 'ldbg.db'));
  const srv = await startServer({ db, port: 0, host: '127.0.0.1' });
  t.after(async () => {
    await srv.close();
    db.close();
  });

  const outStream = new PassThrough();
  const errStream = new PassThrough();
  const getOut = collectStream(outStream);
  const getErr = collectStream(errStream);

  const code = await runWrappedProcess({
    command: process.execPath,
    args: [
      '-e',
      "console.log('hi'); console.log(JSON.stringify({url: process.env.LDBG_URL, project: process.env.LDBG_PROJECT, runId: process.env.LDBG_RUN_ID})); console.error('boom');",
    ],
    project: 'wrap-proj',
    collectorUrl: srv.url,
    cwd: dir,
    streamStdout: outStream,
    streamStderr: errStream,
  });

  assert.equal(code, 0);

  const stdoutText = getOut();
  const stderrText = getErr();
  assert.ok(stdoutText.includes('hi\n'));
  assert.ok(stderrText.includes('boom\n'));

  const envLine = stdoutText
    .trim()
    .split('\n')
    .find((line) => line.startsWith('{'));
  assert.ok(envLine, 'expected env JSON line in child stdout');
  const childEnv = JSON.parse(envLine) as {
    url: string;
    project: string;
    runId: string;
  };
  assert.equal(childEnv.url, srv.url);
  assert.equal(childEnv.project, 'wrap-proj');
  assert.ok(childEnv.runId && childEnv.runId.length >= 16);

  const runsRes = await fetch(`${srv.url}/v1/runs?project=wrap-proj`);
  assert.equal(runsRes.status, 200);
  const { runs } = (await runsRes.json()) as { runs: RunRecord[] };
  assert.equal(runs.length, 1);
  assert.equal(runs[0].id, childEnv.runId);
  assert.equal(runs[0].runtime, 'cli');
  assert.equal(runs[0].exitCode, 0);

  const tracesRes = await fetch(`${srv.url}/v1/traces?runId=${childEnv.runId}`);
  assert.equal(tracesRes.status, 200);
  const { traces } = (await tracesRes.json()) as { traces: Array<{ traceId: string }> };
  assert.equal(traces.length, 1);

  const detailRes = await fetch(`${srv.url}/v1/traces/${traces[0].traceId}`);
  assert.equal(detailRes.status, 200);
  const detail = (await detailRes.json()) as TraceDetail;
  assert.equal(detail.spans[0].kind, 'cli');
  assert.ok(detail.events.some((e) => e.source === 'stdout' && e.message === 'hi'));
  assert.ok(
    detail.events.some(
      (e) => e.source === 'stderr' && e.level === 'error' && e.message === 'boom',
    ),
  );
});

test('runWrappedProcess returns child exit code even when collector is unreachable', async (t) => {
  const dir = makeTempDir(t, 'ldbg-offline-');
  const outStream = new PassThrough();
  const errStream = new PassThrough();
  const getOut = collectStream(outStream);
  const getErr = collectStream(errStream);

  const code = await runWrappedProcess({
    command: process.execPath,
    args: ['-e', "console.log('still runs'); console.error('err'); process.exit(7);"],
    project: 'offline-proj',
    collectorUrl: 'http://127.0.0.1:1',
    cwd: dir,
    streamStdout: outStream,
    streamStderr: errStream,
  });

  assert.equal(code, 7);
  assert.ok(getOut().includes('still runs'));
  assert.ok(getErr().includes('err'));
});

test('StackTraceAccumulator decodes UTF-8 multi-byte characters split across Buffer chunks', () => {
  const emitted: EventRecord[] = [];
  const acc = new StackTraceAccumulator({
    runId: 'run-utf8',
    project: 'utf8-app',
    onEvents: (events) => emitted.push(...events),
  });

  const buf = Buffer.from('status: 🚀 ok\n', 'utf8');
  const splitAt = buf.indexOf(0xf0) + 2; // Split inside 4-byte rocket emoji
  acc.push('stdout', buf.subarray(0, splitAt));
  acc.push('stdout', buf.subarray(splitAt));
  acc.flush();

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].message, 'status: 🚀 ok');
});

test('runWrappedProcess maps signal exit to 128+signal and handles missing binaries cleanly', async (t) => {
  const dir = makeTempDir(t, 'ldbg-sig-');
  const outStream = new PassThrough();
  const errStream = new PassThrough();

  const sigCode = await runWrappedProcess({
    command: process.execPath,
    args: ['-e', "process.kill(process.pid, 'SIGTERM')"],
    project: 'sig-proj',
    collectorUrl: 'http://127.0.0.1:1',
    cwd: dir,
    streamStdout: outStream,
    streamStderr: errStream,
  });
  assert.equal(sigCode, 128 + os.constants.signals.SIGTERM);

  const errOut = new PassThrough();
  const errText = collectStream(errOut);
  const enoentCode = await runWrappedProcess({
    command: path.join(dir, 'definitely-missing-binary'),
    args: [],
    project: 'enoent-proj',
    collectorUrl: 'http://127.0.0.1:1',
    cwd: dir,
    streamStdout: new PassThrough(),
    streamStderr: errOut,
  });
  assert.equal(enoentCode, 1);
  assert.ok(errText().length > 0);
});

test('runWrappedProcess chunks large noisy event bursts below server 4MB limit without 413 drops', async (t) => {
  const dir = makeTempDir(t, 'ldbg-burst-chunk-');
  const db = openDatabase(path.join(dir, 'ldbg.db'));
  const srv = await startServer({
    db,
    port: 0,
    host: '127.0.0.1',
    retentionIntervalMs: 0,
  });
  t.after(async () => {
    await srv.close();
    db.close();
  });

  // Emit 160 distinct 32KB stdout lines (> 5.1 MB total, exceeding 4MB MAX_BODY_BYTES if unchunked).
  const scriptPath = path.join(dir, 'noisy.mjs');
  fs.writeFileSync(
    scriptPath,
    `const pad = 'x'.repeat(32 * 1024);
for (let i = 0; i < 160; i++) {
  process.stdout.write('line-' + i + '-' + pad + '\\n');
}
`,
    'utf8',
  );

  const outStream = new PassThrough();
  const errStream = new PassThrough();
  const code = await runWrappedProcess({
    command: process.execPath,
    args: [scriptPath],
    project: 'noisy-chunk-proj',
    collectorUrl: srv.url,
    cwd: dir,
    streamStdout: outStream,
    streamStderr: errStream,
  });

  assert.equal(code, 0);

  const events = db.queryEvents({
    project: 'noisy-chunk-proj',
    source: 'stdout',
    limit: 500,
  });
  assert.equal(events.length, 160);
});

test('runWrappedProcess caps queuedEvents at 5000 by dropping oldest on overflow', async (t) => {
  const dir = makeTempDir(t, 'ldbg-overflow-cap-');
  const receivedMessages: string[] = [];
  let sawFirstEventsPost = false;

  const mockSrv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/ingest') {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          events?: Array<{ message: string }>;
        };
        if (payload.events && payload.events.length > 0) {
          for (const ev of payload.events) {
            receivedMessages.push(ev.message);
          }
          if (!sawFirstEventsPost) {
            sawFirstEventsPost = true;
            setTimeout(() => {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end('{"ok":true,"traceIds":[]}');
            }, 100);
            return;
          }
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true,"traceIds":[]}');
    });
  });

  await new Promise<void>((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const addr = mockSrv.address();
  assert.ok(addr && typeof addr !== 'string');
  const url = `http://127.0.0.1:${addr.port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => mockSrv.close(() => resolve()));
  });

  const scriptPath = path.join(dir, 'flood.mjs');
  fs.writeFileSync(
    scriptPath,
    `const lines = [];
for (let i = 0; i < 5500; i++) lines.push('msg-' + i + '\\n');
process.stdout.write(lines.join(''));
`,
    'utf8',
  );

  const code = await runWrappedProcess({
    command: process.execPath,
    args: [scriptPath],
    project: 'overflow-proj',
    collectorUrl: url,
    cwd: dir,
    streamStdout: new PassThrough(),
    streamStderr: new PassThrough(),
  });

  assert.equal(code, 0);
  assert.ok(
    receivedMessages.length <= 5100,
    `expected overflow cap to bound delivered events, got ${receivedMessages.length}`,
  );
  assert.ok(receivedMessages.includes('msg-5499'));
});
