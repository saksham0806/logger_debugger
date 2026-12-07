import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, type LdbgDatabase } from '../src/db.ts';
import { startServer, type LdbgServer } from '../src/server.ts';
import type {
  EventRecord,
  HealthInfo,
  ProjectSummary,
  RunRecord,
  StreamDelta,
  TraceDetail,
  TraceRecord,
} from '../src/types.ts';

function makeTempDir(t: test.TestContext, prefix = 'ldbg-srv-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function setupTestServer(
  t: test.TestContext,
  opts?: { webDistDir?: string; retentionIntervalMs?: number },
): Promise<{ db: LdbgDatabase; srv: LdbgServer }> {
  const dir = makeTempDir(t);
  const db = openDatabase(path.join(dir, 'ldbg.db'));
  const srv = await startServer({
    db,
    port: 0,
    host: '127.0.0.1',
    webDistDir: opts?.webDistDir,
    retentionIntervalMs: opts?.retentionIntervalMs,
  });
  t.after(async () => {
    await srv.close();
    db.close();
  });
  return { db, srv };
}

function rawHttpGet(
  baseUrl: string,
  rawPath: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(baseUrl);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: rawPath,
        method: 'GET',
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('OPTIONS /v1/ingest returns 204 with CORS headers allowing Content-Type, traceparent, x-ldbg-trace-id', async (t) => {
  const { srv } = await setupTestServer(t);

  const res = await fetch(`${srv.url}/v1/ingest`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://localhost:5173',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'Content-Type, traceparent, x-ldbg-trace-id',
    },
  });

  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const allowHeaders = (res.headers.get('access-control-allow-headers') ?? '').toLowerCase();
  assert.ok(allowHeaders.includes('content-type'));
  assert.ok(allowHeaders.includes('traceparent'));
  assert.ok(allowHeaders.includes('x-ldbg-trace-id'));
  const allowMethods = (res.headers.get('access-control-allow-methods') ?? '').toUpperCase();
  assert.ok(allowMethods.includes('POST'));
  assert.ok(allowMethods.includes('GET'));
  assert.ok(allowMethods.includes('OPTIONS'));
});

test('POST /v1/ingest persists sanitized trace+span+event and query endpoints reflect it', async (t) => {
  const { srv } = await setupTestServer(t);
  const traceId = 'a'.repeat(32);
  const spanId = '1'.repeat(16);
  const now = Date.now();

  const ingestRes = await fetch(`${srv.url}/v1/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      run: {
        id: 'run-1',
        project: 'rag-app',
        gitBranch: 'main',
        gitCommit: 'abc1234',
        gitDirty: true,
        runtime: 'python',
        startedAt: now - 100,
      },
      traces: [
        {
          traceId,
          runId: 'run-1',
          project: 'rag-app',
          name: 'POST /chat',
          status: 'ok',
          startedAt: now - 50,
          durationMs: 42,
        },
      ],
      spans: [
        {
          spanId,
          traceId,
          parentSpanId: null,
          runId: 'run-1',
          project: 'rag-app',
          kind: 'rag',
          name: 'retrieve',
          status: 'ok',
          startedAt: now - 40,
          durationMs: 25,
          sourceFile: 'rag/ret.py',
          sourceLine: 21,
          input: {
            query: 'hello',
            apiKey: 'secret-key-value',
            embedding: Array.from({ length: 64 }, (_, i) => i),
          },
          output: { chunks: ['chunk one'] },
        },
      ],
      events: [
        {
          runId: 'run-1',
          traceId,
          spanId,
          project: 'rag-app',
          level: 'info',
          source: 'sdk',
          message: 'Loaded Bearer super-secret-jwt',
          createdAt: now - 30,
        },
      ],
    }),
  });

  assert.equal(ingestRes.status, 200);
  const ingestJson = (await ingestRes.json()) as { ok: boolean; traceIds: string[] };
  assert.equal(ingestJson.ok, true);
  assert.deepEqual(ingestJson.traceIds, [traceId]);

  const detailRes = await fetch(`${srv.url}/v1/traces/${traceId}`);
  assert.equal(detailRes.status, 200);
  const detail = (await detailRes.json()) as TraceDetail;
  assert.equal(detail.trace.traceId, traceId);
  assert.equal(detail.trace.project, 'rag-app');
  assert.equal(detail.trace.gitBranch, 'main');
  assert.equal(detail.trace.gitCommit, 'abc1234');
  assert.equal(detail.spans.length, 1);
  const spanInput = detail.spans[0].input as Record<string, unknown>;
  assert.equal(spanInput.apiKey, '[REDACTED]');
  assert.equal((spanInput.embedding as Record<string, unknown>).__ldbg, 'vector');
  assert.equal(detail.events.length, 1);
  assert.ok(!detail.events[0].message.includes('super-secret-jwt'));

  const missingRes = await fetch(`${srv.url}/v1/traces/${'f'.repeat(32)}`);
  assert.equal(missingRes.status, 404);

  const projectsRes = await fetch(`${srv.url}/v1/projects`);
  assert.equal(projectsRes.status, 200);
  const { projects } = (await projectsRes.json()) as { projects: ProjectSummary[] };
  assert.equal(projects.length, 1);
  assert.equal(projects[0].project, 'rag-app');
  assert.equal(projects[0].traceCount, 1);
  assert.equal(projects[0].runCount, 1);

  const runsRes = await fetch(`${srv.url}/v1/runs?project=rag-app`);
  assert.equal(runsRes.status, 200);
  const { runs } = (await runsRes.json()) as { runs: RunRecord[] };
  assert.equal(runs.length, 1);
  assert.equal(runs[0].id, 'run-1');

  // Verify snake_case and camelCase query parameters on /v1/traces and /v1/events
  const tracesSnake = (await (
    await fetch(
      `${srv.url}/v1/traces?project=rag-app&run_id=run-1&git_commit=abc1234&since_ms=${now - 200}&q=retrieve`,
    )
  ).json()) as { traces: TraceRecord[] };
  assert.equal(tracesSnake.traces.length, 1);

  const tracesCamel = (await (
    await fetch(
      `${srv.url}/v1/traces?project=rag-app&runId=run-1&gitCommit=abc1234&sinceMs=${now - 200}&status=ok`,
    )
  ).json()) as { traces: TraceRecord[] };
  assert.equal(tracesCamel.traces.length, 1);

  const eventsRes = (await (
    await fetch(`${srv.url}/v1/events?project=rag-app&run_id=run-1&level=info&source=sdk`)
  ).json()) as { events: EventRecord[] };
  assert.equal(eventsRes.events.length, 1);

  const healthRes = await fetch(`${srv.url}/v1/health`);
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as HealthInfo;
  assert.equal(health.ok, true);
  assert.equal(health.counts.traces, 1);
  assert.equal(health.counts.events, 1);
});

test('GET /v1/stream filters SSE frames by project and level and handles client disconnect', async (t) => {
  const { srv } = await setupTestServer(t);

  const controllerA = new AbortController();
  const controllerErr = new AbortController();
  t.after(() => {
    controllerA.abort();
    controllerErr.abort();
  });

  const streamA = await fetch(`${srv.url}/v1/stream?project=app-a`, {
    signal: controllerA.signal,
  });
  assert.equal(streamA.status, 200);
  assert.match(streamA.headers.get('content-type') ?? '', /^text\/event-stream/);

  const streamErr = await fetch(`${srv.url}/v1/stream?project=app-a&level=error`, {
    signal: controllerErr.signal,
  });
  assert.equal(streamErr.status, 200);

  const receivedA: StreamDelta[] = [];
  const receivedErr: StreamDelta[] = [];

  const pump = async (
    body: ReadableStream<Uint8Array>,
    target: StreamDelta[],
  ): Promise<void> => {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf('\n\n');
        while (idx !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of frame.split('\n')) {
            if (line.startsWith('data: ')) {
              target.push(JSON.parse(line.slice(6)) as StreamDelta);
            }
          }
          idx = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // Expected on abort
    }
  };

  void pump(streamA.body!, receivedA);
  void pump(streamErr.body!, receivedErr);

  const now = Date.now();
  // Send event for app-b (should be ignored by both app-a streams)
  await fetch(`${srv.url}/v1/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      events: [
        {
          runId: 'run-b',
          project: 'app-b',
          level: 'error',
          source: 'sdk',
          message: 'ignored app-b error',
          createdAt: now,
        },
      ],
    }),
  });

  // Send info + error events for app-a
  await fetch(`${srv.url}/v1/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      events: [
        {
          runId: 'run-a',
          project: 'app-a',
          level: 'info',
          source: 'sdk',
          message: 'app-a info',
          createdAt: now + 1,
        },
        {
          runId: 'run-a',
          project: 'app-a',
          level: 'error',
          source: 'sdk',
          message: 'app-a boom',
          createdAt: now + 2,
        },
      ],
    }),
  });

  // Poll briefly until SSE frames arrive
  const deadline = Date.now() + 2000;
  while (
    (receivedA.length < 2 || receivedErr.length < 1) &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, 20));
  }

  assert.equal(receivedA.length, 2);
  assert.ok(receivedA.every((d) => d.project === 'app-a'));
  assert.equal(receivedErr.length, 1);
  assert.equal(receivedErr[0].level, 'error');
  assert.equal((receivedErr[0].record as EventRecord).message, 'app-a boom');

  // Disconnect one client and verify server stays healthy on subsequent ingests
  controllerA.abort();
  await new Promise((r) => setTimeout(r, 30));
  const afterDisconnect = await fetch(`${srv.url}/v1/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      events: [
        {
          runId: 'run-a',
          project: 'app-a',
          level: 'error',
          source: 'sdk',
          message: 'second error',
          createdAt: now + 3,
        },
      ],
    }),
  });
  assert.equal(afterDisconnect.status, 200);
});

test('POST /v1/runs/:runId/finish and POST /v1/clear work end-to-end', async (t) => {
  const { srv } = await setupTestServer(t);
  const now = Date.now();

  await fetch(`${srv.url}/v1/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      run: {
        id: 'cli-run-1',
        project: 'cli-proj',
        runtime: 'cli',
        startedAt: now - 100,
      },
      events: [
        {
          runId: 'cli-run-1',
          project: 'cli-proj',
          level: 'error',
          source: 'stderr',
          message: 'script failed',
          sourceFile: 'eval.py',
          sourceLine: 12,
          createdAt: now - 50,
        },
      ],
    }),
  });

  const finishRes = await fetch(`${srv.url}/v1/runs/cli-run-1/finish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endedAt: now, exitCode: 1 }),
  });
  assert.equal(finishRes.status, 200);
  const finishJson = (await finishRes.json()) as {
    ok: boolean;
    synthesizedTraceId: string | null;
  };
  assert.equal(finishJson.ok, true);
  assert.ok(finishJson.synthesizedTraceId);

  const traceRes = await fetch(`${srv.url}/v1/traces/${finishJson.synthesizedTraceId}`);
  assert.equal(traceRes.status, 200);
  const detail = (await traceRes.json()) as TraceDetail;
  assert.equal(detail.trace.status, 'error');
  assert.equal(detail.spans[0].kind, 'cli');

  // Clear by snake_case run_id
  const clearRunRes = await fetch(`${srv.url}/v1/clear`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ run_id: 'cli-run-1' }),
  });
  assert.equal(clearRunRes.status, 200);

  const tracesAfterRunClear = (await (
    await fetch(`${srv.url}/v1/traces`)
  ).json()) as { traces: TraceRecord[] };
  assert.equal(tracesAfterRunClear.traces.length, 0);

  // Add another item and clear all
  await fetch(`${srv.url}/v1/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      events: [
        {
          runId: 'r2',
          project: 'p2',
          level: 'info',
          source: 'sdk',
          message: 'hello',
          createdAt: now,
        },
      ],
    }),
  });

  const clearAllRes = await fetch(`${srv.url}/v1/clear`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ all: true }),
  });
  assert.equal(clearAllRes.status, 200);
  const health = (await (await fetch(`${srv.url}/v1/health`)).json()) as HealthInfo;
  assert.equal(health.counts.events, 0);
  assert.equal(health.counts.runs, 0);
});

test('enforces 4 MB body size cap (413) and rejects malformed JSON (400)', async (t) => {
  const { srv } = await setupTestServer(t);

  const badJsonRes = await fetch(`${srv.url}/v1/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{bad json',
  });
  assert.equal(badJsonRes.status, 400);

  const oversized = JSON.stringify({
    events: [
      {
        runId: 'r1',
        project: 'p1',
        level: 'info',
        source: 'sdk',
        message: 'x'.repeat(4 * 1024 * 1024 + 1024),
        createdAt: Date.now(),
      },
    ],
  });

  const largeRes = await fetch(`${srv.url}/v1/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: oversized,
  });
  assert.equal(largeRes.status, 413);
});

test('static serving serves assets, SPA fallback, and blocks path traversal and symlink escapes', async (t) => {
  const rootDir = makeTempDir(t, 'ldbg-web-');
  const webDistDir = path.join(rootDir, 'dist');
  const outsideDir = path.join(rootDir, 'dist-secret');
  fs.mkdirSync(path.join(webDistDir, 'assets'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  fs.writeFileSync(path.join(webDistDir, 'index.html'), '<html><body>LDBG UI</body></html>');
  fs.writeFileSync(path.join(webDistDir, 'assets', 'app.js'), 'console.log("ok");');
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'top-secret');
  fs.symlinkSync(
    path.join(outsideDir, 'secret.txt'),
    path.join(webDistDir, 'leak.txt'),
  );

  const { srv } = await setupTestServer(t, { webDistDir });

  const indexRes = await fetch(`${srv.url}/`);
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.headers.get('content-type') ?? '', /text\/html/);
  assert.match(await indexRes.text(), /LDBG UI/);

  const jsRes = await fetch(`${srv.url}/assets/app.js`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('content-type') ?? '', /javascript/);

  // SPA fallback for non-/v1/ client routes
  const spaRes = await fetch(`${srv.url}/traces/abc123`);
  assert.equal(spaRes.status, 200);
  assert.match(await spaRes.text(), /LDBG UI/);

  // Unknown /v1/ path must NOT fall back to index.html
  const api404 = await fetch(`${srv.url}/v1/does-not-exist`);
  assert.equal(api404.status, 404);

  // Path traversal via raw HTTP request (prevents client URL normalization)
  const rawTraversal = await rawHttpGet(srv.url, '/../../etc/passwd');
  assert.ok(rawTraversal.status === 403 || rawTraversal.status === 404);
  assert.ok(!rawTraversal.body.includes('root:'));

  // Sibling prefix escape attempt
  const siblingTraversal = await rawHttpGet(srv.url, '/../dist-secret/secret.txt');
  assert.ok(siblingTraversal.status === 403 || siblingTraversal.status === 404);
  assert.ok(!siblingTraversal.body.includes('top-secret'));

  // Encoded traversal (raw wire path and fetch-safe %2f variant)
  const encodedTraversal = await rawHttpGet(srv.url, '/%2e%2e/%2e%2e/etc/passwd');
  assert.ok(encodedTraversal.status === 403 || encodedTraversal.status === 404);
  const slashEncodedTraversal = await fetch(`${srv.url}/..%2f..%2fetc%2fpasswd`);
  assert.ok(slashEncodedTraversal.status === 403 || slashEncodedTraversal.status === 404);

  // Sibling prefix / symlink escape
  const symlinkRes = await fetch(`${srv.url}/leak.txt`);
  assert.ok(symlinkRes.status === 403 || symlinkRes.status === 404);
  const symlinkBody = await symlinkRes.text();
  assert.ok(!symlinkBody.includes('top-secret'));
});

test('periodic retention timer prunes expired entries and is cleared on close', async (t) => {
  const dir = makeTempDir(t);
  const db = openDatabase(path.join(dir, 'ldbg.db'));
  const oldTs = Date.now() - 10 * 86_400_000;

  db.ingest({
    events: [
      {
        runId: 'old-run',
        project: 'old-proj',
        level: 'info',
        source: 'sdk',
        message: 'stale event',
        createdAt: oldTs,
      },
    ],
  });
  assert.equal(db.getHealth().counts.events, 1);

  const srv = await startServer({
    db,
    port: 0,
    host: '127.0.0.1',
    retentionIntervalMs: 30,
  });

  t.after(async () => {
    await srv.close();
    db.close();
  });

  const deadline = Date.now() + 2000;
  while (db.getHealth().counts.events > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }

  assert.equal(db.getHealth().counts.events, 0);
});
