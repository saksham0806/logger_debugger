import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openDatabase } from '../src/db.js';
import { createLdbgMcpServer } from '../src/mcp.js';

async function setup(t: test.TestContext) {
  const db = openDatabase(':memory:');
  const server = createLdbgMcpServer(db);
  const client = new Client({ name: 'independent-acceptance', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); db.close(); });
  return { db, client };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert.notEqual(result.isError, true, `${name}: ${JSON.stringify(result)}`);
  const content = result.content as Array<{ type: string; text: string }>;
  assert.equal(content[0].type, 'text');
  return JSON.parse(content[0].text);
}

test('tool boundaries reject invalid required values, enums, and limits without closing the session', async (t) => {
  const { client } = await setup(t);
  for (const [name, args] of [
    ['list_runs', { limit: 0 }], ['list_runs', { limit: 101 }],
    ['get_recent_errors', { limit: 1.5 }], ['get_error_groups', { since_ms: -1 }],
    ['search_traces', { status: 'failed' }], ['search_spans', { sort: 'fastest' }],
    ['search_spans', { min_duration_ms: -1 }], ['get_trace_detail', { trace_id: '' }],
    ['inspect_span', {}], ['tail_events', { limit: 201 }],
    ['search_events', { order: 'sideways' }], ['search_events', { max_payload_chars: 262145 }],
    ['get_run_summary', { run_id: '' }], ['get_loop_bursts', { limit: -1 }],
    ['search_by_source', { file: 'app', line_window: -1 }],
    ['compare_runs', { base_run_id: 'a' }], ['compare_traces', { trace_a: '', trace_b: 'b' }],
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, `${name}: ${JSON.stringify(result)}`);
  }
  assert.deepEqual(await call(client, 'list_projects'), { projects: [] });
});

test('combined filters and equal event timestamps select the correct records', async (t) => {
  const { db, client } = await setup(t);
  db.ingest({ run: { id: 'one', project: 'app', runtime: 'node', startedAt: 1, gitCommit: 'abc' },
    traces: [{ traceId: 'trace-one', runId: 'one', project: 'app', name: 'request', status: 'error', startedAt: 10 }],
    spans: [
      { spanId: 'match', traceId: 'trace-one', runId: 'one', project: 'app', kind: 'fn', name: 'fetch_data', status: 'error', startedAt: 11, durationMs: 20, sourceFile: 'my_file.ts', sourceLine: 20 },
      { spanId: 'other', traceId: 'trace-one', runId: 'one', project: 'app', kind: 'fn', name: 'fetchXdata', status: 'error', startedAt: 12, durationMs: 30, sourceFile: 'myXfile.ts', sourceLine: 20 },
    ],
    events: [
      { runId: 'one', project: 'app', source: 'sdk', level: 'warn', message: 'first', createdAt: 30 },
      { runId: 'one', project: 'app', source: 'sdk', level: 'error', message: 'second', createdAt: 30 },
      { runId: 'one', project: 'app', source: 'sdk', level: 'warn', message: 'third', createdAt: 30 },
    ] });
  db.ingest({ run: { id: 'two', project: 'other', runtime: 'node', startedAt: 1, gitCommit: 'def' }, events: [
    { runId: 'two', project: 'other', source: 'sdk', level: 'error', message: 'excluded', createdAt: 31 },
  ] });
  const spans = await call(client, 'search_spans', { project: 'app', run_id: 'one', kind: 'fn', status: 'error', name: 'fetch_data', min_duration_ms: 20 });
  assert.deepEqual(spans.spans.map((s: { spanId: string }) => s.spanId), ['match']);
  const source = await call(client, 'search_by_source', { file: 'my_file.ts', project: 'app', line: 20 });
  assert.deepEqual(source.spans.map((s: { spanId: string }) => s.spanId), ['match']);
  const tail = await call(client, 'tail_events', { run_id: 'one', level: 'warn', limit: 2 });
  assert.deepEqual(tail.events.map((e: { message: string }) => e.message), ['second', 'third']);
  const search = await call(client, 'search_events', { project: 'app', run_id: 'one', git_commit: 'abc', min_level: 'warn', order: 'asc' });
  assert.deepEqual(search.events.map((e: { message: string }) => e.message), ['first', 'second', 'third']);
  const exact = await call(client, 'search_events', { run_id: 'one', level: 'warn', min_level: 'error' });
  assert.deepEqual(exact.events, []);
});

test('payload limits apply independently to every span field and attached event', async (t) => {
  const { db, client } = await setup(t);
  const payload = 'x'.repeat(600);
  db.ingest({ run: { id: 'run', project: 'app', runtime: 'node', startedAt: 1 },
    traces: [{ traceId: 'trace', runId: 'run', project: 'app', name: 'request', status: 'error', startedAt: 1 }],
    spans: [{ spanId: 'span', traceId: 'trace', runId: 'run', project: 'app', kind: 'fn', name: 'step', status: 'error', startedAt: 1, input: payload, output: payload, meta: { payload }, error: { payload } }],
    events: [{ runId: 'run', traceId: 'trace', spanId: 'span', project: 'app', level: 'error', source: 'sdk', message: 'failure', data: { payload }, createdAt: 2 }] });
  const detail = await call(client, 'get_trace_detail', { trace_id: 'trace', max_payload_chars: 100 });
  for (const value of [detail.spans[0].input, detail.spans[0].output, detail.spans[0].meta, detail.spans[0].error, detail.events[0].data]) {
    assert.equal(typeof value, 'string');
    assert.equal(value.length, 100);
    assert.match(value, /mcp truncated/);
  }
  const omitted = await call(client, 'get_trace_detail', { trace_id: 'trace', include_payloads: false, max_payload_chars: 100 });
  for (const key of ['input', 'output', 'meta']) assert.equal(key in omitted.spans[0], false);
  assert.equal('data' in omitted.events[0], false);
  assert.equal(omitted.spans[0].error.length, 100);
});

test('stdio resolves --db before LDBG_DB_PATH before LDBG_HOME', { timeout: 15000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ldbg-mcp-precedence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const explicit = path.join(dir, 'explicit.db');
  const envDb = path.join(dir, 'env.db');
  const home = path.join(dir, 'home');
  for (const [filename, project] of [[explicit, 'explicit'], [envDb, 'environment'], [path.join(home, 'ldbg.db'), 'home']]) {
    const db = openDatabase(filename);
    db.ingest({ run: { id: project, project, runtime: 'node', startedAt: 1 } });
    db.close();
  }
  for (const [args, envPath, expected] of [[['--db', explicit], envDb, 'explicit'], [[], envDb, 'environment'], [[], '', 'home']] as const) {
    const transport = new StdioClientTransport({ command: process.execPath,
      args: ['--import', 'tsx', path.resolve(import.meta.dirname, '../src/cli.ts'), 'mcp', ...args],
      env: { PATH: process.env.PATH ?? '', LDBG_HOME: home, LDBG_DB_PATH: envPath }, stderr: 'pipe' });
    const client = new Client({ name: 'path-precedence', version: '1' });
    try {
      await client.connect(transport);
      const result = await call(client, 'list_projects');
      assert.deepEqual(result.projects.map((p: { project: string }) => p.project), [expected]);
    } finally { await client.close(); }
  }
});
