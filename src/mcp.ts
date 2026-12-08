import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { openDatabase, type LdbgDatabase } from './db.js';
import type { EventRecord, SpanRecord, TraceDetail } from './types.js';

const levels = z.enum(['debug', 'info', 'warn', 'error']);
const sources = z.enum(['sdk', 'stdout', 'stderr', 'browser_console', 'unhandled_error']);
const statuses = z.enum(['running', 'ok', 'error']);
const kinds = z.enum(['browser', 'http', 'rag', 'llm', 'ml', 'fn', 'cli']);
const positive = z.number().int().positive();
const timestamp = z.number().int().nonnegative();
const payloadLimit = positive.max(262144);
const common = { project: z.string().optional(), run_id: z.string().optional() };
const limited = (value: number, maximum: number) => positive.max(maximum).default(value);
const annotations = { readOnlyHint: true, destructiveHint: false };

type CollectorOptions = { collectorUrl?: string | (() => string) };

export function truncatePayloadForMcp(value: unknown, maxChars: number): unknown {
  if (value === undefined || value === null) return value;
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  if (serialized === undefined || serialized.length <= maxChars) return value;
  let removed = serialized.length - maxChars;
  let marker = `... [mcp truncated ${removed} chars; pass max_payload_chars to expand]`;
  let prefixLength = Math.max(0, maxChars - marker.length);
  while (removed !== serialized.length - prefixLength) {
    removed = serialized.length - prefixLength;
    marker = `... [mcp truncated ${removed} chars; pass max_payload_chars to expand]`;
    prefixLength = Math.max(0, maxChars - marker.length);
  }
  return serialized.slice(0, prefixLength) + marker.slice(0, maxChars);
}

function previewSpan(span: SpanRecord, maxChars: number, includePayloads = true) {
  const { input, output, meta, error, ...rest } = span;
  return {
    ...rest,
    ...(includePayloads ? {
      ...(input === undefined ? {} : { input: truncatePayloadForMcp(input, maxChars) }),
      ...(output === undefined ? {} : { output: truncatePayloadForMcp(output, maxChars) }),
      ...(meta === undefined ? {} : { meta: truncatePayloadForMcp(meta, maxChars) }),
    } : {}),
    ...(error === undefined ? {} : { error: truncatePayloadForMcp(error, maxChars) }),
  };
}

function previewEvent(event: EventRecord, maxChars: number, includePayloads = true) {
  const { data, ...rest } = event;
  return { ...rest, ...(includePayloads && data !== undefined ? { data: truncatePayloadForMcp(data, maxChars) } : {}) };
}

export function formatTraceDetailForMcp(
  detail: TraceDetail,
  opts: { includePayloads?: boolean; maxPayloadChars?: number } = {},
) {
  const maxChars = opts.maxPayloadChars ?? 8000;
  const includePayloads = opts.includePayloads ?? true;
  const children = new Map<string | null, SpanRecord[]>();
  const spanIds = new Set(detail.spans.map((span) => span.spanId));
  for (const span of detail.spans) {
    const parent = span.parentSpanId && spanIds.has(span.parentSpanId) ? span.parentSpanId : null;
    const group = children.get(parent) ?? [];
    group.push(span);
    children.set(parent, group);
  }
  const spans: Array<ReturnType<typeof previewSpan> & { depth: number }> = [];
  const visited = new Set<string>();
  function visit(start: SpanRecord) {
    const stack = [{ span: start, depth: 0 }];
    while (stack.length) {
      const { span, depth } = stack.pop()!;
      if (visited.has(span.spanId)) continue;
      visited.add(span.spanId);
      spans.push({ ...previewSpan(span, maxChars, includePayloads), depth });
      const descendants = children.get(span.spanId) ?? [];
      for (let i = descendants.length - 1; i >= 0; i--) stack.push({ span: descendants[i], depth: depth + 1 });
    }
  }
  for (const span of children.get(null) ?? []) visit(span);
  for (const span of detail.spans) visit(span);
  return { trace: detail.trace, spans, events: detail.events.map((event) => previewEvent(event, maxChars, includePayloads)) };
}

function collectorUrl(opts: CollectorOptions): string {
  let url: string | undefined;
  try {
    url = typeof opts.collectorUrl === 'function' ? opts.collectorUrl() : opts.collectorUrl;
  } catch {
    // Fall back to the configured collector if the resolver is unavailable.
  }
  return (url || process.env.LDBG_URL || `http://127.0.0.1:${process.env.LDBG_PORT || '4319'}`).replace(/\/+$/, '');
}

export function createLdbgMcpServer(db: LdbgDatabase, opts: CollectorOptions = {}): McpServer {
  const server = new McpServer({ name: 'ldbg', version: '0.1.0' });
  function register<S extends z.ZodRawShape>(name: string, description: string, schema: S, handler: (args: z.infer<z.ZodObject<S>>) => unknown | Promise<unknown>) {
    server.registerTool<z.ZodRawShape, z.ZodRawShape>(name, { description, inputSchema: schema, annotations }, async (args) => {
      const value = await handler(args as z.infer<z.ZodObject<S>>);
      if (value === null) return { isError: true, content: [{ type: 'text' as const, text: 'Record not found' }] };
      return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
    });
  }
  register('list_projects', 'List projects with recorded activity.', {}, () => ({ projects: db.listProjects() }));
  register('list_runs', 'List recorded runs.', { project: z.string().optional(), limit: limited(20, 100) }, (a) => ({ runs: db.listRuns(a.project, a.limit) }));
  register('get_recent_errors', 'Find recent errors.', { ...common, limit: limited(20, 100) }, (a) => ({ errors: db.getRecentErrors({ project: a.project, runId: a.run_id, limit: a.limit }) }));
  register('get_error_groups', 'Group repeated errors.', { ...common, since_ms: timestamp.optional(), limit: limited(20, 100) }, (a) => ({ groups: db.getErrorGroups({ project: a.project, runId: a.run_id, sinceMs: a.since_ms, limit: a.limit }) }));
  register('search_traces', 'Search traces.', { ...common, q: z.string().optional(), status: statuses.optional(), git_commit: z.string().optional(), since_ms: timestamp.optional(), limit: limited(20, 100) }, (a) => ({ traces: db.queryTraces({ project: a.project, runId: a.run_id, q: a.q, status: a.status, gitCommit: a.git_commit, sinceMs: a.since_ms, limit: a.limit }) }));
  register('search_spans', 'Search spans.', {
    ...common,
    trace_id: z.string().optional(),
    kind: kinds.optional(),
    status: statuses.optional(),
    name: z.string().optional(),
    min_duration_ms: z.number().nonnegative().optional(),
    q: z.string().optional(),
    since_ms: timestamp.optional(),
    sort: z.enum(['newest', 'slowest']).default('newest'),
    limit: limited(30, 100),
    max_payload_chars: payloadLimit.default(4000),
  }, (a) => ({
    spans: db.searchSpans({
      project: a.project, runId: a.run_id, traceId: a.trace_id,
      kind: a.kind, status: a.status, name: a.name,
      minDurationMs: a.min_duration_ms, q: a.q, sinceMs: a.since_ms,
      sort: a.sort, limit: a.limit,
    }).map((span) => previewSpan(span, a.max_payload_chars)),
  }));
  register('get_trace_detail', 'Inspect a trace and its span tree.', { trace_id: z.string().min(1), include_payloads: z.boolean().default(true), max_payload_chars: payloadLimit.default(8000) }, (a) => {
    const detail = db.getTraceDetail(a.trace_id);
    return detail && formatTraceDetailForMcp(detail, { includePayloads: a.include_payloads, maxPayloadChars: a.max_payload_chars });
  });
  register('inspect_span', 'Inspect a span, its children and events.', { span_id: z.string().min(1), max_payload_chars: payloadLimit.default(65536) }, (a) => {
    const detail = db.getSpanDetail(a.span_id);
    if (!detail) return null;
    const preview = Math.min(a.max_payload_chars, 4000);
    return { ...detail, span: previewSpan(detail.span, a.max_payload_chars), childSpans: detail.childSpans.map((span) => previewSpan(span, preview)), events: detail.events.map((event) => previewEvent(event, preview)) };
  });
  register('tail_events', 'Return the newest events in chronological order.', {
    ...common,
    level: levels.optional(),
    source: sources.optional(),
    since_ms: timestamp.optional(),
    limit: limited(50, 200),
    max_payload_chars: payloadLimit.default(4000),
  }, (a) => ({
    events: db.queryEvents({
      project: a.project, runId: a.run_id, minLevel: a.level,
      source: a.source, sinceMs: a.since_ms, limit: a.limit, order: 'desc',
    }).reverse().map((event) => previewEvent(event, a.max_payload_chars)),
  }));
  register('search_events', 'Search recorded events.', {
    ...common,
    q: z.string().optional(),
    level: levels.optional(),
    min_level: levels.optional(),
    source: sources.optional(),
    git_commit: z.string().optional(),
    since_ms: timestamp.optional(),
    order: z.enum(['asc', 'desc']).default('desc'),
    limit: limited(50, 200),
    max_payload_chars: payloadLimit.default(4000),
  }, (a) => ({
    events: db.queryEvents({
      project: a.project, runId: a.run_id, q: a.q, level: a.level,
      minLevel: a.min_level, source: a.source, gitCommit: a.git_commit,
      sinceMs: a.since_ms, order: a.order, limit: a.limit,
    }).map((event) => previewEvent(event, a.max_payload_chars)),
  }));
  register('get_run_summary', 'Summarize a run.', { run_id: z.string().min(1) }, (a) => {
    const summary = db.getRunSummary(a.run_id);
    return summary && { ...summary, slowestSpans: summary.slowestSpans.map((span) => previewSpan(span, 4000)), topErrors: summary.topErrors.map((error) => ({ ...error, error: truncatePayloadForMcp(error.error, 4000) })), loopBursts: { ...summary.loopBursts, events: summary.loopBursts.events.map((event) => previewEvent(event, 4000)) } };
  });
  register('get_loop_bursts', 'Find collapsed trace and event bursts.', { ...common, since_ms: timestamp.optional(), limit: limited(20, 100) }, (a) => {
    const bursts = db.getLoopBursts({ project: a.project, runId: a.run_id, sinceMs: a.since_ms, limit: a.limit });
    return { ...bursts, events: bursts.events.map((event) => previewEvent(event, 4000)) };
  });
  register('search_by_source', 'Find spans and events by source location.', {
    file: z.string().min(1),
    line: positive.optional(),
    line_window: z.number().int().nonnegative().default(0),
    ...common,
    limit: limited(30, 100),
    max_payload_chars: payloadLimit.default(4000),
  }, (a) => {
    const result = db.searchBySource({
      file: a.file, line: a.line, lineWindow: a.line_window,
      project: a.project, runId: a.run_id, limit: a.limit,
    });
    return {
      spans: result.spans.map((span) => previewSpan(span, a.max_payload_chars)),
      events: result.events.map((event) => previewEvent(event, a.max_payload_chars)),
    };
  });
  register('compare_runs', 'Compare two runs.', { base_run_id: z.string().min(1), target_run_id: z.string().min(1) }, (a) => db.compareRuns(a.base_run_id, a.target_run_id));
  register('compare_traces', 'Compare two traces.', { trace_a: z.string().min(1), trace_b: z.string().min(1) }, (a) => db.compareTraces(a.trace_a, a.trace_b));
  register('get_collector_status', 'Get database and HTTP collector status.', {}, async () => {
    const url = collectorUrl(opts);
    let reachable = false;
    try {
      const response = await fetch(`${url}/v1/health`, { signal: AbortSignal.timeout(250) });
      reachable = response.ok;
    } catch {
      // An offline collector does not prevent database queries.
    }
    return { ...db.getCollectorStatus(), httpCollectorReachable: reachable, httpCollectorUrl: url };
  });
  return server;
}

export async function runMcpStdioServer(opts: CollectorOptions & { dbPath?: string } = {}): Promise<void> {
  const db = openDatabase(opts.dbPath);
  const server = createLdbgMcpServer(db, opts);
  const transport = new StdioServerTransport();
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
  const onClose = () => resolveClosed();
  const onOutputError = (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') resolveClosed();
    else process.stderr.write(`${error.message}\n`);
  };
  transport.onclose = onClose;
  process.stdin.once('end', onClose);
  process.stdin.once('close', onClose);
  process.once('SIGINT', onClose);
  process.once('SIGTERM', onClose);
  process.stdout.on('error', onOutputError);
  try {
    await server.connect(transport);
    await closed;
  } finally {
    try {
      await server.close();
    } finally {
      process.stdin.off('end', onClose);
      process.stdin.off('close', onClose);
      process.off('SIGINT', onClose);
      process.off('SIGTERM', onClose);
      process.stdout.off('error', onOutputError);
      process.stdin.pause();
      db.close();
    }
  }
}
