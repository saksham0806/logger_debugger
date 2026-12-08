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

export type TraceIngestInput = Omit<TraceRecord, 'spanCount' | 'errorCount'> & {
  spanCount?: number;
  errorCount?: number;
};

export interface IngestPayload {
  run?: RunRecord;
  traces?: TraceIngestInput[];
  spans?: SpanRecord[];
  events?: EventRecord[];
}

export interface FinishRunPayload {
  endedAt?: number;
  exitCode?: number | null;
}

export interface TraceDetail {
  trace: TraceRecord;
  spans: SpanRecord[];
  events: EventRecord[];
}

export interface QueryFilters {
  project?: string;
  runId?: string;
  status?: SpanStatus;
  level?: EventLevel;
  minLevel?: EventLevel;
  order?: 'asc' | 'desc';
  source?: EventSource;
  gitCommit?: string;
  q?: string;
  sinceMs?: number;
  limit?: number;
  offset?: number;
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

export interface ProjectSummary {
  project: string;
  lastActivityAt: number;
  traceCount: number;
  errorCount: number;
  runCount: number;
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

export interface SpanQueryFilters {
  project?: string; runId?: string; traceId?: string; kind?: SpanKind; status?: SpanStatus;
  name?: string; minDurationMs?: number; q?: string; sinceMs?: number;
  sort?: 'newest' | 'slowest'; limit?: number; offset?: number;
}

export interface RecentErrorItem {
  kind: 'trace' | 'event'; project: string; runId: string; traceId: string | null;
  spanId?: string | null; eventId?: number | null; timestamp: number; title: string;
  message: string; sourceFile?: string | null; sourceLine?: number | null;
  gitBranch?: string | null; gitCommit?: string | null; gitDirty?: boolean;
  burstCount: number; loopDetected?: boolean; error?: unknown;
}
export interface ErrorGroupItem {
  signature: string; kind: 'trace' | 'event'; exampleMessage: string; count: number;
  rowCount: number; firstSeenAt: number; lastSeenAt: number; sourceFile?: string | null;
  sourceLine?: number | null; gitCommits: string[]; sampleTraceId?: string | null;
  sampleSpanId?: string | null; sampleRunId: string;
}
export type SpanSearchItem = SpanRecord & { traceName?: string | null; traceStatus?: SpanStatus | null; gitCommit?: string | null };
export interface SpanDetailResult { trace: TraceRecord; span: SpanRecord; childSpans: SpanRecord[]; events: EventRecord[] }
export interface LoopBurstsResult { traces: TraceRecord[]; events: EventRecord[] }
export interface SourceSearchResult { spans: SpanSearchItem[]; events: EventRecord[] }
export interface RunSummaryResult {
  run: RunRecord;
  traceCounts: { total: number; ok: number; error: number; running: number; loopDetected: number };
  eventCountsByLevel: { debug: number; info: number; warn: number; error: number };
  slowestSpans: SpanSearchItem[]; topErrors: RecentErrorItem[]; loopBursts: LoopBurstsResult;
}
export interface RunSpanPerfDiff {
  kind: SpanKind; name: string; baseCount: number; targetCount: number;
  baseErrorCount: number; targetErrorCount: number; baseAvgDurationMs: number | null;
  targetAvgDurationMs: number | null; baseMaxDurationMs: number | null;
  targetMaxDurationMs: number | null; avgDurationDeltaMs: number | null;
}
export interface RunComparisonResult {
  baseRun: RunRecord; targetRun: RunRecord;
  gitChanged: { branchChanged: boolean; commitChanged: boolean; baseBranch: string | null; targetBranch: string | null; baseCommit: string | null; targetCommit: string | null; baseDirty: boolean; targetDirty: boolean };
  summaryDiff: { baseTraces: number; targetTraces: number; baseErrors: number; targetErrors: number; baseErrorRate: number; targetErrorRate: number; errorRateDelta: number; baseLoops: number; targetLoops: number };
  spanPerfDiff: RunSpanPerfDiff[]; newErrors: string[]; resolvedErrors: string[];
}
export interface TraceSpanDiff {
  key: string; kind: SpanKind; name: string; occurrence: number; spanIdA: string | null; spanIdB: string | null;
  statusA: SpanStatus | null; statusB: SpanStatus | null; durationMsA: number | null;
  durationMsB: number | null; durationDeltaMs: number | null;
  metaDiff: Record<string, { a: unknown; b: unknown }>; errorA: unknown; errorB: unknown;
}
export interface TraceComparisonResult { traceA: TraceRecord; traceB: TraceRecord; durationDeltaMs: number | null; spanDiffs: TraceSpanDiff[] }
export interface CollectorStatusInfo {
  dbPath: string; dbSizeBytes: number; counts: { runs: number; traces: number; spans: number; events: number };
  runningTraceCount: number; stuckRunningTraceCount: number; oldestRecordAt: number | null; newestRecordAt: number | null;
}
