import test from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openDatabase } from '../src/db.js';
import { createLdbgMcpServer, truncatePayloadForMcp } from '../src/mcp.js';
import { startServer } from '../src/server.js';

const toolNames = [
  'list_projects', 'list_runs', 'get_recent_errors', 'get_error_groups',
  'search_traces', 'search_spans', 'get_trace_detail', 'inspect_span',
  'tail_events', 'search_events', 'get_run_summary', 'get_loop_bursts',
  'search_by_source', 'compare_runs', 'compare_traces', 'get_collector_status',
];

test('payload previews stay within the limit including the truncation marker', () => {
  const text = 'x'.repeat(1000);
  for (const value of [text, { text }]) {
    const preview = truncatePayloadForMcp(value, 100);
    assert.equal(typeof preview, 'string');
    assert.equal((preview as string).length, 100);
    assert.match(preview as string, /mcp truncated \d+ chars/);
  }
  const tiny = truncatePayloadForMcp(text, 5);
  assert.equal(typeof tiny, 'string');
  assert.ok((tiny as string).length <= 5);
  assert.match(truncatePayloadForMcp(text, 35) as string, /truncated 1000 chars/);
});

async function setup(t: test.TestContext) {
  const db = openDatabase(':memory:');
  const server = createLdbgMcpServer(db, { collectorUrl: 'http://127.0.0.1:1///' });
  const client = new Client({ name: 'mcp-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); db.close(); });
  return { db, client };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  const content = result.content as Array<{ type: string; text: string }>;
  assert.equal(content[0].type, 'text');
  return JSON.parse(content[0].text);
}

test('registers all read-only tools and handles empty results and missing IDs', async (t) => {
  const { client } = await setup(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), toolNames.toSorted());
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.equal(tool.annotations?.destructiveHint, false);
  }
  for (const [name, field, args] of [
    ['list_projects', 'projects', {}], ['list_runs', 'runs', {}],
    ['get_recent_errors', 'errors', {}], ['get_error_groups', 'groups', {}],
    ['search_traces', 'traces', {}], ['search_spans', 'spans', {}],
    ['tail_events', 'events', {}], ['search_events', 'events', {}],
    ['search_by_source', 'spans', { file: 'app.py' }],
    ['get_loop_bursts', 'events', {}],
  ] as const) assert.deepEqual((await call(client, name, args))[field], []);
  for (const [name, args] of [
    ['get_trace_detail', { trace_id: 'missing' }], ['inspect_span', { span_id: 'missing' }],
    ['get_run_summary', { run_id: 'missing' }],
    ['compare_runs', { base_run_id: 'missing', target_run_id: 'missing' }],
    ['compare_traces', { trace_a: 'missing', trace_b: 'missing' }],
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, name);
  }
  const status = await call(client, 'get_collector_status');
  assert.deepEqual(status.counts, { runs: 0, traces: 0, spans: 0, events: 0 });
  assert.equal(status.httpCollectorUrl, 'http://127.0.0.1:1');
  assert.equal(status.httpCollectorReachable, false);
});

test('formats a trace tree, caps payloads, and preserves errors when payloads are omitted', async (t) => {
  const { db, client } = await setup(t);
  const traceId = 'a'.repeat(32);
  const rootId = '1'.repeat(16);
  const childId = '2'.repeat(16);
  const payload = 'x'.repeat(9000);
  db.ingest({
    run: { id: 'run', project: 'app', runtime: 'node', startedAt: 1 },
    traces: [{ traceId, runId: 'run', project: 'app', name: 'request', status: 'error', startedAt: 1 }],
    spans: [
      { spanId: rootId, traceId, runId: 'run', project: 'app', kind: 'http', name: 'root', status: 'error', startedAt: 1, input: payload, error: { message: payload } },
      { spanId: childId, parentSpanId: rootId, traceId, runId: 'run', project: 'app', kind: 'fn', name: 'child', status: 'ok', startedAt: 2, input: payload },
    ],
    events: [{ runId: 'run', traceId, spanId: rootId, project: 'app', level: 'error', source: 'sdk', message: 'failure', data: payload, createdAt: 3 }],
  });
  const detail = await call(client, 'get_trace_detail', { trace_id: traceId, max_payload_chars: 500 });
  assert.deepEqual(detail.spans.map((span: { spanId: string; depth: number }) => [span.spanId, span.depth]), [[rootId, 0], [childId, 1]]);
  assert.match(detail.spans[0].input, /mcp truncated/);
  assert.match(detail.events[0].data, /mcp truncated/);
  const omitted = await call(client, 'get_trace_detail', { trace_id: traceId, include_payloads: false });
  assert.equal('input' in omitted.spans[0], false);
  assert.equal('data' in omitted.events[0], false);
  assert.ok(omitted.spans[0].error);
  const inspected = await call(client, 'inspect_span', { span_id: rootId });
  assert.equal(inspected.span.input, payload);
  assert.match(inspected.childSpans[0].input, /mcp truncated/);
});

test('tail selects newest matching events and returns them chronologically', async (t) => {
  const { db, client } = await setup(t);
  db.ingest({ run: { id: 'run', project: 'app', runtime: 'node', startedAt: 1 }, events: [
    { runId: 'run', project: 'app', source: 'stdout', level: 'warn', message: 'old warning', createdAt: 1 },
    { runId: 'run', project: 'app', source: 'stderr', level: 'error', message: 'new error', createdAt: 2 },
    { runId: 'run', project: 'app', source: 'sdk', level: 'info', message: 'ignored info', createdAt: 3 },
    { runId: 'run', project: 'app', source: 'sdk', level: 'warn', message: 'new warning', createdAt: 4 },
  ] });
  const tail = await call(client, 'tail_events', { level: 'warn', limit: 2 });
  assert.deepEqual(tail.events.map((event: { message: string }) => event.message), ['new error', 'new warning']);
  const search = await call(client, 'search_events', { q: 'warning' });
  assert.equal(search.events.length, 2);
});

test('queries, summarizes and compares persisted data through the tools', async (t) => {
  const { db, client } = await setup(t);
  const traceId = 'b'.repeat(32);
  const spanId = 'b'.repeat(16);
  db.ingest({
    run: { id: 'run', project: 'app', runtime: 'node', startedAt: 1, gitCommit: 'abc123' },
    traces: [{ traceId, runId: 'run', project: 'app', name: 'request', status: 'error', startedAt: 1, burstCount: 5, loopDetected: true }],
    spans: [{ spanId, traceId, runId: 'run', project: 'app', kind: 'fn', name: 'retrieve', status: 'error', startedAt: 1, durationMs: 10, sourceFile: 'app.py', sourceLine: 15, error: { message: 'query failure' } }],
    events: [{ runId: 'run', project: 'app', level: 'error', source: 'stderr', message: 'standalone failure', sourceFile: 'app.py', sourceLine: 16, createdAt: 2 }],
  });
  assert.equal((await call(client, 'list_runs', { project: 'app' })).runs.length, 1);
  assert.equal((await call(client, 'get_recent_errors', { run_id: 'run' })).errors.length, 2);
  assert.equal((await call(client, 'get_error_groups', { run_id: 'run' })).groups.length, 2);
  assert.equal((await call(client, 'search_traces', { status: 'error' })).traces[0].traceId, traceId);
  assert.equal((await call(client, 'search_spans', { name: 'retrieve' })).spans[0].spanId, spanId);
  assert.equal((await call(client, 'get_run_summary', { run_id: 'run' })).traceCounts.error, 1);
  assert.equal((await call(client, 'get_loop_bursts', { run_id: 'run' })).traces[0].traceId, traceId);
  const source = await call(client, 'search_by_source', { file: 'app.py', line: 15, line_window: 1 });
  assert.equal(source.spans[0].spanId, spanId);
  assert.equal(source.events[0].message, 'standalone failure');
  const runs = await call(client, 'compare_runs', { base_run_id: 'run', target_run_id: 'run' });
  assert.equal(runs.summaryDiff.errorRateDelta, 0);
  const traces = await call(client, 'compare_traces', { trace_a: traceId, trace_b: traceId });
  assert.equal(traces.spanDiffs[0].spanIdA, spanId);
});

test('reports a live collector and strips trailing URL slashes', async (t) => {
  const { startServer } = await import('../src/server.js');
  const db = openDatabase(':memory:');
  const collector = await startServer({ db, port: 0 });
  const server = createLdbgMcpServer(db, { collectorUrl: `${collector.url}///` });
  const client = new Client({ name: 'mcp-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); await collector.close(); db.close(); });
  const status = await call(client, 'get_collector_status');
  assert.equal(status.httpCollectorUrl, collector.url);
  assert.equal(status.httpCollectorReachable, true);
});

test('collector status times out when the HTTP collector does not respond', { timeout: 5000 }, async (t) => {
  const sockets = new Set<net.Socket>();
  const listener = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  });
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const db = openDatabase(':memory:');
  const server = createLdbgMcpServer(db, { collectorUrl: `http://127.0.0.1:${address.port}` });
  const client = new Client({ name: 'mcp-timeout-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); db.close(); });
  const startedAt = Date.now();
  assert.equal((await call(client, 'get_collector_status')).httpCollectorReachable, false);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 150 && elapsed < 1500, `Unexpected timeout duration: ${elapsed} ms`);
});

test('trace formatting retains orphaned and cyclic spans without recursion', async () => {
  const { formatTraceDetailForMcp } = await import('../src/mcp.js');
  const base = { traceId: 'trace', runId: 'run', project: 'app', kind: 'fn' as const, name: 'step', status: 'ok' as const, startedAt: 1 };
  const spans = [
    { ...base, spanId: 'orphan', parentSpanId: 'missing' },
    { ...base, spanId: 'cycle-a', parentSpanId: 'cycle-b' },
    { ...base, spanId: 'cycle-b', parentSpanId: 'cycle-a' },
  ];
  const detail = formatTraceDetailForMcp({ trace: { traceId: 'trace', runId: 'run', project: 'app', name: 'request', status: 'ok', startedAt: 1, spanCount: 3, errorCount: 0 }, spans, events: [] });
  assert.deepEqual(detail.spans.map((span) => [span.spanId, span.depth]), [['orphan', 0], ['cycle-a', 0], ['cycle-b', 1]]);
});

test('source CLI serves MCP during concurrent collector writes and shuts down on EOF and SIGTERM', { timeout: 15_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ldbg-mcp-stdio-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const listener = net.createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', path.resolve(import.meta.dirname, '../src/cli.ts'), 'mcp'],
    env: { PATH: process.env.PATH ?? '', LDBG_HOME: dir, LDBG_PORT: String(port), LDBG_DB_PATH: '', LDBG_URL: '' },
    stderr: 'pipe',
  });
  let stderr = '';
  const protocolErrors: Error[] = [];
  transport.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const client = new Client({ name: 'ldbg-stdio-test', version: '1.0.0' });
  client.onerror = (error) => { protocolErrors.push(error); };
  t.after(async () => { await transport.close(); });
  await client.connect(transport);
  const child = (transport as unknown as { _process: ChildProcess })._process;
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), toolNames.toSorted());
  assert.deepEqual(await call(client, 'list_projects'), { projects: [] });
  assert.equal((await call(client, 'get_collector_status')).httpCollectorReachable, false);

  const db = openDatabase(path.join(dir, 'ldbg.db'));
  t.after(() => db.close());
  const collector = await startServer({ db, port, host: '127.0.0.1', retentionIntervalMs: 0 });
  t.after(async () => { await collector.close(); });
  const traceId = 'c'.repeat(32);
  const spanId = 'c'.repeat(16);
  const response = await fetch(`${collector.url}/v1/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      run: { id: 'stdio-run', project: 'app', runtime: 'node', startedAt: 1 },
      traces: [{ traceId, runId: 'stdio-run', project: 'app', name: 'request', status: 'error', startedAt: 1, burstCount: 5, loopDetected: true }],
      spans: [{ spanId, traceId, runId: 'stdio-run', project: 'app', kind: 'fn', name: 'retrieve', status: 'error', startedAt: 1, durationMs: 10, sourceFile: 'app.py', sourceLine: 15, error: { message: 'query failure' } }],
      events: [{ runId: 'stdio-run', project: 'app', source: 'stdout', level: 'info', message: 'stdout message', createdAt: 2 }],
    }),
  });
  assert.equal(response.status, 200, await response.text());
  assert.equal((await call(client, 'get_recent_errors')).errors[0].traceId, traceId);
  assert.equal((await call(client, 'get_error_groups')).groups[0].sampleTraceId, traceId);
  assert.equal((await call(client, 'search_spans', { name: 'retrieve' })).spans[0].spanId, spanId);
  assert.equal((await call(client, 'get_trace_detail', { trace_id: traceId })).spans[0].spanId, spanId);
  assert.equal((await call(client, 'inspect_span', { span_id: spanId })).span.spanId, spanId);
  assert.equal((await call(client, 'get_loop_bursts')).traces[0].burstCount, 5);
  assert.equal((await call(client, 'tail_events')).events[0].message, 'stdout message');
  assert.equal((await call(client, 'get_collector_status')).httpCollectorReachable, true);

  const startedAt = Date.now();
  await client.close();
  assert.deepEqual(await exit, { code: 0, signal: null });
  assert.ok(Date.now() - startedAt < 2000, 'MCP server did not exit within 2 seconds');
  assert.deepEqual(protocolErrors, []);
  assert.doesNotMatch(stderr, /ExperimentalWarning/);

  const signalTransport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', path.resolve(import.meta.dirname, '../src/cli.ts'), 'mcp'],
    env: { PATH: process.env.PATH ?? '', LDBG_HOME: dir, LDBG_PORT: String(port), LDBG_DB_PATH: '', LDBG_URL: '' },
    stderr: 'pipe',
  });
  const signalClient = new Client({ name: 'ldbg-signal-test', version: '1.0.0' });
  t.after(async () => { await signalTransport.close(); });
  await signalClient.connect(signalTransport);
  const signalChild = (signalTransport as unknown as { _process: ChildProcess })._process;
  const signalExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    signalChild.once('exit', (code, signal) => resolve({ code, signal }));
  });
  signalChild.kill('SIGTERM');
  assert.deepEqual(await signalExit, { code: 0, signal: null });
});
