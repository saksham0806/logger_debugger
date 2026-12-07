export type RunRuntime = 'cli' | 'python' | 'node' | 'browser';

export type SpanKind = 'browser' | 'http' | 'rag' | 'llm' | 'ml' | 'fn' | 'cli';

export type SpanStatus = 'running' | 'ok' | 'error';

export type EventLevel = 'debug' | 'info' | 'warn' | 'error';

export type EventSource =
  | 'sdk'
  | 'stdout'
  | 'stderr'
  | 'browser_console'
  | 'unhandled_error';

export interface RunRecord {
  id: string;
  project: string;
  rootDir?: string | null;
  gitBranch?: string | null;
  gitCommit?: string | null;
  gitDirty?: boolean;
  runtime: RunRuntime;
  startedAt: number;
  endedAt?: number | null;
  exitCode?: number | null;
}

export interface TraceRecord {
  traceId: string;
  runId: string;
  project: string;
  name: string;
  status: SpanStatus;
  startedAt: number;
  durationMs?: number | null;
  spanCount: number;
  errorCount: number;
  burstCount?: number;
  loopDetected?: boolean;
  gitBranch?: string | null;
  gitCommit?: string | null;
  gitDirty?: boolean;
}

export interface SpanRecord {
  spanId: string;
  traceId: string;
  parentSpanId?: string | null;
  runId: string;
  project: string;
  kind: SpanKind;
  name: string;
  status: SpanStatus;
  startedAt: number;
  durationMs?: number | null;
  sourceFile?: string | null;
  sourceLine?: number | null;
  input?: unknown;
  output?: unknown;
  meta?: Record<string, unknown> | null;
  error?: unknown;
}

export interface EventRecord {
  id?: number;
  runId: string;
  traceId?: string | null;
  spanId?: string | null;
  project: string;
  level: EventLevel;
  source: EventSource;
  message: string;
  sourceFile?: string | null;
  sourceLine?: number | null;
  data?: unknown;
  burstCount?: number;
  createdAt: number;
}

export interface TraceDetail {
  trace: TraceRecord;
  spans: SpanRecord[];
  events: EventRecord[];
}

export interface ProjectSummary {
  project: string;
  lastActivityAt: number;
  traceCount: number;
  errorCount: number;
  runCount: number;
}

export interface StreamDelta {
  kind: 'run' | 'trace' | 'span' | 'event';
  project: string;
  runId?: string;
  traceId?: string;
  level?: EventLevel;
  status?: SpanStatus;
  record: RunRecord | TraceRecord | SpanRecord | EventRecord;
}

export interface HealthInfo {
  ok: boolean;
  dbPath: string;
  uptimeMs: number;
  counts: {
    runs: number;
    traces: number;
    spans: number;
    events: number;
  };
}

export type ViewTab = 'traces' | 'console';

export type FeedItem =
  | { kind: 'trace'; timestamp: number; trace: TraceRecord }
  | { kind: 'error_event'; timestamp: number; event: EventRecord };
