import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { openDatabase } from '../src/db.ts';
import { runWrappedProcess } from '../src/runner.ts';
import { startServer } from '../src/server.ts';
import type {
  EventRecord,
  RunRecord,
  TraceDetail,
  TraceRecord,
} from '../src/types.ts';
import {
  flush as tsFlush,
  init as tsInit,
  reset as tsReset,
  step as tsStep,
} from '../helpers/ts/ldbg.ts';
import { buildTraceDebugSummary } from '../web/src/api.ts';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const DIST_CLI_JS = path.join(REPO_ROOT, 'dist', 'src', 'cli.js');
const DIST_WEB_DIR = path.join(REPO_ROOT, 'dist', 'web');
const DIST_WEB_INDEX = path.join(DIST_WEB_DIR, 'index.html');
const PY_HELPER_DIR = path.join(REPO_ROOT, 'helpers', 'python');

function makeTempDir(t: test.TestContext, prefix = 'ldbg-e2e-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function initTempGitRepo(dir: string, branch = 'feature/rag-fix'): string {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'E2E Test',
    GIT_AUTHOR_EMAIL: 'e2e@example.com',
    GIT_COMMITTER_NAME: 'E2E Test',
    GIT_COMMITTER_EMAIL: 'e2e@example.com',
  };
  execFileSync('git', ['init', '-b', branch], { cwd: dir, env: gitEnv });
  fs.writeFileSync(path.join(dir, 'app.py'), '# initial\n', 'utf8');
  execFileSync('git', ['add', 'app.py'], { cwd: dir, env: gitEnv });
  execFileSync('git', ['commit', '-m', 'initial commit'], {
    cwd: dir,
    env: gitEnv,
  });
  const shortSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: dir,
    env: gitEnv,
    encoding: 'utf8',
  }).trim();
  // Dirty the working tree so gitDirty is captured as true.
  fs.writeFileSync(path.join(dir, 'app.py'), '# modified\n', 'utf8');
  return shortSha;
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to resolve ephemeral port')));
        return;
      }
      const port = addr.port;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function createStreamingLineWaiter(
  stream: PassThrough,
  pattern: RegExp,
  timeoutMs = 10_000,
): { promise: Promise<RegExpExecArray>; getOutput: () => string } {
  const chunks: Buffer[] = [];
  let buffer = '';
  let settled = false;

  const promise = new Promise<RegExpExecArray>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(
        new Error(
          `Timed out waiting for ${pattern.source}. Captured stdout:\n${buffer}`,
        ),
      );
    }, timeoutMs);
    timer.unref();

    stream.on('data', (chunk: Buffer) => {
      chunks.push(Buffer.from(chunk));
      buffer += chunk.toString('utf8');
      if (settled) return;
      for (const line of buffer.split('\n')) {
        const match = pattern.exec(line.trim());
        if (match) {
          settled = true;
          clearTimeout(timer);
          resolve(match);
          return;
        }
      }
    });
  });

  return {
    promise,
    getOutput: () => Buffer.concat(chunks).toString('utf8'),
  };
}

test('built dist/web and dist/src/cli.js exist and server serves Web UI HTML and assets', async (t) => {
  assert.equal(
    fs.existsSync(DIST_CLI_JS),
    true,
    `Expected built CLI entrypoint at ${DIST_CLI_JS}`,
  );
  assert.equal(
    fs.existsSync(DIST_WEB_INDEX),
    true,
    `Expected built Web UI index.html at ${DIST_WEB_INDEX}`,
  );

  const dir = makeTempDir(t, 'ldbg-e2e-web-');
  const db = openDatabase(path.join(dir, 'ldbg.db'));
  const srv = await startServer({
    db,
    port: 0,
    host: '127.0.0.1',
    webDistDir: DIST_WEB_DIR,
    retentionIntervalMs: 0,
  });
  t.after(async () => {
    await srv.close();
    db.close();
  });

  const indexRes = await fetch(`${srv.url}/`);
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.headers.get('content-type') ?? '', /text\/html/i);
  const html = await indexRes.text();
  assert.match(html, /<div id="root"><\/div>/);

  const scriptMatch = /src="(\/assets\/[^"]+\.js)"/.exec(html);
  assert.ok(scriptMatch, `Expected Vite JS asset reference in HTML:\n${html}`);
  const jsRes = await fetch(`${srv.url}${scriptMatch[1]}`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('content-type') ?? '', /javascript/i);

  const api404 = await fetch(`${srv.url}/v1/nonexistent`);
  assert.equal(api404.status, 404);
});

test('compiled CLI serves MCP over stdio and exits cleanly', { timeout: 10_000 }, async (t) => {
  const ldbgHome = makeTempDir(t, 'ldbg-e2e-mcp-home-');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_CLI_JS, 'mcp'],
    env: { PATH: process.env.PATH ?? '', LDBG_HOME: ldbgHome, LDBG_DB_PATH: '', LDBG_URL: '' },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'ldbg-compiled-test', version: '1.0.0' });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  t.after(async () => { await transport.close(); });

  await client.connect(transport);
  const child = (transport as unknown as { _process: ChildProcess })._process;
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  assert.equal((await client.listTools()).tools.length, 16);
  const startedAt = Date.now();
  await client.close();
  assert.deepEqual(await exit, { code: 0, signal: null });
  assert.ok(Date.now() - startedAt < 2000, 'MCP server did not exit within 2 seconds');
  assert.doesNotMatch(stderr, /ExperimentalWarning/);
});

test('compiled dist/src/cli.js daemon serves compiled dist/web UI over HTTP', async (t) => {
  assert.equal(fs.existsSync(DIST_CLI_JS), true);
  assert.equal(fs.existsSync(DIST_WEB_INDEX), true);

  const ldbgHome = makeTempDir(t, 'ldbg-e2e-cli-home-');
  const port = await getFreePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LDBG_HOME: ldbgHome,
  };
  delete env.LDBG_DB_PATH;
  delete env.LDBG_URL;

  t.after(async () => {
    const pidFile = path.join(ldbgHome, 'ldbg.pid');
    if (fs.existsSync(pidFile)) {
      try {
        await execFileAsync(process.execPath, [DIST_CLI_JS, 'stop'], {
          env,
          timeout: 10_000,
        });
      } catch {
        const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Already exited.
          }
        }
      }
    }
  });

  const startRes = await execFileAsync(
    process.execPath,
    [DIST_CLI_JS, 'start', '--port', String(port), '--bg'],
    { env, timeout: 10_000 },
  );
  assert.equal(startRes.stderr.includes('ExperimentalWarning'), false);

  const rootRes = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(rootRes.status, 200);
  assert.match(rootRes.headers.get('content-type') ?? '', /text\/html/i);
  assert.match(await rootRes.text(), /<div id="root"><\/div>/);

  const healthRes = await fetch(`http://127.0.0.1:${port}/v1/health`);
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as { ok: boolean };
  assert.equal(health.ok, true);

  await execFileAsync(process.execPath, [DIST_CLI_JS, 'stop'], {
    env,
    timeout: 10_000,
  });
});

test('end-to-end browser TS span + traceparent + wrapped Python ldbg.py script correlate into one trace with git metadata', async (t) => {
  assert.equal(
    fs.existsSync(DIST_WEB_INDEX),
    true,
    `Expected built Web UI index.html at ${DIST_WEB_INDEX}`,
  );

  const workDir = makeTempDir(t, 'ldbg-e2e-flow-');
  const dbDir = makeTempDir(t, 'ldbg-e2e-db-');
  const nonGitDir = makeTempDir(t, 'ldbg-e2e-browser-');
  const gitCommit = initTempGitRepo(workDir, 'feature/rag-fix');
  const project = `e2e-rag-${path.basename(workDir)}`;

  const db = openDatabase(path.join(dbDir, 'ldbg.db'));
  const srv = await startServer({
    db,
    port: 0,
    host: '127.0.0.1',
    webDistDir: DIST_WEB_DIR,
    retentionIntervalMs: 0,
  });
  t.after(async () => {
    await srv.close();
    db.close();
  });

  // Real Python HTTP + ASGI middleware script wrapped by runWrappedProcess.
  const pyScriptPath = path.join(workDir, 'server.py');
  fs.writeFileSync(
    pyScriptPath,
    `
import asyncio
import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, ${JSON.stringify(PY_HELPER_DIR)})
import ldbg

ldbg.init()

async def rag_app(scope, receive, send):
    with ldbg.step("retrieve", kind="rag", input={"query": "how does ldbg correlate?"}) as ret:
        vec = [float(i) * 0.1 for i in range(64)]
        chunks = [{"doc": "arch.md", "score": 0.94, "text": "Traceparent links browser and Python spans."}]
        ret.set_output({"chunks": chunks, "query_embedding": vec})
        ldbg.log("retrieved chunks", count=len(chunks))

    with ldbg.step("generate", kind="llm", input={"chunks": 1}) as gen:
        gen.set_meta({"model": "local-llm", "temperature": 0.2})
        gen.set_output({"answer": "Via W3C traceparent headers."})

    body = json.dumps({"answer": "Via W3C traceparent headers."}).encode("utf-8")
    await send({
        "type": "http.response.start",
        "status": 200,
        "headers": [(b"content-type", b"application/json")],
    })
    await send({"type": "http.response.body", "body": body})

wrapped_app = ldbg.asgi_middleware(rag_app)

class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        req_body = self.rfile.read(length) if length > 0 else b""
        raw_headers = [
            (k.lower().encode("latin-1"), v.encode("latin-1"))
            for k, v in self.headers.items()
        ]
        scope = {
            "type": "http",
            "method": "POST",
            "path": self.path.split("?", 1)[0],
            "headers": raw_headers,
        }
        status_holder = [200]
        resp_chunks = []

        async def receive():
            return {"type": "http.request", "body": req_body, "more_body": False}

        async def send(message):
            if message["type"] == "http.response.start":
                status_holder[0] = message["status"]
            elif message["type"] == "http.response.body":
                resp_chunks.append(message.get("body", b""))

        asyncio.run(wrapped_app(scope, receive, send))
        payload = b"".join(resp_chunks)
        self.send_response(status_holder[0])
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, format, *args):
        return

srv = HTTPServer(("127.0.0.1", 0), Handler)
print(f"READY {srv.server_port}", flush=True)
srv.handle_request()
srv.server_close()
ldbg.flush(1.0)
print("PY_DONE", flush=True)
`.trimStart(),
    'utf8',
  );

  const outStream = new PassThrough();
  const errStream = new PassThrough();
  const readyWaiter = createStreamingLineWaiter(outStream, /^READY (\d+)$/);

  const pyProcessPromise = runWrappedProcess({
    command: 'python3',
    args: [pyScriptPath],
    project,
    collectorUrl: srv.url,
    cwd: workDir,
    streamStdout: outStream,
    streamStderr: errStream,
  });

  const readyMatch = await readyWaiter.promise;
  const pyPort = Number(readyMatch[1]);
  assert.ok(Number.isInteger(pyPort) && pyPort > 0);

  // Shim browser window environment in TS helper so fetch creates a [browser] span
  // and injects traceparent onto the loopback request to the Python server.
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const origCwd = process.cwd();

  g.window = {
    location: {
      origin: 'http://localhost:5173',
      href: 'http://localhost:5173/',
    },
  };
  t.after(() => {
    tsReset();
    if (prevWindow === undefined) {
      delete g.window;
    } else {
      g.window = prevWindow;
    }
  });

  // Initialize browser helper outside git so git metadata comes solely from the Python/CLI run backfill.
  process.chdir(nonGitDir);
  try {
    tsInit({ project, url: srv.url, captureFetch: true });
  } finally {
    process.chdir(origCwd);
  }

  const responsePayload = await tsStep(
    'ui_ask_question',
    async () => {
      const res = await fetch(`http://127.0.0.1:${pyPort}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'how does ldbg correlate?' }),
      });
      assert.equal(res.status, 200);
      return (await res.json()) as { answer: string };
    },
    { kind: 'browser', input: { question: 'how does ldbg correlate?' } },
  );
  assert.equal(responsePayload.answer, 'Via W3C traceparent headers.');

  await tsFlush(1000);
  const exitCode = await pyProcessPromise;
  assert.equal(exitCode, 0, `Python process failed:\n${readyWaiter.getOutput()}`);

  // Verify /v1/traces links browser + Python spans under one trace with backfilled git metadata.
  const tracesRes = await fetch(
    `${srv.url}/v1/traces?project=${encodeURIComponent(project)}`,
  );
  assert.equal(tracesRes.status, 200);
  const { traces } = (await tracesRes.json()) as { traces: TraceRecord[] };
  assert.equal(traces.length, 1);

  const trace = traces[0];
  assert.equal(trace.name, 'ui_ask_question');
  assert.equal(trace.status, 'ok');
  assert.equal(trace.gitBranch, 'feature/rag-fix');
  assert.equal(trace.gitCommit, gitCommit);
  assert.equal(trace.gitDirty, true);
  assert.equal(trace.spanCount, 5);

  // Verify /v1/traces/:traceId returns full parent -> child span tree across browser & Python.
  const detailRes = await fetch(`${srv.url}/v1/traces/${trace.traceId}`);
  assert.equal(detailRes.status, 200);
  const detail = (await detailRes.json()) as TraceDetail;

  const uiSpan = detail.spans.find((s) => s.name === 'ui_ask_question');
  const fetchSpan = detail.spans.find(
    (s) => s.kind === 'browser' && s.name.includes('/chat'),
  );
  const httpSpan = detail.spans.find(
    (s) => s.kind === 'http' && s.name === 'POST /chat',
  );
  const retrieveSpan = detail.spans.find(
    (s) => s.kind === 'rag' && s.name === 'retrieve',
  );
  const generateSpan = detail.spans.find(
    (s) => s.kind === 'llm' && s.name === 'generate',
  );

  assert.ok(uiSpan, 'Missing root ui_ask_question browser span');
  assert.ok(fetchSpan, 'Missing browser fetch span');
  assert.ok(httpSpan, 'Missing Python ASGI http span');
  assert.ok(retrieveSpan, 'Missing Python rag retrieve span');
  assert.ok(generateSpan, 'Missing Python llm generate span');

  assert.equal(uiSpan.parentSpanId, null);
  assert.equal(fetchSpan.parentSpanId, uiSpan.spanId);
  assert.equal(httpSpan.parentSpanId, fetchSpan.spanId);
  assert.equal(retrieveSpan.parentSpanId, httpSpan.spanId);
  assert.equal(generateSpan.parentSpanId, httpSpan.spanId);

  const retrieveOut = retrieveSpan.output as {
    chunks: Array<{ doc: string }>;
    query_embedding: { __ldbg: string; len: number };
  };
  assert.equal(retrieveOut.chunks[0].doc, 'arch.md');
  assert.equal(retrieveOut.query_embedding.__ldbg, 'vector');
  assert.equal(retrieveOut.query_embedding.len, 64);

  assert.equal(generateSpan.meta?.model, 'local-llm');
  assert.equal(generateSpan.meta?.temperature, 0.2);

  // Verify attached SDK log event and wrapped stdout events.
  assert.ok(
    detail.events.some(
      (ev) =>
        ev.message === 'retrieved chunks' && ev.spanId === retrieveSpan.spanId,
    ),
  );

  const runsRes = await fetch(
    `${srv.url}/v1/runs?project=${encodeURIComponent(project)}`,
  );
  const { runs } = (await runsRes.json()) as { runs: RunRecord[] };
  assert.ok(runs.some((r) => r.runtime === 'browser'));
  assert.ok(runs.some((r) => r.runtime === 'cli' && r.gitCommit === gitCommit));

  const eventsRes = await fetch(
    `${srv.url}/v1/events?project=${encodeURIComponent(project)}&source=stdout`,
  );
  const { events: stdoutEvents } = (await eventsRes.json()) as {
    events: EventRecord[];
  };
  assert.ok(stdoutEvents.some((e) => e.message === 'PY_DONE'));
});

test('buildTraceDebugSummary indents concurrent nested sibling spans in DFS tree order with orphan/cycle fallback', () => {
  const traceId = 'a'.repeat(32);
  const trace: TraceRecord = {
    traceId,
    runId: 'run-dfs',
    project: 'dfs-proj',
    name: 'root_op',
    status: 'ok',
    startedAt: 1000,
    durationMs: 100,
    spanCount: 8,
    errorCount: 0,
    burstCount: 1,
    loopDetected: false,
  };

  // Arriving flat sorted by startedAt ASC (concurrent branches A and B interleaved)
  const spans: TraceDetail['spans'] = [
    {
      spanId: 'root',
      traceId,
      parentSpanId: null,
      runId: 'run-dfs',
      project: 'dfs-proj',
      kind: 'browser',
      name: 'root_op',
      status: 'ok',
      startedAt: 1000,
      durationMs: 100,
    },
    {
      spanId: 'branch_a',
      traceId,
      parentSpanId: 'root',
      runId: 'run-dfs',
      project: 'dfs-proj',
      kind: 'http',
      name: 'branch_a',
      status: 'ok',
      startedAt: 1010,
      durationMs: 80,
    },
    {
      spanId: 'branch_b',
      traceId,
      parentSpanId: 'root',
      runId: 'run-dfs',
      project: 'dfs-proj',
      kind: 'http',
      name: 'branch_b',
      status: 'ok',
      startedAt: 1015,
      durationMs: 70,
    },
    {
      spanId: 'child_a1',
      traceId,
      parentSpanId: 'branch_a',
      runId: 'run-dfs',
      project: 'dfs-proj',
      kind: 'rag',
      name: 'child_a1',
      status: 'ok',
      startedAt: 1020,
      durationMs: 20,
    },
    {
      spanId: 'child_b1',
      traceId,
      parentSpanId: 'branch_b',
      runId: 'run-dfs',
      project: 'dfs-proj',
      kind: 'llm',
      name: 'child_b1',
      status: 'ok',
      startedAt: 1025,
      durationMs: 30,
    },
    {
      spanId: 'child_a2',
      traceId,
      parentSpanId: 'branch_a',
      runId: 'run-dfs',
      project: 'dfs-proj',
      kind: 'fn',
      name: 'child_a2',
      status: 'ok',
      startedAt: 1030,
      durationMs: 15,
    },
    {
      spanId: 'orphan_span',
      traceId,
      parentSpanId: 'missing_parent',
      runId: 'run-dfs',
      project: 'dfs-proj',
      kind: 'fn',
      name: 'orphan_span',
      status: 'ok',
      startedAt: 1040,
      durationMs: 5,
    },
    {
      spanId: 'cyc_1',
      traceId,
      parentSpanId: 'cyc_2',
      runId: 'run-dfs',
      project: 'dfs-proj',
      kind: 'fn',
      name: 'cyc_1',
      status: 'ok',
      startedAt: 1050,
      durationMs: 5,
    },
    {
      spanId: 'cyc_2',
      traceId,
      parentSpanId: 'cyc_1',
      runId: 'run-dfs',
      project: 'dfs-proj',
      kind: 'fn',
      name: 'cyc_2',
      status: 'ok',
      startedAt: 1055,
      durationMs: 5,
    },
  ];

  const md = buildTraceDebugSummary({ trace, spans, events: [] });
  const treeSection = md.split('#### Span Tree\n')[1].split('\n\n#### ')[0].split('\n');

  assert.equal(treeSection.length, 9);
  assert.ok(treeSection[0].startsWith('- [browser] `root_op`'));
  assert.ok(treeSection[1].startsWith('  - [http] `branch_a`'));
  assert.ok(treeSection[2].startsWith('    - [rag] `child_a1`'));
  assert.ok(treeSection[3].startsWith('    - [fn] `child_a2`'));
  assert.ok(treeSection[4].startsWith('  - [http] `branch_b`'));
  assert.ok(treeSection[5].startsWith('    - [llm] `child_b1`'));
  assert.ok(treeSection[6].startsWith('- [fn] `orphan_span`'));
  assert.ok(treeSection[7].startsWith('- [fn] `cyc_1`'));
  assert.ok(treeSection[8].startsWith('  - [fn] `cyc_2`'));
});
