import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db.ts';

function makeTempDbPath(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ldbg-db-test-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return path.join(dir, 'ldbg.db');
}

test('ingest stores runs/traces/spans/events, sanitizes payloads, backfills git metadata, and preserves error status out of order', (t) => {
  const dbPath = makeTempDbPath(t);
  const db = openDatabase(dbPath);
  t.after(() => db.close());

  const t1 = 'a'.repeat(32);
  const sBrowser = '1'.repeat(16);
  const sRag = '2'.repeat(16);

  const first = db.ingest({
    run: {
      id: 'run-browser',
      project: 'rag-app',
      runtime: 'browser',
      startedAt: 1000,
    },
    traces: [
      {
        traceId: t1,
        runId: 'run-browser',
        project: 'rag-app',
        name: 'POST /chat',
        status: 'running',
        startedAt: 1000,
      },
    ],
    spans: [
      {
        spanId: sBrowser,
        traceId: t1,
        parentSpanId: null,
        runId: 'run-browser',
        project: 'rag-app',
        kind: 'browser',
        name: 'fetch POST /chat',
        status: 'running',
        startedAt: 1000,
      },
    ],
  });
  assert.deepEqual(first.traceIds, [t1]);
  assert.ok(first.deltas.some((d) => d.kind === 'trace' && d.traceId === t1));

  // Backend span arrives with error + git metadata + dense vector + secrets
  db.ingest({
    run: {
      id: 'run-py',
      project: 'rag-app',
      rootDir: '/tmp/rag-app',
      gitBranch: 'main',
      gitCommit: 'a3f9c12',
      gitDirty: true,
      runtime: 'python',
      startedAt: 900,
    },
    spans: [
      {
        spanId: sRag,
        traceId: t1,
        parentSpanId: sBrowser,
        runId: 'run-py',
        project: 'rag-app',
        kind: 'rag',
        name: 'retrieve',
        status: 'error',
        startedAt: 1015,
        durationMs: 45,
        sourceFile: 'ret.py',
        sourceLine: 21,
        input: {
          embedding: Array.from({ length: 64 }, (_, i) => i * 0.1),
          apiKey: 'secret-key-xyz',
        },
        error: { message: 'Vector store timeout with Bearer secret-jwt' },
      },
    ],
    events: [
      {
        runId: 'run-py',
        traceId: t1,
        spanId: sRag,
        project: 'rag-app',
        level: 'error',
        source: 'sdk',
        message: 'Auth failed Bearer tok-123 and sk-proj-abcdefghij',
        createdAt: 1055,
      },
    ],
  });

  // Later, browser root span & trace finish with 'ok' out of order
  db.ingest({
    traces: [
      {
        traceId: t1,
        runId: 'run-browser',
        project: 'rag-app',
        name: 'POST /chat',
        status: 'ok',
        startedAt: 1000,
        durationMs: 250,
      },
    ],
    spans: [
      {
        spanId: sBrowser,
        traceId: t1,
        parentSpanId: null,
        runId: 'run-browser',
        project: 'rag-app',
        kind: 'browser',
        name: 'fetch POST /chat',
        status: 'ok',
        startedAt: 1000,
        durationMs: 250,
      },
    ],
  });

  const detail = db.getTraceDetail(t1);
  assert.ok(detail);
  assert.equal(detail.trace.status, 'error');
  assert.equal(detail.trace.gitBranch, 'main');
  assert.equal(detail.trace.gitCommit, 'a3f9c12');
  assert.equal(detail.trace.gitDirty, true);
  assert.equal(detail.trace.spanCount, 2);
  assert.ok(detail.trace.errorCount >= 1);
  assert.equal(detail.trace.durationMs, 250);

  const ragSpan = detail.spans.find((s) => s.spanId === sRag);
  assert.ok(ragSpan);
  const ragInput = ragSpan.input as Record<string, unknown>;
  assert.equal((ragInput.embedding as Record<string, unknown>).__ldbg, 'vector');
  assert.equal(ragInput.apiKey, '[REDACTED]');
  assert.ok(!JSON.stringify(ragSpan.error).includes('secret-jwt'));

  assert.equal(detail.events.length, 1);
  assert.ok(!detail.events[0].message.includes('tok-123'));
  assert.ok(!detail.events[0].message.includes('sk-proj-abcdefghij'));
});

test('queryTraces matches participating child span runId and auto-creates parent trace when only spans arrive', (t) => {
  const db = openDatabase(makeTempDbPath(t));
  t.after(() => db.close());

  const crossTraceId = 'b'.repeat(32);
  db.ingest({
    run: {
      id: 'browser-1',
      project: 'fullstack',
      runtime: 'browser',
      startedAt: 1000,
    },
    traces: [
      {
        traceId: crossTraceId,
        runId: 'browser-1',
        project: 'fullstack',
        name: 'click: Ask',
        status: 'ok',
        startedAt: 1000,
        durationMs: 120,
      },
    ],
  });

  db.ingest({
    run: {
      id: 'backend-1',
      project: 'fullstack',
      runtime: 'python',
      gitBranch: 'feat/rag',
      gitCommit: 'deadbeef',
      gitDirty: false,
      startedAt: 950,
    },
    spans: [
      {
        spanId: 'a'.repeat(16),
        traceId: crossTraceId,
        parentSpanId: null,
        runId: 'backend-1',
        project: 'fullstack',
        kind: 'http',
        name: 'POST /ask',
        status: 'ok',
        startedAt: 1010,
        durationMs: 90,
      },
    ],
  });

  const backendTraces = db.queryTraces({ runId: 'backend-1' });
  assert.equal(backendTraces.length, 1);
  assert.equal(backendTraces[0].traceId, crossTraceId);
  assert.equal(backendTraces[0].gitCommit, 'deadbeef');

  // Span-only ingest without explicit traces array (child arrives before root)
  const autoTraceId = 'c'.repeat(32);
  db.ingest({
    spans: [
      {
        spanId: '3'.repeat(16),
        traceId: autoTraceId,
        parentSpanId: '4'.repeat(16),
        runId: 'backend-1',
        project: 'fullstack',
        kind: 'llm',
        name: 'generate',
        status: 'ok',
        startedAt: 2020,
        durationMs: 80,
      },
    ],
  });
  db.ingest({
    spans: [
      {
        spanId: '4'.repeat(16),
        traceId: autoTraceId,
        parentSpanId: null,
        runId: 'backend-1',
        project: 'fullstack',
        kind: 'http',
        name: 'POST /generate',
        status: 'ok',
        startedAt: 2000,
        durationMs: 140,
      },
    ],
  });

  const autoDetail = db.getTraceDetail(autoTraceId);
  assert.ok(autoDetail);
  assert.equal(autoDetail.trace.name, 'POST /generate');
  assert.equal(autoDetail.trace.startedAt, 2000);
  assert.equal(autoDetail.trace.durationMs, 140);
  assert.equal(autoDetail.trace.spanCount, 2);
  assert.equal(autoDetail.trace.status, 'ok');
  assert.equal(autoDetail.trace.gitBranch, 'feat/rag');
});

test('FTS5 search handles punctuation (routes.py:48, foo-bar, unmatched quotes) safely', (t) => {
  const db = openDatabase(makeTempDbPath(t));
  t.after(() => db.close());

  const traceId = 'd'.repeat(32);
  db.ingest({
    run: {
      id: 'run-fts',
      project: 'search-app',
      runtime: 'python',
      startedAt: 5000,
    },
    traces: [
      {
        traceId,
        runId: 'run-fts',
        project: 'search-app',
        name: 'POST /items',
        status: 'error',
        startedAt: 5000,
        durationMs: 50,
      },
    ],
    spans: [
      {
        spanId: '5'.repeat(16),
        traceId,
        parentSpanId: null,
        runId: 'run-fts',
        project: 'search-app',
        kind: 'http',
        name: 'handle_items',
        status: 'error',
        startedAt: 5000,
        durationMs: 50,
        sourceFile: 'routes.py',
        sourceLine: 48,
        error: { message: 'foo-bar parser hit unmatched " token' },
      },
    ],
    events: [
      {
        runId: 'run-fts',
        traceId,
        project: 'search-app',
        level: 'error',
        source: 'stderr',
        message: 'ValueError at routes.py:48 in foo-bar unmatched " quote',
        sourceFile: 'routes.py',
        sourceLine: 48,
        createdAt: 5010,
      },
    ],
  });

  for (const q of ['routes.py:48', 'foo-bar', 'unmatched "']) {
    const traces = db.queryTraces({ q });
    assert.equal(traces.length, 1, `expected trace match for q=${q}`);
    assert.equal(traces[0].traceId, traceId);

    const events = db.queryEvents({ q });
    assert.equal(events.length, 1, `expected event match for q=${q}`);
  }

  // Pure quote should not throw FTS5 syntax error
  assert.doesNotThrow(() => db.queryTraces({ q: '"' }));
  assert.doesNotThrow(() => db.queryEvents({ q: '"' }));
  assert.deepEqual(db.queryTraces({ q: '"' }), []);
  assert.deepEqual(db.queryEvents({ q: '"' }), []);
});

test('burst collapsing preserves <=10 repeats and collapses >=11 identical traces and events into 1 row', (t) => {
  const db = openDatabase(makeTempDbPath(t));
  t.after(() => db.close());

  db.ingest({
    run: {
      id: 'run-burst',
      project: 'loop-app',
      runtime: 'node',
      startedAt: 10_000,
    },
  });

  // 3 normal repeats within 2s stay 3 separate traces
  for (let i = 0; i < 3; i++) {
    db.ingest({
      traces: [
        {
          traceId: `1${String(i).padStart(31, '0')}`,
          runId: 'run-burst',
          project: 'loop-app',
          name: 'GET /normal',
          status: 'ok',
          startedAt: 10_000 + i * 20,
          durationMs: 5,
        },
      ],
    });
  }
  const normalTraces = db.queryTraces({ project: 'loop-app', q: 'normal' });
  assert.equal(normalTraces.length, 3);
  assert.ok(normalTraces.every((tr) => (tr.burstCount ?? 1) === 1 && !tr.loopDetected));

  // 15 identical error traces within 2 seconds collapse into 1 row with burstCount >= 11 and loopDetected = true
  for (let i = 0; i < 15; i++) {
    const tid = `2${String(i).padStart(31, '0')}`;
    db.ingest({
      traces: [
        {
          traceId: tid,
          runId: 'run-burst',
          project: 'loop-app',
          name: 'useEffect retry',
          status: 'error',
          startedAt: 12_000 + i * 50,
          durationMs: 3,
        },
      ],
      spans: [
        {
          spanId: `a${String(i).padStart(15, '0')}`,
          traceId: tid,
          parentSpanId: null,
          runId: 'run-burst',
          project: 'loop-app',
          kind: 'fn',
          name: 'useEffect retry',
          status: 'error',
          startedAt: 12_000 + i * 50,
          durationMs: 3,
          error: { message: 'ECONNREFUSED' },
        },
      ],
    });
  }

  const loopTraces = db.queryTraces({ project: 'loop-app', status: 'error' });
  assert.equal(loopTraces.length, 1);
  assert.ok((loopTraces[0].burstCount ?? 0) >= 11);
  assert.equal(loopTraces[0].burstCount, 15);
  assert.equal(loopTraces[0].loopDetected, true);

  // Outside 2s window creates a new trace row
  db.ingest({
    traces: [
      {
        traceId: `3${'0'.repeat(31)}`,
        runId: 'run-burst',
        project: 'loop-app',
        name: 'useEffect retry',
        status: 'error',
        startedAt: 15_000,
        durationMs: 3,
      },
    ],
    spans: [
      {
        spanId: `b${'0'.repeat(15)}`,
        traceId: `3${'0'.repeat(31)}`,
        parentSpanId: null,
        runId: 'run-burst',
        project: 'loop-app',
        kind: 'fn',
        name: 'useEffect retry',
        status: 'error',
        startedAt: 15_000,
        durationMs: 3,
        error: { message: 'ECONNREFUSED' },
      },
    ],
  });
  assert.equal(db.queryTraces({ project: 'loop-app', status: 'error' }).length, 2);

  // 15 identical standalone events within 2s collapse into 1 event row with burstCount >= 11
  for (let i = 0; i < 15; i++) {
    db.ingest({
      events: [
        {
          runId: 'run-burst',
          project: 'loop-app',
          level: 'warn',
          source: 'stdout',
          message: 'Retrying request...',
          createdAt: 20_000 + i * 40,
        },
      ],
    });
  }
  const loopEvents = db.queryEvents({ project: 'loop-app', level: 'warn' });
  assert.equal(loopEvents.length, 1);
  assert.equal(loopEvents[0].burstCount, 15);
});

test('finishRun synthesizes a cli trace when no SDK traces exist and skips synthesis when SDK traces exist', (t) => {
  const db = openDatabase(makeTempDbPath(t));
  t.after(() => db.close());

  // CLI run without SDK traces
  db.ingest({
    run: {
      id: 'cli-plain',
      project: 'eval-script',
      gitBranch: 'main',
      gitCommit: '1122334',
      gitDirty: false,
      runtime: 'cli',
      startedAt: 10_000,
    },
    events: [
      {
        runId: 'cli-plain',
        project: 'eval-script',
        level: 'info',
        source: 'stdout',
        message: 'Running eval...',
        createdAt: 10_100,
      },
      {
        runId: 'cli-plain',
        project: 'eval-script',
        level: 'error',
        source: 'stderr',
        message: 'AssertionError in eval.py:42',
        sourceFile: 'eval.py',
        sourceLine: 42,
        createdAt: 10_500,
      },
    ],
  });

  const resPlain = db.finishRun('cli-plain', { endedAt: 11_200, exitCode: 1 });
  assert.ok(resPlain.synthesizedTraceId);
  assert.match(resPlain.synthesizedTraceId, /^[0-9a-f]{32}$/);

  const detail = db.getTraceDetail(resPlain.synthesizedTraceId);
  assert.ok(detail);
  assert.equal(detail.trace.name, 'script: eval-script');
  assert.equal(detail.trace.status, 'error');
  assert.equal(detail.trace.durationMs, 1200);
  assert.equal(detail.trace.spanCount, 1);
  assert.equal(detail.trace.gitCommit, '1122334');
  assert.equal(detail.spans.length, 1);
  assert.equal(detail.spans[0].kind, 'cli');
  assert.equal(detail.spans[0].sourceFile, 'eval.py');
  assert.equal(detail.spans[0].sourceLine, 42);
  assert.equal(detail.events.length, 2);
  assert.equal(detail.events[0].traceId, resPlain.synthesizedTraceId);

  // CLI run WITH SDK traces does NOT synthesize a cli trace
  db.ingest({
    run: {
      id: 'cli-sdk',
      project: 'sdk-script',
      runtime: 'cli',
      startedAt: 20_000,
    },
    traces: [
      {
        traceId: 'e'.repeat(32),
        runId: 'cli-sdk',
        project: 'sdk-script',
        name: 'pipeline',
        status: 'ok',
        startedAt: 20_100,
        durationMs: 300,
      },
    ],
  });
  const resSdk = db.finishRun('cli-sdk', { endedAt: 20_500, exitCode: 0 });
  assert.equal(resSdk.synthesizedTraceId, null);
  assert.equal(db.queryTraces({ runId: 'cli-sdk' }).length, 1);

  const runs = db.listRuns('eval-script');
  assert.equal(runs[0].exitCode, 1);
  assert.equal(runs[0].endedAt, 11_200);
});

test('pruneRetention removes expired records, trims oldest completed runs when exceeding maxDbBytes, and supports clearData/getHealth/listProjects', (t) => {
  const dbPath = makeTempDbPath(t);
  const db = openDatabase(dbPath);
  t.after(() => db.close());

  const now = Date.now();
  const nineDaysAgo = now - 9 * 86_400_000;

  // Old data (> 7 days)
  db.ingest({
    run: {
      id: 'run-old',
      project: 'old-proj',
      runtime: 'python',
      startedAt: nineDaysAgo,
      endedAt: nineDaysAgo + 100,
      exitCode: 0,
    },
    traces: [
      {
        traceId: 'f'.repeat(32),
        runId: 'run-old',
        project: 'old-proj',
        name: 'old trace',
        status: 'ok',
        startedAt: nineDaysAgo,
        durationMs: 50,
      },
    ],
    events: [
      {
        runId: 'run-old',
        traceId: 'f'.repeat(32),
        project: 'old-proj',
        level: 'info',
        source: 'sdk',
        message: 'old event',
        createdAt: nineDaysAgo,
      },
    ],
  });

  // Recent completed runs with large payloads to exceed a small byte threshold
  const bigChunk = 'x'.repeat(25_000);
  for (let i = 0; i < 4; i++) {
    const rid = `run-completed-${i}`;
    const tid = `9${String(i).padStart(31, '0')}`;
    db.ingest({
      run: {
        id: rid,
        project: 'active-proj',
        runtime: 'node',
        startedAt: now - (10 - i) * 1000,
        endedAt: now - (10 - i) * 1000 + 200,
        exitCode: 0,
      },
      traces: [
        {
          traceId: tid,
          runId: rid,
          project: 'active-proj',
          name: `job-${i}`,
          status: 'ok',
          startedAt: now - (10 - i) * 1000,
          durationMs: 200,
        },
      ],
      spans: [
        {
          spanId: `9${String(i).padStart(15, '0')}`,
          traceId: tid,
          parentSpanId: null,
          runId: rid,
          project: 'active-proj',
          kind: 'fn',
          name: `job-${i}`,
          status: 'ok',
          startedAt: now - (10 - i) * 1000,
          durationMs: 200,
          output: { payload: `${bigChunk}-${i}` },
        },
      ],
      events: [
        {
          runId: rid,
          traceId: tid,
          project: 'active-proj',
          level: 'info',
          source: 'sdk',
          message: `event-${i} ${bigChunk}`,
          createdAt: now - (10 - i) * 1000,
        },
      ],
    });
  }

  // Active (unended) run should not be trimmed ahead of completed runs
  db.ingest({
    run: {
      id: 'run-active',
      project: 'active-proj',
      runtime: 'python',
      startedAt: now - 500,
    },
    traces: [
      {
        traceId: '8'.repeat(32),
        runId: 'run-active',
        project: 'active-proj',
        name: 'live-handler',
        status: 'ok',
        startedAt: now - 500,
        durationMs: 10,
      },
    ],
  });

  // First prune by age only (large maxBytes)
  const ageOnly = db.pruneRetention(7, 500 * 1024 * 1024);
  assert.equal(ageOnly.deletedTraces, 1);
  assert.equal(ageOnly.deletedEvents, 1);
  assert.equal(db.getTraceDetail('f'.repeat(32)), null);

  // Now prune with tight maxBytes below current DB size so oldest completed runs get trimmed
  db.close();
  const sizeBefore = fs.statSync(dbPath).size;
  const db2 = openDatabase(dbPath);
  t.after(() => db2.close());

  const targetMaxBytes = Math.max(40_000, Math.floor(sizeBefore * 0.65));
  const sizePruned = db2.pruneRetention(7, targetMaxBytes);
  assert.ok(sizePruned.deletedTraces >= 1);
  assert.ok(sizePruned.deletedEvents >= 1);
  assert.equal(db2.getTraceDetail(`9${'0'.repeat(31)}`), null);
  assert.ok(db2.getTraceDetail('8'.repeat(32)));

  // Check listProjects & getHealth & clearData
  const projects = db2.listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0].project, 'active-proj');

  const health = db2.getHealth();
  assert.equal(health.ok, true);
  assert.equal(health.dbPath, dbPath);
  assert.ok(health.counts.traces >= 1);

  db2.clearData({ all: true });
  const afterClear = db2.getHealth();
  assert.equal(afterClear.counts.runs, 0);
  assert.equal(afterClear.counts.traces, 0);
  assert.equal(afterClear.counts.spans, 0);
  assert.equal(afterClear.counts.events, 0);
  assert.deepEqual(db2.queryTraces({ q: 'live-handler' }), []);
});

test('supports :memory:, env-var default dbPath resolution, query filters/pagination, clearData scopes, and finishRun edge cases', (t) => {
  const memDb = openDatabase(':memory:');
  t.after(() => memDb.close());

  memDb.ingest({
    run: {
      id: 'mem-cli-ok',
      project: 'mem-proj',
      runtime: 'cli',
      gitCommit: 'c0ffee1',
      startedAt: 1000,
    },
    events: [
      {
        runId: 'mem-cli-ok',
        project: 'mem-proj',
        level: 'info',
        source: 'stdout',
        message: 'all good',
        createdAt: 1100,
      },
    ],
  });
  const okRes = memDb.finishRun('mem-cli-ok', { endedAt: 1500, exitCode: 0 });
  assert.ok(okRes.synthesizedTraceId);
  const okDetail = memDb.getTraceDetail(okRes.synthesizedTraceId);
  assert.ok(okDetail);
  assert.equal(okDetail.trace.status, 'ok');
  assert.equal(okDetail.trace.name, 'script: mem-proj');

  // Non-cli run & missing run should not synthesize cli trace
  memDb.ingest({
    run: { id: 'mem-py', project: 'mem-proj', runtime: 'python', startedAt: 2000 },
  });
  assert.equal(
    memDb.finishRun('mem-py', { endedAt: 2200, exitCode: 0 }).synthesizedTraceId,
    null,
  );
  assert.equal(
    memDb.finishRun('does-not-exist', { endedAt: 2200, exitCode: 1 })
      .synthesizedTraceId,
    null,
  );
  assert.equal(memDb.getTraceDetail('missing-trace'), null);

  // Query filters & pagination across projects
  memDb.ingest({
    run: {
      id: 'mem-other',
      project: 'other-proj',
      runtime: 'node',
      gitCommit: 'dead999',
      startedAt: 3000,
    },
    traces: [
      {
        traceId: '7'.repeat(32),
        runId: 'mem-other',
        project: 'other-proj',
        name: 'job-a',
        status: 'ok',
        startedAt: 3000,
        durationMs: 10,
      },
      {
        traceId: '6'.repeat(32),
        runId: 'mem-other',
        project: 'other-proj',
        name: 'job-b',
        status: 'error',
        startedAt: 3100,
        durationMs: 20,
      },
    ],
    events: [
      {
        runId: 'mem-other',
        project: 'other-proj',
        level: 'debug',
        source: 'sdk',
        message: 'ev-1',
        createdAt: 3050,
      },
      {
        runId: 'mem-other',
        project: 'other-proj',
        level: 'error',
        source: 'unhandled_error',
        message: 'ev-2',
        createdAt: 3150,
      },
    ],
  });

  assert.equal(memDb.queryTraces({ gitCommit: 'dead999' }).length, 2);
  assert.equal(memDb.queryTraces({ project: 'other-proj', sinceMs: 3050 }).length, 1);
  assert.equal(
    memDb.queryTraces({ project: 'other-proj', limit: 1, offset: 1 })[0].traceId,
    '7'.repeat(32),
  );
  assert.equal(
    memDb.queryEvents({
      project: 'other-proj',
      source: 'unhandled_error',
      level: 'error',
      sinceMs: 3100,
    }).length,
    1,
  );

  // Span-only burst collapsing without explicit traces array
  for (let i = 0; i < 12; i++) {
    memDb.ingest({
      spans: [
        {
          spanId: `c${String(i).padStart(15, '0')}`,
          traceId: `5${String(i).padStart(31, '0')}`,
          parentSpanId: null,
          runId: 'mem-py',
          project: 'mem-proj',
          kind: 'fn',
          name: 'span-only-loop',
          status: 'error',
          startedAt: 5000 + i * 10,
          durationMs: 5,
          error: 'boom',
        },
      ],
    });
  }
  const spanLoop = memDb.queryTraces({ project: 'mem-proj', status: 'error' });
  assert.equal(spanLoop.length, 1);
  assert.equal(spanLoop[0].burstCount, 12);
  assert.equal(spanLoop[0].loopDetected, true);

  // Scoped clearData by runId and project
  memDb.clearData({ runId: 'mem-cli-ok' });
  assert.equal(memDb.queryTraces({ runId: 'mem-cli-ok' }).length, 0);
  assert.equal(memDb.queryTraces({ project: 'other-proj' }).length, 2);

  memDb.clearData({ project: 'other-proj' });
  assert.equal(memDb.queryTraces({ project: 'other-proj' }).length, 0);
  assert.equal(memDb.queryTraces({ project: 'mem-proj' }).length, 1);

  // Env var default path resolution (LDBG_HOME and LDBG_DB_PATH)
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ldbg-home-'));
  const prevHome = process.env.LDBG_HOME;
  const prevDbPath = process.env.LDBG_DB_PATH;
  t.after(() => {
    if (prevHome === undefined) delete process.env.LDBG_HOME;
    else process.env.LDBG_HOME = prevHome;
    if (prevDbPath === undefined) delete process.env.LDBG_DB_PATH;
    else process.env.LDBG_DB_PATH = prevDbPath;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  delete process.env.LDBG_DB_PATH;
  process.env.LDBG_HOME = tmpHome;
  const homeDb = openDatabase();
  assert.equal(homeDb.getHealth().dbPath, path.join(tmpHome, 'ldbg.db'));
  homeDb.close();

  const customEnvPath = path.join(tmpHome, 'nested', 'custom.db');
  process.env.LDBG_DB_PATH = customEnvPath;
  const envDb = openDatabase();
  assert.equal(envDb.getHealth().dbPath, customEnvPath);
  envDb.close();
});

test('pruneRetention vacuums age-freed pages before size trimming so valid recent runs survive', (t) => {
  const dbPath = makeTempDbPath(t);
  const db = openDatabase(dbPath);
  t.after(() => db.close());

  const now = Date.now();
  const expiredTs = now - 9 * 86_400_000;
  const bigChunk = 'y'.repeat(30_000);

  for (let i = 0; i < 4; i++) {
    const rid = `expired-run-${i}`;
    const tid = `a${String(i).padStart(31, '0')}`;
    db.ingest({
      run: {
        id: rid,
        project: 'prune-vacuum',
        runtime: 'python',
        startedAt: expiredTs + i * 100,
        endedAt: expiredTs + i * 100 + 50,
        exitCode: 0,
      },
      traces: [
        {
          traceId: tid,
          runId: rid,
          project: 'prune-vacuum',
          name: `old-${i}`,
          status: 'ok',
          startedAt: expiredTs + i * 100,
          durationMs: 50,
        },
      ],
      spans: [
        {
          spanId: `b${String(i).padStart(15, '0')}`,
          traceId: tid,
          parentSpanId: null,
          runId: rid,
          project: 'prune-vacuum',
          kind: 'fn',
          name: `old-${i}`,
          status: 'ok',
          startedAt: expiredTs + i * 100,
          durationMs: 50,
          output: { chunk: `${bigChunk}-${i}` },
        },
      ],
      events: [
        {
          runId: rid,
          traceId: tid,
          project: 'prune-vacuum',
          level: 'info',
          source: 'sdk',
          message: `old-msg-${i} ${bigChunk}`,
          createdAt: expiredTs + i * 100,
        },
      ],
    });
  }

  const recentTraceId = 'f'.repeat(32);
  db.ingest({
    run: {
      id: 'recent-valid-run',
      project: 'prune-vacuum',
      runtime: 'node',
      startedAt: now - 2000,
      endedAt: now - 1000,
      exitCode: 0,
    },
    traces: [
      {
        traceId: recentTraceId,
        runId: 'recent-valid-run',
        project: 'prune-vacuum',
        name: 'recent-valid',
        status: 'ok',
        startedAt: now - 2000,
        durationMs: 100,
      },
    ],
  });

  db.close();
  const sizeBefore = fs.statSync(dbPath).size;
  const db2 = openDatabase(dbPath);
  t.after(() => db2.close());

  const targetMaxBytes = Math.floor(sizeBefore * 0.6);
  const res = db2.pruneRetention(7, targetMaxBytes);
  assert.equal(res.deletedTraces, 4);
  assert.equal(res.deletedEvents, 4);
  assert.ok(
    db2.getTraceDetail(recentTraceId),
    'recent valid completed run should survive when age pruning frees enough space',
  );
  assert.ok(fs.statSync(dbPath).size <= targetMaxBytes);
});

test('collapsedTraceRedirects evicts expired and oldest entries beyond MAX_BURST_CACHE', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());

  db.ingest({
    run: {
      id: 'run-redir-cap',
      project: 'redir-app',
      runtime: 'node',
      startedAt: 10_000,
    },
  });

  // Ingest 4150 identical traces in one batch inside the 2s burst window:
  // traces 10..4149 (4140 > 4096) are collapsed and recorded in collapsedTraceRedirects.
  const traces = [];
  for (let i = 0; i < 4150; i++) {
    traces.push({
      traceId: `d${String(i).padStart(31, '0')}`,
      runId: 'run-redir-cap',
      project: 'redir-app',
      name: 'sustained-loop',
      status: 'error' as const,
      startedAt: 10_000,
      durationMs: 1,
    });
  }
  db.ingest({ traces });

  const collapsed = db.queryTraces({ project: 'redir-app' });
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].burstCount, 4150);

  // Newest collapsed trace ID (4149) is still tracked in collapsedTraceRedirects within TTL
  const recentDupId = `d${String(4149).padStart(31, '0')}`;
  db.ingest({
    traces: [
      {
        traceId: recentDupId,
        runId: 'run-redir-cap',
        project: 'redir-app',
        name: 'follow-up-recent',
        status: 'ok',
        startedAt: 11_000,
        durationMs: 2,
      },
    ],
  });
  assert.equal(db.getTraceDetail(recentDupId), null);

  // Earliest collapsed trace ID (10) was evicted when cache exceeded 4096
  const evictedDupId = `d${String(10).padStart(31, '0')}`;
  db.ingest({
    traces: [
      {
        traceId: evictedDupId,
        runId: 'run-redir-cap',
        project: 'redir-app',
        name: 'follow-up-evicted',
        status: 'ok',
        startedAt: 11_000,
        durationMs: 2,
      },
    ],
  });
  assert.ok(
    db.getTraceDetail(evictedDupId),
    'oldest redirect entry beyond MAX_BURST_CACHE should be evicted',
  );

  // After TTL (> 10s), recentDupId also expires from collapsedTraceRedirects
  db.ingest({
    traces: [
      {
        traceId: recentDupId,
        runId: 'run-redir-cap',
        project: 'redir-app',
        name: 'follow-up-after-ttl',
        status: 'ok',
        startedAt: 25_000,
        durationMs: 2,
      },
    ],
  });
  assert.ok(db.getTraceDetail(recentDupId));
});

test('db.ingest preserves LLM token metrics and pre-capped helper strings/arrays end-to-end', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());

  const preTruncated = `${'z'.repeat(262_144)} [truncated 42 chars]`;
  const preCappedArr = [
    ...Array.from({ length: 50 }, (_, i) => `chunk-${i}`),
    '... (+18 more)',
  ];
  const traceId = 'e'.repeat(32);

  db.ingest({
    run: {
      id: 'run-llm-metrics',
      project: 'llm-proj',
      runtime: 'python',
      startedAt: 1000,
    },
    spans: [
      {
        spanId: '1'.repeat(16),
        traceId,
        parentSpanId: null,
        runId: 'run-llm-metrics',
        project: 'llm-proj',
        kind: 'llm',
        name: 'generate',
        status: 'ok',
        startedAt: 1000,
        durationMs: 50,
        input: { prompt: preTruncated, chunks: preCappedArr },
        meta: {
          prompt_tokens: 120,
          completion_tokens: 35,
          max_tokens: 512,
          tokenCount: 155,
          auth_token: 'secret-auth',
          accessToken: 'secret-access',
          api_token: 'secret-api',
        },
      },
    ],
  });

  const detail = db.getTraceDetail(traceId);
  assert.ok(detail);
  const span = detail.spans[0];
  assert.equal(span.meta?.prompt_tokens, 120);
  assert.equal(span.meta?.completion_tokens, 35);
  assert.equal(span.meta?.max_tokens, 512);
  assert.equal(span.meta?.tokenCount, 155);
  assert.equal(span.meta?.auth_token, '[REDACTED]');
  assert.equal(span.meta?.accessToken, '[REDACTED]');
  assert.equal(span.meta?.api_token, '[REDACTED]');
  assert.equal((span.input as Record<string, unknown>).prompt, preTruncated);
  assert.deepEqual((span.input as Record<string, unknown>).chunks, preCappedArr);
});

test('clearData({ runId }) and pruneRetention handle cross-process traces, spans, and events without orphans or stale rollups', (t) => {
  const dbPath = makeTempDbPath(t);
  const db = openDatabase(dbPath);
  t.after(() => db.close());

  const now = Date.now();
  const sharedTraceOwnedByBrowser = '1'.repeat(32);
  const sharedTraceOwnedByFrontend = '2'.repeat(32);
  const backendOwnTrace = '3'.repeat(32);
  const oldTrace = '4'.repeat(32);

  // 1. Completed browser run owns trace 1; unended dev-server backend run participates on trace 1 and has its own trace 3.
  db.ingest({
    run: {
      id: 'run-browser-done',
      project: 'cross-proj',
      runtime: 'browser',
      startedAt: now - 5000,
      endedAt: now - 4000,
      exitCode: 0,
    },
    traces: [
      {
        traceId: sharedTraceOwnedByBrowser,
        runId: 'run-browser-done',
        project: 'cross-proj',
        name: 'POST /ask',
        status: 'ok',
        startedAt: now - 5000,
        durationMs: 100,
      },
    ],
    spans: [
      {
        spanId: 'a'.repeat(16),
        traceId: sharedTraceOwnedByBrowser,
        parentSpanId: null,
        runId: 'run-browser-done',
        project: 'cross-proj',
        kind: 'browser',
        name: 'POST /ask',
        status: 'ok',
        startedAt: now - 5000,
        durationMs: 100,
      },
    ],
  });

  db.ingest({
    run: {
      id: 'run-backend-live',
      project: 'cross-proj',
      runtime: 'python',
      startedAt: now - 6000,
    },
    spans: [
      {
        spanId: 'b'.repeat(16),
        traceId: sharedTraceOwnedByBrowser,
        parentSpanId: 'a'.repeat(16),
        runId: 'run-backend-live',
        project: 'cross-proj',
        kind: 'http',
        name: 'backend-child',
        status: 'ok',
        startedAt: now - 4990,
        durationMs: 40,
      },
      {
        spanId: 'c'.repeat(16),
        traceId: backendOwnTrace,
        parentSpanId: null,
        runId: 'run-backend-live',
        project: 'cross-proj',
        kind: 'fn',
        name: 'server-heartbeat',
        status: 'ok',
        startedAt: now - 3000,
        durationMs: 10,
      },
    ],
    events: [
      {
        runId: 'run-backend-live',
        traceId: sharedTraceOwnedByBrowser,
        spanId: 'b'.repeat(16),
        project: 'cross-proj',
        level: 'info',
        source: 'sdk',
        message: 'backend participating event',
        createdAt: now - 4980,
      },
      {
        runId: 'run-backend-live',
        traceId: backendOwnTrace,
        project: 'cross-proj',
        level: 'info',
        source: 'sdk',
        message: 'backend own event',
        createdAt: now - 2990,
      },
    ],
  });

  // 2. Unended frontend run owns trace 2; completed worker run adds an error child span on trace 2.
  db.ingest({
    run: {
      id: 'run-frontend-live',
      project: 'cross-proj',
      runtime: 'browser',
      startedAt: now - 4000,
    },
    spans: [
      {
        spanId: 'd'.repeat(16),
        traceId: sharedTraceOwnedByFrontend,
        parentSpanId: null,
        runId: 'run-frontend-live',
        project: 'cross-proj',
        kind: 'browser',
        name: 'GET /items',
        status: 'ok',
        startedAt: now - 4000,
        durationMs: 80,
      },
    ],
  });
  db.ingest({
    run: {
      id: 'run-worker-done',
      project: 'cross-proj',
      runtime: 'python',
      startedAt: now - 3950,
      endedAt: now - 3800,
      exitCode: 1,
    },
    spans: [
      {
        spanId: 'e'.repeat(16),
        traceId: sharedTraceOwnedByFrontend,
        parentSpanId: 'd'.repeat(16),
        runId: 'run-worker-done',
        project: 'cross-proj',
        kind: 'fn',
        name: 'worker-fail',
        status: 'error',
        startedAt: now - 3940,
        durationMs: 20,
        error: { message: 'worker boom' },
      },
    ],
  });

  const beforeWorkerClear = db.getTraceDetail(sharedTraceOwnedByFrontend);
  assert.ok(beforeWorkerClear);
  assert.equal(beforeWorkerClear.trace.spanCount, 2);
  assert.equal(beforeWorkerClear.trace.errorCount, 1);
  assert.equal(beforeWorkerClear.trace.status, 'error');

  // Clear completed worker run -> parent trace 2 must re-roll up cleanly to 1 span, 0 errors, ok
  db.clearData({ runId: 'run-worker-done' });
  const afterWorkerClear = db.getTraceDetail(sharedTraceOwnedByFrontend);
  assert.ok(afterWorkerClear);
  assert.equal(afterWorkerClear.spans.length, 1);
  assert.equal(afterWorkerClear.trace.spanCount, 1);
  assert.equal(afterWorkerClear.trace.errorCount, 0);
  assert.equal(afterWorkerClear.trace.status, 'ok');

  // Clear completed browser run -> participating child span/event from live backend on trace 1 must not be orphaned
  db.clearData({ runId: 'run-browser-done' });
  assert.equal(db.getTraceDetail(sharedTraceOwnedByBrowser), null);
  assert.equal(
    db.queryEvents({ project: 'cross-proj', q: 'backend participating event' }).length,
    0,
  );
  // Backend's own trace & event remain untouched
  assert.ok(db.getTraceDetail(backendOwnTrace));
  assert.equal(
    db.queryEvents({ project: 'cross-proj', q: 'backend own event' }).length,
    1,
  );

  // 3. Age pruning deletes events whose created_at >= cutoffMs when attached to an expired trace
  const oldTs = now - 10 * 86_400_000;
  db.ingest({
    run: {
      id: 'run-old',
      project: 'cross-proj',
      runtime: 'node',
      startedAt: oldTs,
      endedAt: oldTs + 1000,
      exitCode: 0,
    },
    traces: [
      {
        traceId: oldTrace,
        runId: 'run-old',
        project: 'cross-proj',
        name: 'old-trace',
        status: 'ok',
        startedAt: oldTs,
        durationMs: 50,
      },
    ],
    events: [
      {
        runId: 'run-backend-live',
        traceId: oldTrace,
        project: 'cross-proj',
        level: 'info',
        source: 'sdk',
        message: 'recent event on expired trace',
        createdAt: now - 100, // newer than cutoff!
      },
    ],
  });

  const agePrune = db.pruneRetention(7, 500 * 1024 * 1024);
  assert.equal(agePrune.deletedTraces, 1);
  assert.equal(agePrune.deletedEvents, 1);
  assert.equal(
    db.queryEvents({ project: 'cross-proj', q: 'recent event on expired trace' }).length,
    0,
  );

  // 4. Size pruning via deleteOldestCompletedRunOrOrphan also cleans participating spans/events & re-rolls up parent trace
  const bigPad = 'p'.repeat(40_000);
  const crossPruneTrace = '5'.repeat(32);
  db.ingest({
    run: {
      id: 'run-old-completed-owner',
      project: 'cross-proj',
      runtime: 'browser',
      startedAt: now - 20_000,
      endedAt: now - 19_000,
      exitCode: 0,
    },
    spans: [
      {
        spanId: 'f'.repeat(16),
        traceId: crossPruneTrace,
        parentSpanId: null,
        runId: 'run-old-completed-owner',
        project: 'cross-proj',
        kind: 'browser',
        name: `owner-span-${bigPad}`,
        status: 'ok',
        startedAt: now - 20_000,
        durationMs: 50,
      },
    ],
  });
  db.ingest({
    spans: [
      {
        spanId: '0'.repeat(16),
        traceId: crossPruneTrace,
        parentSpanId: 'f'.repeat(16),
        runId: 'run-backend-live',
        project: 'cross-proj',
        kind: 'http',
        name: 'live-child-on-pruned-owner',
        status: 'ok',
        startedAt: now - 19_990,
        durationMs: 20,
      },
    ],
    events: [
      {
        runId: 'run-backend-live',
        traceId: crossPruneTrace,
        spanId: '0'.repeat(16),
        project: 'cross-proj',
        level: 'info',
        source: 'sdk',
        message: 'live event on pruned owner trace',
        createdAt: now - 19_980,
      },
    ],
  });

  db.close();
  const sizeBefore = fs.statSync(dbPath).size;
  const db2 = openDatabase(dbPath);
  t.after(() => db2.close());

  const pruned = db2.pruneRetention(7, Math.floor(sizeBefore * 0.5));
  assert.ok(pruned.deletedTraces >= 1);
  assert.equal(db2.getTraceDetail(crossPruneTrace), null);
  assert.equal(
    db2.queryEvents({ project: 'cross-proj', q: 'live event on pruned owner trace' }).length,
    0,
  );
  // Check health counts have zero orphan spans
  assert.equal(db2.getHealth().counts.spans, 2);
});

test('MCP read queries cover cross-process errors, filters, comparisons and collector status', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const empty = db.getCollectorStatus();
  assert.equal(empty.dbSizeBytes, 0);
  assert.equal(empty.oldestRecordAt, null);
  assert.equal(empty.newestRecordAt, null);
  db.ingest({ run: { id: 'web', project: 'app', runtime: 'browser', startedAt: 1000, gitCommit: 'web' }, traces: [
    { traceId: 'trace-a', runId: 'web', project: 'app', name: 'request', status: 'error', startedAt: 1000 },
    { traceId: 'trace-b', runId: 'web', project: 'app', name: 'request', status: 'ok', startedAt: 5000 },
  ] });
  db.ingest({ run: { id: 'api', project: 'app', runtime: 'python', startedAt: 1000, gitCommit: 'api' }, spans: [
    { spanId: 'span-a', traceId: 'trace-a', runId: 'api', project: 'app', kind: 'fn', name: 'my_task', status: 'error', startedAt: 1100, durationMs: 20, sourceFile: 'my_rag_module.py', sourceLine: 42, error: { name: 'Error', message: 'Error: failed 123' }, meta: { nested: { a: 1 } } },
    { spanId: 'span-b', traceId: 'trace-b', runId: 'api', project: 'app', kind: 'fn', name: 'my_task', status: 'ok', startedAt: 5100, sourceFile: 'myXragXmodule.py', sourceLine: 42, meta: { nested: { a: 2 } } },
    { spanId: 'child', traceId: 'trace-a', parentSpanId: 'span-a', runId: 'api', project: 'app', kind: 'fn', name: 'child', status: 'ok', startedAt: 1200, durationMs: 5 },
  ], events: [
    { runId: 'api', traceId: 'trace-a', spanId: 'span-a', project: 'app', level: 'error', source: 'sdk', message: 'attached', createdAt: 1200 },
    { runId: 'api', project: 'app', level: 'warn', source: 'stdout', message: 'warning', sourceFile: 'my_rag_module.py', sourceLine: 43, createdAt: 1300 },
    { runId: 'api', project: 'app', level: 'error', source: 'stderr', message: 'standalone 987', createdAt: 1400 },
  ] });
  assert.deepEqual(db.queryEvents({ minLevel: 'warn', order: 'asc' }).map(e => e.message), ['attached', 'warning', 'standalone 987']);
  assert.deepEqual(db.queryEvents({ level: 'warn' }).map(e => e.message), ['warning']);
  const errors = db.getRecentErrors({ runId: 'api' });
  assert.equal(errors.length, 2);
  assert.equal(errors[1].message, 'Error: failed 123');
  assert.equal(errors[1].gitCommit, 'api');
  assert.equal(errors[1].sourceLine, 42);
  assert.equal(db.getErrorGroups({ runId: 'api' }).length, 2);
  assert.deepEqual(db.searchSpans({ name: 'my_task', sort: 'slowest' }).map(s => s.spanId), ['span-a', 'span-b']);
  assert.deepEqual(db.searchSpans({ q: 'my_rag_module', kind: 'fn', status: 'error', minDurationMs: 10 }).map(s => s.spanId), ['span-a']);
  assert.deepEqual(db.getSpanDetail('span-a')?.childSpans.map(s => s.spanId), ['child']);
  assert.equal(db.getSpanDetail('missing'), null);
  const source = db.searchBySource({ file: 'my_rag_module.py', line: 42, lineWindow: 1 });
  assert.deepEqual(source.spans.map(s => s.spanId), ['span-a']);
  assert.deepEqual(source.events.map(e => e.message), ['warning']);
  assert.equal(db.getRunSummary('api')?.traceCounts.total, 2);
  assert.equal(db.getRunSummary('api')?.traceCounts.error, 1);
  assert.equal(db.getRunSummary('missing'), null);
  assert.deepEqual(db.getLoopBursts({}), { traces: [], events: [] });
  const comparison = db.compareTraces('trace-a', 'trace-b');
  assert.ok(comparison);
  assert.equal(comparison.durationDeltaMs, null);
  assert.deepEqual(comparison.spanDiffs[0].metaDiff.nested, { a: { a: 1 }, b: { a: 2 } });
  assert.equal(comparison.spanDiffs[0].durationDeltaMs, null);
  assert.equal(db.compareRuns('api', 'missing'), null);
  assert.equal(db.compareTraces('trace-a', 'missing'), null);
});

test('MCP groups aggregate bursts and compare run performance with null durations', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.ingest({ run: { id: 'one', project: 'p', runtime: 'node', startedAt: 100, gitCommit: 'aaaa' }, traces: [
    { traceId: 'a1', runId: 'one', project: 'p', name: 'call', status: 'error', startedAt: 100, burstCount: 3, loopDetected: true },
  ], spans: [
    { spanId: 'a1s', traceId: 'a1', runId: 'one', project: 'p', kind: 'fn', name: 'fetch', status: 'error', startedAt: 100, error: { message: 'failed 123' } },
  ], events: [
    { runId: 'one', project: 'p', level: 'error', source: 'stderr', message: 'failed 456', burstCount: 4, createdAt: 5000 },
    { runId: 'one', project: 'p', level: 'info', source: 'stdout', message: 'repeat', burstCount: 2, createdAt: 5001 },
  ] });
  db.ingest({ run: { id: 'two', project: 'p', runtime: 'node', startedAt: 8000, gitCommit: 'bbbb' }, traces: [
    { traceId: 'a2', runId: 'two', project: 'p', name: 'call', status: 'error', startedAt: 8000 },
  ], spans: [
    { spanId: 'a2s', traceId: 'a2', runId: 'two', project: 'p', kind: 'fn', name: 'fetch', status: 'error', startedAt: 8000, durationMs: 30, error: 'failed 789' },
  ] });
  const group = db.getErrorGroups({})[0];
  assert.equal(group.count, 8);
  assert.equal(group.rowCount, 3);
  assert.deepEqual(new Set(group.gitCommits), new Set(['aaaa', 'bbbb']));
  assert.equal(db.getErrorGroups({ sinceMs: 6000 })[0].count, 1);
  const bursts = db.getLoopBursts({ runId: 'one' });
  assert.equal(bursts.traces[0].burstCount, 3);
  assert.deepEqual(bursts.events.map(event => event.burstCount), [4, 2]);
  assert.equal(db.getRunSummary('one')?.eventCountsByLevel.error, 4);
  assert.equal(db.getRunSummary('one')?.eventCountsByLevel.info, 2);
  assert.equal(db.getRunSummary('one')?.slowestSpans.length, 0);
  const comparison = db.compareRuns('one', 'two');
  assert.ok(comparison);
  assert.equal(comparison.spanPerfDiff[0].baseAvgDurationMs, null);
  assert.equal(comparison.spanPerfDiff[0].targetAvgDurationMs, 30);
  assert.equal(comparison.spanPerfDiff[0].avgDurationDeltaMs, null);
  assert.deepEqual(comparison.newErrors, []);
  assert.deepEqual(comparison.resolvedErrors, []);
  db.ingest({ run: { id: 'empty', project: 'p', runtime: 'node', startedAt: 1 } });
  assert.equal(db.compareRuns('empty', 'empty')?.summaryDiff.errorRateDelta, 0);
  db.ingest({ run: { id: 'negative', project: 'p', runtime: 'node', startedAt: 1 }, spans: [
    { spanId: 'negative-span', traceId: 'negative-trace', runId: 'negative', project: 'p', kind: 'fn', name: 'span', status: 'ok', startedAt: 1, durationMs: -1 },
  ] });
  assert.equal(db.getRunSummary('negative')?.slowestSpans[0].durationMs, -1);
});

test('MCP collector status reports file sizes and stale running traces', (t) => {
  const filename = makeTempDbPath(t);
  const db = openDatabase(filename);
  t.after(() => db.close());
  const startedAt = Date.now() - 40_000;
  db.ingest({ run: { id: 'run', project: 'p', runtime: 'node', startedAt }, traces: [
    { traceId: 'running', runId: 'run', project: 'p', name: 'pending', status: 'running', startedAt },
  ] });
  const status = db.getCollectorStatus();
  const size = [filename, `${filename}-wal`, `${filename}-shm`].reduce((sum, file) => {
    try { return sum + fs.statSync(file).size; } catch { return sum; }
  }, 0);
  assert.equal(status.dbSizeBytes, size);
  assert.equal(status.runningTraceCount, 1);
  assert.equal(status.stuckRunningTraceCount, 1);
  assert.equal(status.oldestRecordAt, startedAt);
  assert.equal(status.newestRecordAt, startedAt);
});

test('MCP error messages, grouping signatures and trace comparison preserve edge cases', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.ingest({ run: { id: 'a', project: 'p', runtime: 'node', startedAt: 100 }, traces: [
    { traceId: 'first', runId: 'a', project: 'p', name: 'first', status: 'error', startedAt: 100 },
    { traceId: 'second', runId: 'a', project: 'p', name: 'second', status: 'error', startedAt: 5000 },
    { traceId: 'third', runId: 'a', project: 'p', name: 'third', status: 'error', startedAt: 9000 },
  ], spans: [
    { spanId: 'first-span', traceId: 'first', runId: 'a', project: 'p', kind: 'fn', name: 'same', status: 'error', startedAt: 100, durationMs: 10, error: { name: 'Error', message: 'failed 12' } },
    { spanId: 'second-span', traceId: 'second', runId: 'a', project: 'p', kind: 'fn', name: 'same', status: 'error', startedAt: 5000, durationMs: 25, error: { message: 'failed 56' } },
    { spanId: 'third-span', traceId: 'third', runId: 'a', project: 'p', kind: 'fn', name: 'different', status: 'error', startedAt: 9000, error: 'failed 78' },
    { spanId: 'second-extra', traceId: 'second', runId: 'a', project: 'p', kind: 'fn', name: 'same', status: 'ok', startedAt: 5001, durationMs: 5 },
  ] });
  const errors = db.getRecentErrors({});
  assert.deepEqual(errors.map(error => error.message), ['failed 78', 'failed 56', 'Error: failed 12']);
  const diff = db.compareTraces('first', 'second');
  assert.ok(diff);
  assert.equal(diff.durationDeltaMs, 15);
  assert.equal(diff.spanDiffs[0].durationDeltaMs, 15);
  assert.equal(diff.spanDiffs[1].spanIdA, null);
  assert.equal(diff.spanDiffs[1].occurrence, 2);
  assert.equal(db.compareTraces('first', 'third')?.spanDiffs.length, 2);
  db.ingest({ events: [
    { runId: 'a', project: 'p', level: 'error', source: 'stderr', message: 'request aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee id 0xabcdef1234 count 20', createdAt: 10000 },
    { runId: 'a', project: 'p', level: 'error', source: 'stderr', message: 'request 11111111-2222-3333-4444-555555555555 id 0xabcdef5678 count 21', createdAt: 13000 },
  ] });
  assert.equal(db.getErrorGroups({})[0].rowCount, 2);
});

test('MCP grouping normalizes short hex and long decimal values consistently', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.ingest({ run: { id: 'run', project: 'p', runtime: 'node', startedAt: 1 }, events: [
    { runId: 'run', project: 'p', level: 'error', source: 'stderr', message: 'address 0x12 count 12345678', createdAt: 1 },
    { runId: 'run', project: 'p', level: 'error', source: 'stderr', message: 'address 0x34 count 123', createdAt: 5000 },
  ] });
  assert.equal(db.getErrorGroups({})[0].rowCount, 2);
});

test('MCP trace comparison handles metadata keys inherited from Object.prototype', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.ingest({ run: { id: 'run', project: 'p', runtime: 'node', startedAt: 1 }, spans: [
    { spanId: 'a', traceId: 'a', runId: 'run', project: 'p', kind: 'fn', name: 'span', status: 'ok', startedAt: 1, meta: JSON.parse('{"__proto__":1,"constructor":"first"}') },
    { spanId: 'b', traceId: 'b', runId: 'run', project: 'p', kind: 'fn', name: 'span', status: 'ok', startedAt: 2, meta: JSON.parse('{"__proto__":2,"toString":"second"}') },
  ] });
  const diff = db.compareTraces('a', 'b')!.spanDiffs[0].metaDiff;
  assert.equal(Object.hasOwn(diff, '__proto__'), true);
  assert.deepEqual(diff.__proto__, { a: 1, b: 2 });
  assert.deepEqual(diff.constructor, { a: 'first', b: undefined });
  assert.deepEqual(diff.toString, { a: undefined, b: 'second' });
});

test('MCP grouping handles more events than the JavaScript argument limit', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const filename = makeTempDbPath(t);
  const db = openDatabase(filename);
  t.after(() => db.close());
  db.ingest({ run: { id: 'run', project: 'p', runtime: 'node', startedAt: 1 } });
  const connection = new DatabaseSync(filename);
  try {
    connection.exec(`WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM seq WHERE x < 140000)
      INSERT INTO events(run_id, project, level, source, message, created_at)
      SELECT 'run', 'p', 'error', 'stderr', 'same error', x FROM seq`);
  } finally {
    connection.close();
  }
  const groups = db.getErrorGroups({});
  assert.equal(groups.length, 1);
  assert.equal(groups[0].count, 140000);
});
