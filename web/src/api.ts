import type {
  EventLevel,
  EventRecord,
  EventSource,
  ProjectSummary,
  RunRecord,
  SpanKind,
  SpanRecord,
  SpanStatus,
  StreamDelta,
  TraceDetail,
  TraceRecord,
} from './types';

function buildQuery(params: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (val !== undefined && val !== '') {
      sp.set(key, String(val));
    }
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const errBody = (await res.json()) as { error?: unknown };
      if (typeof errBody.error === 'string' && errBody.error.length > 0) {
        message = errBody.error;
      }
    } catch {
      // Fall back to HTTP status text.
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export async function fetchProjects(): Promise<ProjectSummary[]> {
  const data = await fetchJson<{ projects: ProjectSummary[] }>('/v1/projects');
  return data.projects;
}

export async function fetchRuns(
  project?: string,
  limit = 50,
): Promise<RunRecord[]> {
  const qs = buildQuery({ project, limit });
  const data = await fetchJson<{ runs: RunRecord[] }>(`/v1/runs${qs}`);
  return data.runs;
}

export async function fetchTraces(opts: {
  project?: string;
  runId?: string;
  status?: SpanStatus;
  q?: string;
  limit?: number;
}): Promise<TraceRecord[]> {
  const qs = buildQuery({
    project: opts.project,
    runId: opts.runId,
    status: opts.status,
    q: opts.q?.trim() || undefined,
    limit: opts.limit ?? 120,
  });
  const data = await fetchJson<{ traces: TraceRecord[] }>(`/v1/traces${qs}`);
  return data.traces;
}

export async function fetchTraceDetail(traceId: string): Promise<TraceDetail> {
  return fetchJson<TraceDetail>(`/v1/traces/${encodeURIComponent(traceId)}`);
}

export async function fetchEvents(opts: {
  project?: string;
  runId?: string;
  level?: EventLevel;
  source?: EventSource;
  q?: string;
  limit?: number;
}): Promise<EventRecord[]> {
  const qs = buildQuery({
    project: opts.project,
    runId: opts.runId,
    level: opts.level,
    source: opts.source,
    q: opts.q?.trim() || undefined,
    limit: opts.limit ?? 250,
  });
  const data = await fetchJson<{ events: EventRecord[] }>(`/v1/events${qs}`);
  return data.events;
}

export async function clearData(target: {
  project?: string;
  runId?: string;
  all?: boolean;
}): Promise<void> {
  await fetchJson<{ ok: boolean }>('/v1/clear', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(target),
  });
}

export type StreamConnectionState = 'connecting' | 'open' | 'error';

export function openStream(opts: {
  project?: string;
  runId?: string;
  onDelta: (delta: StreamDelta) => void;
  onStateChange?: (state: StreamConnectionState) => void;
}): () => void {
  const qs = buildQuery({
    project: opts.project,
    runId: opts.runId,
  });
  const es = new EventSource(`/v1/stream${qs}`);
  opts.onStateChange?.('connecting');

  es.onopen = () => {
    opts.onStateChange?.('open');
  };

  es.onerror = () => {
    opts.onStateChange?.('error');
  };

  es.onmessage = (event) => {
    try {
      const parsed = JSON.parse(event.data) as StreamDelta;
      if (parsed && typeof parsed === 'object' && 'kind' in parsed) {
        opts.onDelta(parsed);
      }
    } catch {
      // Ignore malformed SSE frames.
    }
  };

  return () => {
    es.close();
  };
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /(?:\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()#%*+\-./][A-Za-z0-9]|\u001b[@-Z\\-_])/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

export function formatDuration(ms?: number | null): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    return '—';
  }
  if (ms < 1000) {
    return `${Math.max(0, Math.round(ms))}ms`;
  }
  if (ms < 60_000) {
    return `${(ms / 1000).toFixed(2)}s`;
  }
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

export function formatClockTime(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const mmm = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${mmm}`;
}

export function formatRelativeTime(ms: number, now = Date.now()): string {
  const diff = Math.max(0, now - ms);
  if (diff < 2000) return 'just now';
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return new Date(ms).toLocaleDateString();
}

export function formatGitRef(
  branch?: string | null,
  commit?: string | null,
  dirty?: boolean,
): string | null {
  if (!branch && !commit) return null;
  const base = branch && commit ? `${branch}@${commit}` : branch || commit || '';
  return `${base}${dirty ? ' *' : ''}`;
}

export function formatSourceLocation(
  file?: string | null,
  line?: number | null,
): string | null {
  if (!file) return null;
  return line != null ? `${file}:${line}` : file;
}

export function compactSourceLocation(
  file?: string | null,
  line?: number | null,
): string | null {
  if (!file) return null;
  const parts = file.split(/[/\\]/).filter(Boolean);
  const shortFile = parts.length > 2 ? parts.slice(-2).join('/') : file;
  return line != null ? `${shortFile}:${line}` : shortFile;
}

export function statusLabel(status: SpanStatus): string {
  switch (status) {
    case 'error':
      return '[ERR]';
    case 'ok':
      return '[OK]';
    case 'running':
      return '[RUN]';
  }
}

export function kindLabel(kind: SpanKind): string {
  return `[${kind}]`;
}

export function formatErrorText(err: unknown): {
  headline: string;
  stack?: string;
  raw?: unknown;
} {
  if (err === null || err === undefined) {
    return { headline: '' };
  }
  if (typeof err === 'string') {
    const clean = stripAnsi(err);
    const firstLine = clean.split('\n')[0] || clean;
    return {
      headline: firstLine,
      ...(clean.includes('\n') ? { stack: clean } : {}),
    };
  }
  if (typeof err === 'object') {
    const obj = err as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name : '';
    const message = typeof obj.message === 'string' ? stripAnsi(obj.message) : '';
    const stack = typeof obj.stack === 'string' ? stripAnsi(obj.stack) : undefined;
    const body = typeof obj.body === 'string' ? stripAnsi(obj.body) : undefined;
    const headline =
      name && message
        ? `${name}: ${message}`
        : message || name || JSON.stringify(err);
    return {
      headline,
      stack: stack ?? (body ? `Response body:\n${body}` : undefined),
      raw: err,
    };
  }
  return { headline: String(err) };
}

export function buildTraceDebugSummary(
  detail: TraceDetail,
  selectedSpan?: SpanRecord | null,
): string {
  const { trace, spans, events } = detail;
  const gitRef = formatGitRef(trace.gitBranch, trace.gitCommit, trace.gitDirty);
  const lines: string[] = [
    `### ldbg Trace Summary: ${trace.name}`,
    `- **Status:** ${statusLabel(trace.status)} (${formatDuration(trace.durationMs)}, ${spans.length} spans, ${trace.errorCount} errors)`,
    `- **Project:** \`${trace.project}\` | **Trace ID:** \`${trace.traceId}\` | **Run ID:** \`${trace.runId}\``,
  ];

  if (gitRef) {
    lines.push(`- **Git:** \`${gitRef}\``);
  }
  if (trace.burstCount && trace.burstCount > 1) {
    lines.push(`- **Burst:** x${trace.burstCount}${trace.loopDetected ? ' (loop detected)' : ''}`);
  }

  const failingSpans = spans.filter((s) => s.status === 'error');
  const focusSpan = selectedSpan ?? failingSpans[0] ?? spans[0] ?? null;

  lines.push('', '#### Span Tree');
  interface SpanTreeNode {
    span: SpanRecord;
    children: SpanTreeNode[];
  }
  const nodeMap = new Map<string, SpanTreeNode>();
  for (const s of spans) {
    nodeMap.set(s.spanId, { span: s, children: [] });
  }
  const roots: SpanTreeNode[] = [];
  for (const s of spans) {
    const node = nodeMap.get(s.spanId)!;
    const parentId = s.parentSpanId;
    if (parentId && parentId !== s.spanId && nodeMap.has(parentId)) {
      nodeMap.get(parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }
  roots.sort((a, b) => a.span.startedAt - b.span.startedAt);
  for (const node of nodeMap.values()) {
    if (node.children.length > 1) {
      node.children.sort((a, b) => a.span.startedAt - b.span.startedAt);
    }
  }

  const visited = new Set<string>();
  const walk = (node: SpanTreeNode, depth: number): void => {
    const s = node.span;
    if (visited.has(s.spanId)) return;
    visited.add(s.spanId);
    const loc = formatSourceLocation(s.sourceFile, s.sourceLine);
    const indent = '  '.repeat(depth);
    lines.push(
      `${indent}- [${s.kind}] \`${s.name}\` ${statusLabel(s.status)} (${formatDuration(s.durationMs)})${loc ? ` — \`${loc}\`` : ''}`,
    );
    for (const child of node.children) {
      walk(child, depth + 1);
    }
  };
  for (const root of roots) {
    walk(root, 0);
  }
  if (visited.size < spans.length) {
    const remaining = [...nodeMap.values()]
      .filter((n) => !visited.has(n.span.spanId))
      .sort((a, b) => a.span.startedAt - b.span.startedAt);
    for (const node of remaining) {
      walk(node, 0);
    }
  }

  if (focusSpan) {
    const focusLoc = formatSourceLocation(focusSpan.sourceFile, focusSpan.sourceLine);
    lines.push(
      '',
      `#### Inspected Span: [${focusSpan.kind}] ${focusSpan.name}`,
      `- **Span ID:** \`${focusSpan.spanId}\` | **Status:** ${focusSpan.status} | **Duration:** ${formatDuration(focusSpan.durationMs)}`,
    );
    if (focusLoc) {
      lines.push(`- **Source:** \`${focusLoc}\``);
    }
    if (focusSpan.error !== undefined && focusSpan.error !== null) {
      const errInfo = formatErrorText(focusSpan.error);
      lines.push('', '**Error:**', '```', errInfo.stack ?? errInfo.headline, '```');
    }
    if (focusSpan.input !== undefined) {
      lines.push(
        '',
        '**Input:**',
        '```json',
        truncateSnippet(JSON.stringify(focusSpan.input, null, 2)),
        '```',
      );
    }
    if (focusSpan.output !== undefined) {
      lines.push(
        '',
        '**Output:**',
        '```json',
        truncateSnippet(JSON.stringify(focusSpan.output, null, 2)),
        '```',
      );
    }
    if (focusSpan.meta && Object.keys(focusSpan.meta).length > 0) {
      lines.push(
        '',
        '**Meta:**',
        '```json',
        truncateSnippet(JSON.stringify(focusSpan.meta, null, 2)),
        '```',
      );
    }
  }

  const relevantEvents = focusSpan
    ? events.filter((e) => e.spanId === focusSpan.spanId || e.level === 'error')
    : events;
  if (relevantEvents.length > 0) {
    lines.push('', '#### Events');
    for (const ev of relevantEvents.slice(0, 15)) {
      const evLoc = formatSourceLocation(ev.sourceFile, ev.sourceLine);
      lines.push(
        `- [${ev.level.toUpperCase()}] (${ev.source}) ${stripAnsi(ev.message)}${evLoc ? ` (\`${evLoc}\`)` : ''}`,
      );
    }
  }

  return lines.join('\n');
}

export function buildEventDebugSummary(
  event: EventRecord,
  run?: RunRecord | null,
): string {
  const loc = formatSourceLocation(event.sourceFile, event.sourceLine);
  const gitRef = run
    ? formatGitRef(run.gitBranch, run.gitCommit, run.gitDirty)
    : null;
  const lines: string[] = [
    `### ldbg Error Event (${event.source})`,
    `- **Project:** \`${event.project}\` | **Run ID:** \`${event.runId}\` | **Level:** ${event.level.toUpperCase()}`,
  ];
  if (gitRef) {
    lines.push(`- **Git:** \`${gitRef}\``);
  }
  if (loc) {
    lines.push(`- **Source:** \`${loc}\``);
  }
  if (event.burstCount && event.burstCount > 1) {
    lines.push(`- **Burst:** x${event.burstCount}`);
  }
  lines.push('', '**Message / Stack:**', '```', stripAnsi(event.message), '```');
  if (event.data !== undefined) {
    lines.push(
      '',
      '**Data:**',
      '```json',
      truncateSnippet(JSON.stringify(event.data, null, 2)),
      '```',
    );
  }
  return lines.join('\n');
}

function truncateSnippet(text: string, maxChars = 4000): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below.
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
