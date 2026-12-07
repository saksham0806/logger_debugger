import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase, type LdbgDatabase } from '../src/db.ts';
import { startServer, type LdbgServer } from '../src/server.ts';
import {
  error,
  flush,
  httpMiddleware,
  init,
  log,
  reset,
  sanitizeValue,
  step,
} from '../helpers/ts/ldbg.ts';

function makeTempDir(t: test.TestContext, prefix = 'ldbg-ts-helper-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function setupCollector(
  t: test.TestContext,
): Promise<{ db: LdbgDatabase; srv: LdbgServer }> {
  const dir = makeTempDir(t);
  const db = openDatabase(path.join(dir, 'ldbg.db'));
  const srv = await startServer({
    db,
    port: 0,
    host: '127.0.0.1',
    retentionIntervalMs: 0,
  });
  t.after(async () => {
    reset();
    await srv.close();
    db.close();
  });
  return { db, srv };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('nested concurrent step() calls track traceId/parentSpanId via ALS, capture sourceFile:line, and sanitize payloads', async (t) => {
  const { db, srv } = await setupCollector(t);
  init({ project: 'ts-nested-test', url: srv.url });

  const circ: Record<string, unknown> = { ok: true };
  circ.self = circ;

  let deep: Record<string, unknown> = { leaf: 'end' };
  for (let i = 0; i < 12; i++) {
    deep = { child: deep };
  }

  const vec = new Float32Array(1536);
  for (let i = 0; i < vec.length; i++) {
    vec[i] = i * 0.25;
  }

  const syncVal = step('sync_calc', (s) => {
    s.setOutput({ computed: 42 });
    return 42;
  });
  assert.equal(syncVal, 42);

  await assert.rejects(
    async () => {
      await step('failing_step', async () => {
        await delay(2);
        throw new Error('boom inside step');
      });
    },
    { message: 'boom inside step' },
  );

  const [resA, resB] = await Promise.all([
    step(
      'outer_a',
      async (s) => {
        s.setMeta({
          prompt_tokens: 120,
          completion_tokens: 35,
          max_tokens: 512,
          access_token: 'secret-tok',
        });
        await delay(10);
        const c1 = await step('child_a1', async () => {
          await delay(5);
          return 'a1';
        });
        const c2 = await step('child_a2', async () => {
          await delay(5);
          return 'a2';
        });
        return `${c1}-${c2}`;
      },
      {
        kind: 'rag',
        input: {
          vec,
          circ,
          deep,
          nan: Number.NaN,
          inf: Infinity,
          big: 99n,
          apiKey: 'secret-key-val',
          authorization: 'Bearer jwt-secret-token',
          longStr: 'z'.repeat(262_144 + 25),
          longArr: Array.from({ length: 60 }, (_, i) => `item-${i}`),
        },
      },
    ),
    step(
      'outer_b',
      async () => {
        await delay(4);
        log('Auth Bearer secret-jwt-xyz and sk-proj-abcdef12345678', {
          password: 'pw',
          safe: 'visible',
        });
        await delay(12);
        return 'b-done';
      },
      { kind: 'llm' },
    ),
  ]);

  assert.equal(resA, 'a1-a2');
  assert.equal(resB, 'b-done');

  // Verify pre-serialization sanitization directly for LLM token metrics & string truncation
  const sanitizedStr = sanitizeValue('z'.repeat(262_144 + 25)) as string;
  assert.match(sanitizedStr, /\[truncated 25 chars\]$/);

  const sanitizedArr = sanitizeValue(
    Array.from({ length: 60 }, (_, i) => `item-${i}`),
  ) as unknown[];
  assert.equal(sanitizedArr.length, 51);
  assert.equal(sanitizedArr[50], '... (+10 more)');

  const sanitizedMeta = sanitizeValue({
    prompt_tokens: 120,
    completion_tokens: 35,
    max_tokens: 512,
    tokenCount: 155,
    access_token: 'secret-tok',
    authToken: 'secret-auth',
    token: 'raw-tok',
  }) as Record<string, unknown>;
  assert.equal(sanitizedMeta.prompt_tokens, 120);
  assert.equal(sanitizedMeta.completion_tokens, 35);
  assert.equal(sanitizedMeta.max_tokens, 512);
  assert.equal(sanitizedMeta.tokenCount, 155);
  assert.equal(sanitizedMeta.access_token, '[REDACTED]');
  assert.equal(sanitizedMeta.authToken, '[REDACTED]');
  assert.equal(sanitizedMeta.token, '[REDACTED]');

  await flush(1000);

  const runs = db.listRuns('ts-nested-test');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].runtime, 'node');
  assert.equal(runs[0].project, 'ts-nested-test');

  const traces = db.queryTraces({ project: 'ts-nested-test' });
  assert.ok(traces.length >= 4);

  const outerATrace = traces.find((tr) => tr.name === 'outer_a');
  const outerBTrace = traces.find((tr) => tr.name === 'outer_b');
  const failingTrace = traces.find((tr) => tr.name === 'failing_step');
  assert.ok(outerATrace);
  assert.ok(outerBTrace);
  assert.ok(failingTrace);
  assert.notEqual(outerATrace.traceId, outerBTrace.traceId);
  assert.equal(failingTrace.status, 'error');

  const detailA = db.getTraceDetail(outerATrace.traceId);
  assert.ok(detailA);
  const spansA = Object.fromEntries(detailA.spans.map((s) => [s.name, s]));
  assert.ok(spansA.outer_a);
  assert.ok(spansA.child_a1);
  assert.ok(spansA.child_a2);
  assert.match(spansA.outer_a.traceId, /^[0-9a-f]{32}$/);
  assert.match(spansA.outer_a.spanId, /^[0-9a-f]{16}$/);
  assert.equal(spansA.outer_a.parentSpanId, null);
  assert.equal(spansA.child_a1.traceId, spansA.outer_a.traceId);
  assert.equal(spansA.child_a1.parentSpanId, spansA.outer_a.spanId);
  assert.equal(spansA.child_a2.traceId, spansA.outer_a.traceId);
  assert.equal(spansA.child_a2.parentSpanId, spansA.outer_a.spanId);

  assert.ok(spansA.outer_a.sourceFile?.endsWith('ts_helper.test.ts'));
  assert.equal(typeof spansA.outer_a.sourceLine, 'number');
  assert.ok((spansA.outer_a.sourceLine ?? 0) > 0);

  const inputA = spansA.outer_a.input as Record<string, unknown>;
  assert.deepEqual(inputA.vec, {
    __ldbg: 'vector',
    len: 1536,
    dtype: 'Float32Array',
    min: 0,
    max: 1535 * 0.25,
    sample: [0, 0.25, 0.5, 0.75, 1, 1.25],
  });
  assert.equal((inputA.circ as Record<string, unknown>).self, '[Circular]');
  assert.ok(JSON.stringify(inputA.deep).includes('[MaxDepth]'));
  assert.equal(inputA.nan, 'NaN');
  assert.equal(inputA.inf, 'Infinity');
  assert.equal(inputA.big, '99');
  assert.equal(inputA.apiKey, '[REDACTED]');
  assert.equal(inputA.authorization, '[REDACTED]');
  assert.match(String(inputA.longStr), /\[truncated \d+ chars\]$/);
  const longArr = inputA.longArr as unknown[];
  assert.equal(longArr.length, 51);
  assert.equal(longArr[0], 'item-0');
  assert.equal(longArr[49], 'item-49');
  assert.match(String(longArr[50]), /^\.\.\. \(\+\d+ more\)$/);

  const detailB = db.getTraceDetail(outerBTrace.traceId);
  assert.ok(detailB);
  assert.equal(detailB.spans.length, 1);
  assert.equal(detailB.events.length, 1);
  const evB = detailB.events[0];
  assert.equal(evB.spanId, detailB.spans[0].spanId);
  assert.ok(!evB.message.includes('secret-jwt-xyz'));
  assert.ok(!evB.message.includes('sk-proj-abcdef12345678'));
  assert.equal((evB.data as Record<string, unknown>).password, '[REDACTED]');
  assert.equal((evB.data as Record<string, unknown>).safe, 'visible');
});

test('captureFetch injects traceparent only on same-origin/loopback/propagateOrigins (excluding LDBG_URL), never double-wraps, and clones 422/500 bodies', async (t) => {
  const { db, srv } = await setupCollector(t);
  const realFetch = globalThis.fetch;
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;

  interface RecordedCall {
    url: string;
    headers: Headers;
  }
  const recorded: RecordedCall[] = [];

  const mockFetch = async (
    input: RequestInfo | URL,
    fetchInit?: RequestInit,
  ): Promise<Response> => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    if (urlStr.startsWith(srv.url)) {
      const hdrs = new Headers(
        fetchInit?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      if (urlStr !== `${srv.url}/v1/ingest`) {
        recorded.push({ url: urlStr, headers: hdrs });
      }
      return realFetch(input, fetchInit);
    }

    const hdrs = new Headers(
      fetchInit?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    recorded.push({ url: urlStr, headers: hdrs });

    if (urlStr.endsWith('/fail422')) {
      return new Response(JSON.stringify({ detail: 'unprocessable query' }), {
        status: 422,
        statusText: 'Unprocessable Entity',
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urlStr.endsWith('/fail500')) {
      return new Response(`500-err:${'x'.repeat(6000)}`, {
        status: 500,
        statusText: 'Internal Server Error',
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  g.window = {
    location: {
      origin: 'http://localhost:5173',
      href: 'http://localhost:5173/dashboard',
    },
  };
  globalThis.fetch = mockFetch as typeof fetch;

  t.after(() => {
    reset();
    globalThis.fetch = realFetch;
    if (prevWindow === undefined) {
      delete g.window;
    } else {
      g.window = prevWindow;
    }
  });

  init({ project: 'browser-fetch-test', url: srv.url, captureFetch: true });
  const wrappedRef = globalThis.fetch;
  assert.notEqual(wrappedRef, mockFetch);

  // Double init() must not double-wrap globalThis.fetch
  init({ project: 'browser-fetch-test', url: srv.url, captureFetch: true });
  assert.equal(globalThis.fetch, wrappedRef);

  await step('ui_chat_submit', async () => {
    await fetch('http://localhost:8000/chat', { method: 'POST' });
    await fetch('/api/chat', { method: 'POST' });
    await fetch('https://api.openai.com/v1/chat', { method: 'POST' });
    await fetch(`${srv.url}/v1/health`);

    const r422 = await fetch('http://localhost:8000/fail422', { method: 'POST' });
    assert.equal(r422.status, 422);
    // Caller must still be able to consume response body without "Body already used"
    assert.equal(await r422.text(), '{"detail":"unprocessable query"}');

    const r500 = await fetch('http://localhost:8000/fail500');
    assert.equal(r500.status, 500);
    const full500 = await r500.text();
    assert.equal(full500.length, 6008);
  });

  // Now allow https://api.openai.com via propagateOrigins
  init({
    project: 'browser-fetch-test',
    url: srv.url,
    captureFetch: true,
    propagateOrigins: ['https://api.openai.com'],
  });
  await fetch('https://api.openai.com/v1/chat', { method: 'POST' });

  await flush(1000);

  const byUrl = (u: string): RecordedCall | undefined =>
    recorded.find((r) => r.url === u);

  const localhostCall = byUrl('http://localhost:8000/chat');
  assert.ok(localhostCall);
  assert.match(
    localhostCall.headers.get('traceparent') ?? '',
    /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
  );
  assert.equal(localhostCall.headers.get('x-ldbg-trace-id'), null);

  const relCall = byUrl('/api/chat');
  assert.ok(relCall);
  assert.match(
    relCall.headers.get('traceparent') ?? '',
    /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
  );
  assert.equal(relCall.headers.get('x-ldbg-trace-id'), null);

  const openAiCalls = recorded.filter(
    (r) => r.url === 'https://api.openai.com/v1/chat',
  );
  assert.equal(openAiCalls.length, 2);
  assert.equal(openAiCalls[0].headers.get('traceparent'), null);
  assert.equal(openAiCalls[0].headers.get('x-ldbg-trace-id'), null);
  assert.match(
    openAiCalls[1].headers.get('traceparent') ?? '',
    /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
  );

  const ldbgHealthCall = byUrl(`${srv.url}/v1/health`);
  assert.ok(ldbgHealthCall);
  assert.equal(ldbgHealthCall.headers.get('traceparent'), null);
  assert.equal(ldbgHealthCall.headers.get('x-ldbg-trace-id'), null);

  const traces = db.queryTraces({ project: 'browser-fetch-test' });
  const uiTrace = traces.find((tr) => tr.name === 'ui_chat_submit');
  assert.ok(uiTrace);
  const detail = db.getTraceDetail(uiTrace.traceId);
  assert.ok(detail);
  const err422Span = detail.spans.find((s) => s.name.includes('/fail422'));
  const err500Span = detail.spans.find((s) => s.name.includes('/fail500'));
  assert.ok(err422Span);
  assert.equal(err422Span.kind, 'browser');
  assert.equal(err422Span.status, 'error');
  assert.ok(JSON.stringify(err422Span.error).includes('unprocessable query'));

  assert.ok(err500Span);
  assert.equal(err500Span.kind, 'browser');
  assert.equal(err500Span.status, 'error');
  const previewJson = JSON.stringify(err500Span.error);
  assert.ok(previewJson.includes('500-err:'));
  assert.ok(previewJson.length <= 4600);
});

test('httpMiddleware extracts valid traceparent, x-ldbg-trace-id, and falls back cleanly on malformed header', async (t) => {
  const { db, srv } = await setupCollector(t);
  init({ project: 'http-mw-test', url: srv.url });

  const mw = httpMiddleware();
  const appServer = http.createServer((req, res) => {
    mw(req, res, () => {
      void (async () => {
        if (req.url === '/chat') {
          await step(
            'rag_lookup',
            async () => {
              await delay(5);
              return { docs: 3 };
            },
            { kind: 'rag' },
          );
          res.statusCode = 200;
          res.end('ok');
          return;
        }
        if (req.url === '/boom') {
          res.statusCode = 500;
          res.end('server error');
          return;
        }
        res.statusCode = 200;
        res.end('default');
      })();
    });
  });

  await new Promise<void>((resolve) => {
    appServer.listen(0, '127.0.0.1', () => resolve());
  });
  t.after(async () => {
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
  });

  const port = (appServer.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const validTp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const r1 = await fetch(`${baseUrl}/chat`, {
    method: 'POST',
    headers: { traceparent: validTp },
  });
  assert.equal(r1.status, 200);

  const r2 = await fetch(`${baseUrl}/health`, {
    headers: { 'x-ldbg-trace-id': 'aabbccdd11223344aabbccdd11223344' },
  });
  assert.equal(r2.status, 200);

  const r3 = await fetch(`${baseUrl}/invalid`, {
    headers: { traceparent: 'invalid' },
  });
  assert.equal(r3.status, 200);

  const r4 = await fetch(`${baseUrl}/boom`, {
    headers: { traceparent: 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' },
  });
  assert.equal(r4.status, 500);

  await flush(1000);

  const detail1 = db.getTraceDetail('4bf92f3577b34da6a3ce929d0e0e4736');
  assert.ok(detail1);
  const httpSpan1 = detail1.spans.find((s) => s.kind === 'http' && s.name === 'POST /chat');
  const ragSpan = detail1.spans.find((s) => s.name === 'rag_lookup');
  assert.ok(httpSpan1);
  assert.ok(ragSpan);
  assert.equal(httpSpan1.parentSpanId, '00f067aa0ba902b7');
  assert.equal(ragSpan.parentSpanId, httpSpan1.spanId);

  const detail2 = db.getTraceDetail('aabbccdd11223344aabbccdd11223344');
  assert.ok(detail2);
  assert.equal(detail2.spans[0].name, 'GET /health');
  assert.equal(detail2.spans[0].parentSpanId, null);

  const traces = db.queryTraces({ project: 'http-mw-test' });
  const invalidTrace = traces.find((tr) => tr.name === 'GET /invalid');
  assert.ok(invalidTrace);
  assert.match(invalidTrace.traceId, /^[0-9a-f]{32}$/);
  assert.notEqual(invalidTrace.traceId, '0'.repeat(32));

  const boomTrace = traces.find((tr) => tr.name === 'GET /boom');
  assert.ok(boomTrace);
  assert.notEqual(boomTrace.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  assert.equal(boomTrace.status, 'error');
});

test('offline collector causes zero uncaught rejections and flush() resolves cleanly within timeout', async (t) => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown): void => {
    rejections.push(reason);
  };
  process.on('unhandledRejection', onRejection);
  t.after(() => {
    reset();
    process.off('unhandledRejection', onRejection);
  });

  init({ project: 'offline-test', url: 'http://127.0.0.1:1' });

  const t0 = Date.now();
  await step('offline_op', async (s) => {
    s.setOutput({ ok: false });
    log('offline log message');
    error(new Error('offline nonfatal error'));
  });
  await flush(300);
  const elapsed = Date.now() - t0;

  // Allow a microtask tick to catch any unhandled rejections
  await delay(20);
  assert.equal(rejections.length, 0);
  assert.ok(elapsed < 1000, `flush took too long: ${elapsed}ms`);
});

test('browser console.error, window.onerror, and unhandledrejection hooks emit error events when enabled', async (t) => {
  const { db, srv } = await setupCollector(t);
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const origConsoleError = console.error;

  const consoleCalls: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    consoleCalls.push(args);
  };

  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const winShim: Record<string, unknown> = {
    location: {
      origin: 'http://localhost:5173',
      href: 'http://localhost:5173/',
    },
    onerror: null,
    addEventListener(type: string, cb: (ev: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: (ev: unknown) => void) {
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent(ev: { type: string; reason?: unknown }) {
      for (const cb of listeners.get(ev.type) ?? []) {
        cb(ev);
      }
    },
  };
  g.window = winShim;

  t.after(() => {
    reset();
    console.error = origConsoleError;
    if (prevWindow === undefined) {
      delete g.window;
    } else {
      g.window = prevWindow;
    }
  });

  init({
    project: 'browser-hooks-test',
    url: srv.url,
    captureFetch: false,
    captureErrors: true,
    captureConsole: true,
  });

  console.error('render crashed', new Error('bad component state'));
  assert.equal(consoleCalls.length, 1);

  const onerror = winShim.onerror as (
    msg: string,
    src?: string,
    line?: number,
    col?: number,
    err?: Error,
  ) => void;
  assert.equal(typeof onerror, 'function');
  onerror(
    'Uncaught TypeError: cannot read foo',
    'http://localhost:5173/src/App.tsx',
    48,
    12,
    new TypeError('cannot read foo'),
  );

  (winShim.dispatchEvent as (ev: { type: string; reason?: unknown }) => void)({
    type: 'unhandledrejection',
    reason: new Error('unhandled promise failure'),
  });

  await flush(1000);

  const events = db.queryEvents({ project: 'browser-hooks-test', level: 'error' });
  const consoleEv = events.find((e) => e.source === 'browser_console');
  assert.ok(consoleEv);
  assert.ok(consoleEv.message.includes('render crashed'));
  assert.ok(JSON.stringify(consoleEv.data).includes('bad component state'));

  const onErrEv = events.find(
    (e) => e.source === 'unhandled_error' && e.message.includes('cannot read foo'),
  );
  assert.ok(onErrEv);
  assert.equal(onErrEv.sourceFile, 'http://localhost:5173/src/App.tsx');
  assert.equal(onErrEv.sourceLine, 48);
  assert.ok(JSON.stringify(onErrEv.data).includes('TypeError'));

  const rejEv = events.find(
    (e) =>
      e.source === 'unhandled_error' &&
      e.message.includes('unhandled promise failure'),
  );
  assert.ok(rejEv);
  assert.ok(JSON.stringify(rejEv.data).includes('unhandled promise failure'));

  // Verify reset() restores originals cleanly
  reset();
  assert.equal(winShim.onerror, null);
  console.error('after reset');
  assert.equal(consoleCalls.length, 2);
});

test('supports LDBG_URL/LDBG_PORT/LDBG_PROJECT/LDBG_RUN_ID env vars and has zero static node:* imports', async (t) => {
  const { db, srv } = await setupCollector(t);
  const prevEnv = {
    LDBG_URL: process.env.LDBG_URL,
    LDBG_PORT: process.env.LDBG_PORT,
    LDBG_PROJECT: process.env.LDBG_PROJECT,
    LDBG_RUN_ID: process.env.LDBG_RUN_ID,
  };
  t.after(() => {
    reset();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const port = new URL(srv.url).port;
  delete process.env.LDBG_URL;
  process.env.LDBG_PORT = port;
  process.env.LDBG_PROJECT = 'env-ts-proj';
  process.env.LDBG_RUN_ID = 'env-ts-run-1';

  init();
  log('hello from LDBG_PORT');
  await flush(1000);

  const runs = db.listRuns('env-ts-proj');
  assert.ok(runs.some((r) => r.id === 'env-ts-run-1' && r.project === 'env-ts-proj'));
  const events = db.queryEvents({ project: 'env-ts-proj', runId: 'env-ts-run-1' });
  assert.equal(events.length, 1);
  assert.equal(events[0].message, 'hello from LDBG_PORT');

  const sourceText = fs.readFileSync(
    path.resolve('helpers/ts/ldbg.ts'),
    'utf8',
  );
  assert.doesNotMatch(sourceText, /\bfrom\s+['"]node:/);
  assert.doesNotMatch(sourceText, /\brequire\s*\(\s*['"]node:/);
});

test('sanitizeValue handles DataView, ArrayBuffer, Date, RegExp, Map, Set, Error cause, DAG shared refs, and __proto__ safely', () => {
  const shared = { tag: 'shared-node' };
  const causeErr = new Error('root cause');
  const topErr = new Error('top error', { cause: causeErr });
  const buf = new ArrayBuffer(12);
  const dv = new DataView(buf);
  const d = new Date('2026-12-07T00:00:00.000Z');
  const badDate = new Date('invalid');
  const protoObj = Object.defineProperty(
    { normal: 1 },
    '__proto__',
    { value: { polluted: true }, enumerable: true },
  );

  const out = sanitizeValue({
    buf,
    dv,
    date: d,
    badDate,
    regex: /foo-\d+/gi,
    map: new Map<string, unknown>([
      ['apiKey', 'secret-map'],
      ['ok', 'val'],
    ]),
    set: new Set(['a', 'b']),
    err: topErr,
    dagA: shared,
    dagB: shared,
    protoObj,
  }) as Record<string, unknown>;

  assert.deepEqual(out.buf, { __ldbg: 'bytes', byteLength: 12 });
  assert.deepEqual(out.dv, { __ldbg: 'bytes', byteLength: 12 });
  assert.equal(out.date, '2026-12-07T00:00:00.000Z');
  assert.equal(out.badDate, 'Invalid Date');
  assert.equal(out.regex, '/foo-\\d+/gi');
  assert.deepEqual(out.map, { apiKey: '[REDACTED]', ok: 'val' });
  assert.deepEqual(out.set, ['a', 'b']);
  const errOut = out.err as Record<string, unknown>;
  assert.equal(errOut.message, 'top error');
  assert.equal((errOut.cause as Record<string, unknown>).message, 'root cause');
  assert.deepEqual(out.dagA, { tag: 'shared-node' });
  assert.deepEqual(out.dagB, { tag: 'shared-node' });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('captureFetch handles Request objects, IPv6 [::1] loopback, and network errors cleanly', async (t) => {
  const { db, srv } = await setupCollector(t);
  const realFetch = globalThis.fetch;
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;

  const seenCalls: Array<{ url: string; headers: Headers }> = [];
  const mockFetch = async (
    input: RequestInfo | URL,
    fetchInit?: RequestInit,
  ): Promise<Response> => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (urlStr.startsWith(srv.url)) {
      return realFetch(input, fetchInit);
    }
    const headers = new Headers(
      fetchInit?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    seenCalls.push({ url: urlStr, headers });
    if (urlStr.includes('/net-fail')) {
      throw new TypeError('network connection failed');
    }
    return new Response('ok', { status: 200 });
  };

  g.window = { location: { origin: 'http://localhost:5173' } };
  globalThis.fetch = mockFetch as typeof fetch;
  t.after(() => {
    reset();
    globalThis.fetch = realFetch;
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
  });

  init({ project: 'browser-edge-test', url: srv.url, captureFetch: true });

  const req = new Request('http://[::1]:8000/ipv6', {
    method: 'POST',
    headers: { 'x-custom': 'keep-me' },
  });
  const r = await fetch(req);
  assert.equal(r.status, 200);

  await assert.rejects(
    async () => fetch('http://localhost:8000/net-fail'),
    { message: 'network connection failed' },
  );

  await flush(1000);

  assert.equal(seenCalls.length, 2);
  assert.equal(seenCalls[0].headers.get('x-custom'), 'keep-me');
  assert.match(
    seenCalls[0].headers.get('traceparent') ?? '',
    /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
  );

  const traces = db.queryTraces({ project: 'browser-edge-test', status: 'error' });
  assert.equal(traces.length, 1);
  const detail = db.getTraceDetail(traces[0].traceId);
  assert.ok(detail);
  assert.equal(detail.spans[0].kind, 'browser');
  assert.equal(detail.spans[0].status, 'error');
  assert.ok(JSON.stringify(detail.spans[0].error).includes('network connection failed'));
});

test('httpMiddleware records synchronous throws, deduplicates finish/close, and offline queue stays bounded', async (t) => {
  const { db, srv } = await setupCollector(t);
  init({ project: 'mw-edge-test', url: srv.url });

  const mw = httpMiddleware();
  const listeners = new Map<string, Set<() => void>>();
  const fakeRes = {
    statusCode: 200,
    on(ev: string, fn: () => void) {
      let s = listeners.get(ev);
      if (!s) {
        s = new Set();
        listeners.set(ev, s);
      }
      s.add(fn);
    },
    off(ev: string, fn: () => void) {
      listeners.get(ev)?.delete(fn);
    },
  };

  assert.throws(
    () =>
      mw({ method: 'POST', url: '/sync-crash?token=secret', headers: {} }, fakeRes, () => {
        throw new Error('sync handler crash');
      }),
    { message: 'sync handler crash' },
  );
  // Subsequent close/finish events must not emit duplicate spans
  for (const fn of listeners.get('close') ?? []) fn();
  for (const fn of listeners.get('finish') ?? []) fn();

  await flush(1000);

  const traces = db.queryTraces({ project: 'mw-edge-test', status: 'error' });
  assert.equal(traces.length, 1);
  assert.equal(traces[0].name, 'POST /sync-crash');
  const detail = db.getTraceDetail(traces[0].traceId);
  assert.ok(detail);
  assert.equal(detail.spans.length, 1);
  assert.ok(JSON.stringify(detail.spans[0].error).includes('sync handler crash'));

  // Verify bounded queue (>1000 items) drops excess safely when offline
  reset();
  init({ project: 'queue-cap-test', url: 'http://127.0.0.1:1' });
  for (let i = 0; i < 1200; i++) {
    log(`msg-${i}`);
  }
  await flush(200);
  reset();
});

test('browser captureConsoleErrors, pagehide/visibilitychange keepalive flush (<=60KB chunks), and reset cleanup', async (t) => {
  const { db, srv } = await setupCollector(t);
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevDocument = g.document;
  const realFetch = globalThis.fetch;
  const origConsoleError = console.error;

  const consoleCalls: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    consoleCalls.push(args);
  };

  const winListeners = new Map<string, Set<(ev?: unknown) => void>>();
  const docListeners = new Map<string, Set<(ev?: unknown) => void>>();
  const winShim = {
    location: {
      origin: 'http://localhost:5173',
      href: 'http://localhost:5173/',
    },
    addEventListener(type: string, cb: (ev?: unknown) => void) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: (ev?: unknown) => void) {
      winListeners.get(type)?.delete(cb);
    },
    dispatch(type: string) {
      for (const cb of winListeners.get(type) ?? []) cb({ type });
    },
  };
  const docShim: {
    visibilityState: string;
    addEventListener: (type: string, cb: (ev?: unknown) => void) => void;
    removeEventListener: (type: string, cb: (ev?: unknown) => void) => void;
    dispatch: (type: string) => void;
  } = {
    visibilityState: 'visible',
    addEventListener(type: string, cb: (ev?: unknown) => void) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: (ev?: unknown) => void) {
      docListeners.get(type)?.delete(cb);
    },
    dispatch(type: string) {
      for (const cb of docListeners.get(type) ?? []) cb({ type });
    },
  };

  const keepaliveBodies: number[] = [];
  const wrappedFetch = async (
    input: RequestInfo | URL,
    fetchInit?: RequestInit,
  ): Promise<Response> => {
    if (fetchInit?.keepalive === true && typeof fetchInit.body === 'string') {
      keepaliveBodies.push(Buffer.byteLength(fetchInit.body, 'utf8'));
    }
    return realFetch(input, fetchInit);
  };

  g.window = winShim;
  g.document = docShim;
  globalThis.fetch = wrappedFetch as typeof fetch;

  t.after(() => {
    reset();
    console.error = origConsoleError;
    globalThis.fetch = realFetch;
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
    if (prevDocument === undefined) delete g.document;
    else g.document = prevDocument;
  });

  // 1. captureConsoleErrors: false disables console capture in browser
  init({
    project: 'console-opt-test',
    url: srv.url,
    captureFetch: false,
    captureErrors: false,
    captureConsoleErrors: false,
  });
  console.error('ignored console error');
  await flush(1000);
  assert.equal(
    db.queryEvents({ project: 'console-opt-test', source: 'browser_console' }).length,
    0,
  );
  reset();

  // 2. captureConsoleErrors: true captures console.error; pagehide drains >60KB queue in <=60_000 byte keepalive chunks
  init({
    project: 'keepalive-test',
    url: srv.url,
    captureFetch: false,
    captureErrors: false,
    captureConsoleErrors: true,
  });

  assert.equal(winListeners.get('pagehide')?.size, 1);
  assert.equal(docListeners.get('visibilitychange')?.size, 1);

  console.error('console via captureConsoleErrors');
  const bigMsg = 'm'.repeat(25_000);
  for (let i = 0; i < 4; i++) {
    log(`chunk-${i}-${bigMsg}`);
  }

  // visibilityState='visible' must not trigger keepalive flush
  docShim.visibilityState = 'visible';
  docShim.dispatch('visibilitychange');
  assert.equal(keepaliveBodies.length, 0);

  // Trigger pagehide synchronously; queued >100KB payload must split into <= 60_000 byte keepalive chunks
  winShim.dispatch('pagehide');
  assert.ok(
    keepaliveBodies.length >= 2,
    `expected multiple keepalive chunks, got ${keepaliveBodies.length}`,
  );
  for (const byteLen of keepaliveBodies) {
    assert.ok(byteLen <= 60_000, `keepalive chunk exceeded 60KB: ${byteLen}`);
  }

  await flush(1000);

  const events = db.queryEvents({ project: 'keepalive-test' });
  assert.ok(
    events.some(
      (e) =>
        e.source === 'browser_console' &&
        e.message.includes('console via captureConsoleErrors'),
    ),
  );
  assert.equal(events.filter((e) => e.message.startsWith('chunk-')).length, 4);

  // Also verify visibilityState='hidden' triggers keepalive flush
  const beforeVisCount = keepaliveBodies.length;
  log('visibility hidden event');
  docShim.visibilityState = 'hidden';
  docShim.dispatch('visibilitychange');
  assert.equal(keepaliveBodies.length, beforeVisCount + 1);
  await flush(1000);
  assert.ok(
    db
      .queryEvents({ project: 'keepalive-test' })
      .some((e) => e.message === 'visibility hidden event'),
  );

  // Verify reset() cleans up unload listeners
  reset();
  assert.equal(winListeners.get('pagehide')?.size ?? 0, 0);
  assert.equal(docListeners.get('visibilitychange')?.size ?? 0, 0);
});

test('step() isolates user return value and error from telemetry/sanitization failures', async (t) => {
  const { db, srv } = await setupCollector(t);
  init({ project: 'ts-safety-test', url: srv.url });

  const throwingGetterObj = {
    ok: true,
    get boom(): string {
      throw new Error('getter exploded');
    },
  };
  const throwingProxy = new Proxy(
    { tag: 'proxy-ok' },
    {
      getPrototypeOf() {
        throw new Error('proxy trap exploded');
      },
    },
  );
  const throwingToJson = {
    value: 99,
    toJSON() {
      throw new Error('toJSON exploded');
    },
  };

  const syncGetterRes = step('sync_getter', () => throwingGetterObj);
  assert.equal(syncGetterRes, throwingGetterObj);

  const syncProxyRes = step('sync_proxy', () => throwingProxy);
  assert.equal(syncProxyRes, throwingProxy);

  const asyncToJsonRes = await step('async_tojson', async () => throwingToJson);
  assert.equal(asyncToJsonRes, throwingToJson);

  await flush(1000);

  const traces = db.queryTraces({ project: 'ts-safety-test' });
  assert.equal(traces.length, 3);
  for (const tr of traces) {
    assert.equal(tr.status, 'ok');
  }
});
