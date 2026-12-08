import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { sanitizeIngestBatch } from './sanitize.js';
import type {
  CollectorStatusInfo, ErrorGroupItem, LoopBurstsResult, RecentErrorItem,
  RunComparisonResult, RunSummaryResult, SourceSearchResult, SpanDetailResult,
  SpanQueryFilters, SpanSearchItem, TraceComparisonResult, TraceSpanDiff,
  EventLevel,
  EventRecord,
  EventSource,
  FinishRunPayload,
  HealthInfo,
  IngestPayload,
  ProjectSummary,
  QueryFilters,
  RunRecord,
  RunRuntime,
  SpanKind,
  SpanRecord,
  SpanStatus,
  StreamDelta,
  TraceDetail,
  TraceIngestInput,
  TraceRecord,
} from './types.js';

export interface LdbgDatabase {
  ingest(batch: IngestPayload): { traceIds: string[]; deltas: StreamDelta[] };
  finishRun(
    runId: string,
    payload: FinishRunPayload,
  ): { synthesizedTraceId: string | null };
  listProjects(): ProjectSummary[];
  listRuns(project?: string, limit?: number): RunRecord[];
  queryTraces(filters: QueryFilters): TraceRecord[];
  getTraceDetail(traceId: string): TraceDetail | null;
  queryEvents(filters: QueryFilters): EventRecord[];
  getRecentErrors(filters: QueryFilters): RecentErrorItem[];
  getErrorGroups(filters: QueryFilters): ErrorGroupItem[];
  searchSpans(filters: SpanQueryFilters): SpanSearchItem[];
  getSpanDetail(spanId: string): SpanDetailResult | null;
  getRunSummary(runId: string): RunSummaryResult | null;
  getLoopBursts(filters: QueryFilters): LoopBurstsResult;
  searchBySource(filters: { file: string; line?: number; lineWindow?: number; project?: string; runId?: string; limit?: number }): SourceSearchResult;
  compareRuns(baseRunId: string, targetRunId: string): RunComparisonResult | null;
  compareTraces(traceAId: string, traceBId: string): TraceComparisonResult | null;
  getCollectorStatus(): CollectorStatusInfo;
  clearData(target: { project?: string; runId?: string; all?: boolean }): void;
  pruneRetention(
    maxAgeDays?: number,
    maxDbBytes?: number,
  ): { deletedTraces: number; deletedEvents: number };
  getHealth(): HealthInfo;
  close(): void;
}

interface TraceBurstEntry {
  primaryId: string;
  windowStartTs: number;
  lastTs: number;
  count: number;
  extraIds: string[];
}

interface EventBurstEntry {
  primaryId: number;
  windowStartTs: number;
  lastTs: number;
  count: number;
  extraIds: number[];
}

interface GitMeta {
  gitBranch: string | null;
  gitCommit: string | null;
  gitDirty: number | null;
}

interface DbRow {
  [key: string]: unknown;
}

const BURST_WINDOW_MS = 2000;
const BURST_THRESHOLD = 10;
const MAX_BURST_CACHE = 4096;
const DEFAULT_RETENTION_DAYS = 7;
const DEFAULT_MAX_DB_BYTES = 500 * 1024 * 1024;
const MS_PER_DAY = 86_400_000;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  root_dir TEXT,
  git_branch TEXT,
  git_commit TEXT,
  git_dirty INTEGER,
  runtime TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  exit_code INTEGER
);
CREATE INDEX IF NOT EXISTS idx_runs_project_started ON runs(project, started_at DESC);

CREATE TABLE IF NOT EXISTS traces (
  trace_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  project TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  duration_ms INTEGER,
  span_count INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  burst_count INTEGER NOT NULL DEFAULT 1,
  loop_detected INTEGER NOT NULL DEFAULT 0,
  git_branch TEXT,
  git_commit TEXT,
  git_dirty INTEGER,
  explicit_name INTEGER NOT NULL DEFAULT 0,
  explicit_status TEXT
);
CREATE INDEX IF NOT EXISTS idx_traces_project_started ON traces(project, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_traces_run_id ON traces(run_id);
CREATE INDEX IF NOT EXISTS idx_traces_started_at ON traces(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_traces_status ON traces(status);

CREATE TABLE IF NOT EXISTS spans (
  span_id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  parent_span_id TEXT,
  run_id TEXT NOT NULL,
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  duration_ms INTEGER,
  source_file TEXT,
  source_line INTEGER,
  input_json TEXT,
  output_json TEXT,
  meta_json TEXT,
  error_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_spans_trace_id ON spans(trace_id, started_at ASC);
CREATE INDEX IF NOT EXISTS idx_spans_run_id ON spans(run_id);
CREATE INDEX IF NOT EXISTS idx_spans_project_started ON spans(project, started_at DESC);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  trace_id TEXT,
  span_id TEXT,
  project TEXT NOT NULL,
  level TEXT NOT NULL,
  source TEXT NOT NULL,
  message TEXT NOT NULL,
  source_file TEXT,
  source_line INTEGER,
  data_json TEXT,
  burst_count INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_run_id ON events(run_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_events_trace_id ON events(trace_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_events_span_id ON events(span_id);
CREATE INDEX IF NOT EXISTS idx_events_project_created ON events(project, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS traces_fts USING fts5(name);
CREATE VIRTUAL TABLE IF NOT EXISTS spans_fts USING fts5(name, source_loc, input_json, output_json, error_json);
CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(message, data_json, source_loc);

CREATE TRIGGER IF NOT EXISTS traces_ai AFTER INSERT ON traces BEGIN
  INSERT INTO traces_fts(rowid, name) VALUES (new.rowid, new.name);
END;
CREATE TRIGGER IF NOT EXISTS traces_ad AFTER DELETE ON traces BEGIN
  DELETE FROM traces_fts WHERE rowid = old.rowid;
END;
CREATE TRIGGER IF NOT EXISTS traces_au AFTER UPDATE OF name ON traces BEGIN
  DELETE FROM traces_fts WHERE rowid = old.rowid;
  INSERT INTO traces_fts(rowid, name) VALUES (new.rowid, new.name);
END;

CREATE TRIGGER IF NOT EXISTS spans_ai AFTER INSERT ON spans BEGIN
  INSERT INTO spans_fts(rowid, name, source_loc, input_json, output_json, error_json)
  VALUES (
    new.rowid,
    new.name,
    COALESCE(new.source_file, '') || CASE WHEN new.source_line IS NOT NULL THEN ':' || new.source_line ELSE '' END,
    COALESCE(new.input_json, ''),
    COALESCE(new.output_json, ''),
    COALESCE(new.error_json, '')
  );
END;
CREATE TRIGGER IF NOT EXISTS spans_ad AFTER DELETE ON spans BEGIN
  DELETE FROM spans_fts WHERE rowid = old.rowid;
END;
CREATE TRIGGER IF NOT EXISTS spans_au AFTER UPDATE OF name, source_file, source_line, input_json, output_json, error_json ON spans BEGIN
  DELETE FROM spans_fts WHERE rowid = old.rowid;
  INSERT INTO spans_fts(rowid, name, source_loc, input_json, output_json, error_json)
  VALUES (
    new.rowid,
    new.name,
    COALESCE(new.source_file, '') || CASE WHEN new.source_line IS NOT NULL THEN ':' || new.source_line ELSE '' END,
    COALESCE(new.input_json, ''),
    COALESCE(new.output_json, ''),
    COALESCE(new.error_json, '')
  );
END;

CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(rowid, message, data_json, source_loc)
  VALUES (
    new.id,
    new.message,
    COALESCE(new.data_json, ''),
    COALESCE(new.source_file, '') || CASE WHEN new.source_line IS NOT NULL THEN ':' || new.source_line ELSE '' END
  );
END;
CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
  DELETE FROM events_fts WHERE rowid = old.id;
END;
CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE OF message, data_json, source_file, source_line ON events BEGIN
  DELETE FROM events_fts WHERE rowid = old.id;
  INSERT INTO events_fts(rowid, message, data_json, source_loc)
  VALUES (
    new.id,
    new.message,
    COALESCE(new.data_json, ''),
    COALESCE(new.source_file, '') || CASE WHEN new.source_line IS NOT NULL THEN ':' || new.source_line ELSE '' END
  );
END;
`;

function resolveDbPath(dbPath?: string): string {
  if (dbPath && dbPath.trim().length > 0) {
    return dbPath;
  }
  if (process.env.LDBG_DB_PATH && process.env.LDBG_DB_PATH.trim().length > 0) {
    return process.env.LDBG_DB_PATH;
  }
  const home =
    process.env.LDBG_HOME && process.env.LDBG_HOME.trim().length > 0
      ? process.env.LDBG_HOME
      : path.join(os.homedir(), '.local', 'share', 'ldbg');
  return path.join(home, 'ldbg.db');
}

function isFileDb(dbPath: string): boolean {
  return dbPath !== ':memory:' && !dbPath.startsWith('file:');
}

function toSqlBool(val: boolean | undefined | null): number | null {
  if (val === undefined || val === null) return null;
  return val ? 1 : 0;
}

function toJsonText(val: unknown): string | null {
  if (val === undefined) return null;
  return JSON.stringify(val);
}

function parseJsonText<T>(raw: unknown): T | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function toFtsQuery(raw?: string): string | null {
  if (!raw) return null;
  const rawTerms = raw.trim().split(/\s+/).filter(Boolean);
  if (rawTerms.length === 0) return null;
  // Drop standalone punctuation-only tokens when indexable terms exist so e.g. `unmatched "` matches `unmatched`.
  const wordTerms = rawTerms.filter((t) => /[\p{L}\p{N}]/u.test(t));
  const terms = wordTerms.length > 0 ? wordTerms : rawTerms;
  return terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(' AND ');
}

function mergeStatus(
  existing: SpanStatus | null | undefined,
  incoming: SpanStatus,
): SpanStatus {
  if (existing === 'error' || incoming === 'error') return 'error';
  if (existing === 'ok' || incoming === 'ok') return 'ok';
  return 'running';
}

function extractErrorMsg(err: unknown): string {
  if (err === undefined || err === null) return '';
  if (typeof err === 'string') return err;
  if (
    typeof err === 'object' &&
    'message' in err &&
    typeof (err as { message?: unknown }).message === 'string'
  ) {
    return (err as { message: string }).message;
  }
  return JSON.stringify(err) ?? '';
}

function rowToRun(row: DbRow): RunRecord {
  return {
    id: String(row.id),
    project: String(row.project),
    rootDir: row.root_dir == null ? null : String(row.root_dir),
    gitBranch: row.git_branch == null ? null : String(row.git_branch),
    gitCommit: row.git_commit == null ? null : String(row.git_commit),
    gitDirty: row.git_dirty == null ? undefined : Boolean(row.git_dirty),
    runtime: String(row.runtime) as RunRuntime,
    startedAt: Number(row.started_at),
    endedAt: row.ended_at == null ? null : Number(row.ended_at),
    exitCode: row.exit_code == null ? null : Number(row.exit_code),
  };
}

function rowToTrace(row: DbRow): TraceRecord {
  return {
    traceId: String(row.trace_id),
    runId: String(row.run_id),
    project: String(row.project),
    name: String(row.name),
    status: String(row.status) as SpanStatus,
    startedAt: Number(row.started_at),
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    spanCount: Number(row.span_count ?? 0),
    errorCount: Number(row.error_count ?? 0),
    burstCount: row.burst_count == null ? 1 : Number(row.burst_count),
    loopDetected: Boolean(row.loop_detected),
    gitBranch: row.git_branch == null ? null : String(row.git_branch),
    gitCommit: row.git_commit == null ? null : String(row.git_commit),
    gitDirty: row.git_dirty == null ? undefined : Boolean(row.git_dirty),
  };
}

function rowToSpan(row: DbRow): SpanRecord {
  return {
    spanId: String(row.span_id),
    traceId: String(row.trace_id),
    parentSpanId: row.parent_span_id == null ? null : String(row.parent_span_id),
    runId: String(row.run_id),
    project: String(row.project),
    kind: String(row.kind) as SpanKind,
    name: String(row.name),
    status: String(row.status) as SpanStatus,
    startedAt: Number(row.started_at),
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    sourceFile: row.source_file == null ? null : String(row.source_file),
    sourceLine: row.source_line == null ? null : Number(row.source_line),
    input: parseJsonText(row.input_json),
    output: parseJsonText(row.output_json),
    meta: parseJsonText<Record<string, unknown> | null>(row.meta_json),
    error: parseJsonText(row.error_json),
  };
}

function rowToEvent(row: DbRow): EventRecord {
  return {
    id: Number(row.id),
    runId: String(row.run_id),
    traceId: row.trace_id == null ? null : String(row.trace_id),
    spanId: row.span_id == null ? null : String(row.span_id),
    project: String(row.project),
    level: String(row.level) as EventLevel,
    source: String(row.source) as EventSource,
    message: String(row.message),
    sourceFile: row.source_file == null ? null : String(row.source_file),
    sourceLine: row.source_line == null ? null : Number(row.source_line),
    data: parseJsonText(row.data_json),
    burstCount: row.burst_count == null ? 1 : Number(row.burst_count),
    createdAt: Number(row.created_at),
  };
}

function trimBurstMap<K, V extends { lastTs: number }>(
  map: Map<K, V>,
  nowTs: number,
  ttlMs = BURST_WINDOW_MS * 2,
): void {
  if (map.size < MAX_BURST_CACHE) return;
  for (const [key, val] of map) {
    if (nowTs - val.lastTs > ttlMs) {
      map.delete(key);
    }
  }
  while (map.size >= MAX_BURST_CACHE) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function escapeSqlLike(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

/**
 * Opens or initializes the local SQLite database for ldbg traces, spans, runs, and events.
 */
export function openDatabase(dbPath?: string): LdbgDatabase {
  const resolvedPath = resolveDbPath(dbPath);
  if (isFileDb(resolvedPath)) {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  }

  const db = new DatabaseSync(resolvedPath, { timeout: 5000 });
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA_SQL);

  const openedAt = Date.now();
  let closed = false;
  const traceBursts = new Map<string, TraceBurstEntry>();
  const eventBursts = new Map<string, EventBurstEntry>();
  const collapsedTraceRedirects = new Map<
    string,
    { primaryId: string; lastTs: number }
  >();

  const stmtSelectRun = db.prepare('SELECT * FROM runs WHERE id = ?');
  const stmtUpsertRun = db.prepare(`
    INSERT INTO runs (
      id, project, root_dir, git_branch, git_commit, git_dirty,
      runtime, started_at, ended_at, exit_code
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      project = excluded.project,
      root_dir = COALESCE(excluded.root_dir, runs.root_dir),
      git_branch = COALESCE(excluded.git_branch, runs.git_branch),
      git_commit = COALESCE(excluded.git_commit, runs.git_commit),
      git_dirty = COALESCE(excluded.git_dirty, runs.git_dirty),
      ended_at = COALESCE(excluded.ended_at, runs.ended_at),
      exit_code = COALESCE(excluded.exit_code, runs.exit_code)
  `);
  const stmtFinishRun = db.prepare(
    'UPDATE runs SET ended_at = ?, exit_code = ? WHERE id = ?',
  );

  const stmtSelectTrace = db.prepare('SELECT * FROM traces WHERE trace_id = ?');
  const stmtInsertTrace = db.prepare(`
    INSERT INTO traces (
      trace_id, run_id, project, name, status, started_at, duration_ms,
      span_count, error_count, burst_count, loop_detected,
      git_branch, git_commit, git_dirty, explicit_name, explicit_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtUpdateTraceRollup = db.prepare(`
    UPDATE traces SET
      name = ?,
      status = ?,
      started_at = ?,
      duration_ms = ?,
      span_count = ?,
      error_count = ?,
      git_branch = ?,
      git_commit = ?,
      git_dirty = ?,
      explicit_name = ?,
      explicit_status = ?
    WHERE trace_id = ?
  `);
  const stmtUpdateTraceBurst = db.prepare(
    'UPDATE traces SET burst_count = ?, loop_detected = 1 WHERE trace_id = ?',
  );

  const stmtUpsertSpan = db.prepare(`
    INSERT INTO spans (
      span_id, trace_id, parent_span_id, run_id, project, kind, name, status,
      started_at, duration_ms, source_file, source_line,
      input_json, output_json, meta_json, error_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(span_id) DO UPDATE SET
      parent_span_id = COALESCE(excluded.parent_span_id, spans.parent_span_id),
      kind = excluded.kind,
      name = excluded.name,
      status = CASE
        WHEN spans.status = 'error' OR excluded.status = 'error' THEN 'error'
        WHEN spans.status = 'ok' OR excluded.status = 'ok' THEN 'ok'
        ELSE 'running'
      END,
      started_at = MIN(spans.started_at, excluded.started_at),
      duration_ms = COALESCE(excluded.duration_ms, spans.duration_ms),
      source_file = COALESCE(excluded.source_file, spans.source_file),
      source_line = COALESCE(excluded.source_line, spans.source_line),
      input_json = COALESCE(excluded.input_json, spans.input_json),
      output_json = COALESCE(excluded.output_json, spans.output_json),
      meta_json = COALESCE(excluded.meta_json, spans.meta_json),
      error_json = COALESCE(excluded.error_json, spans.error_json)
  `);
  const stmtSelectSpan = db.prepare('SELECT * FROM spans WHERE span_id = ?');
  const stmtSelectTraceSpans = db.prepare(
    'SELECT * FROM spans WHERE trace_id = ? ORDER BY started_at ASC, rowid ASC',
  );

  const stmtInsertEvent = db.prepare(`
    INSERT INTO events (
      run_id, trace_id, span_id, project, level, source, message,
      source_file, source_line, data_json, burst_count, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtSelectEvent = db.prepare('SELECT * FROM events WHERE id = ?');
  const stmtUpdateEventBurst = db.prepare(
    'UPDATE events SET burst_count = ? WHERE id = ?',
  );
  const stmtSelectTraceEvents = db.prepare(
    'SELECT * FROM events WHERE trace_id = ? ORDER BY created_at ASC, id ASC',
  );
  const stmtSelectRunEvents = db.prepare(
    'SELECT * FROM events WHERE run_id = ? ORDER BY created_at ASC, id ASC',
  );
  const stmtCountRunTraces = db.prepare(`
    SELECT COUNT(*) AS cnt FROM traces
    WHERE run_id = ?
      OR EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = traces.trace_id AND s.run_id = ?)
  `);
  const stmtAttachRunEvents = db.prepare(
    'UPDATE events SET trace_id = ?, span_id = COALESCE(span_id, ?) WHERE run_id = ? AND trace_id IS NULL',
  );

  function runInTransaction<T>(fn: () => T): T {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure when transaction is already inactive.
      }
      throw err;
    }
  }

  function getRunGitMeta(runId: string): GitMeta | null {
    const row = stmtSelectRun.get(runId) as DbRow | undefined;
    if (!row) return null;
    if (row.git_branch == null && row.git_commit == null) {
      return null;
    }
    return {
      gitBranch: row.git_branch == null ? null : String(row.git_branch),
      gitCommit: row.git_commit == null ? null : String(row.git_commit),
      gitDirty: row.git_dirty == null ? null : Number(row.git_dirty),
    };
  }

  function mergeGitMeta(
    existingBranch: string | null,
    existingCommit: string | null,
    existingDirty: number | null,
    incoming: GitMeta | null,
  ): GitMeta {
    if (!incoming) {
      return {
        gitBranch: existingBranch,
        gitCommit: existingCommit,
        gitDirty: existingDirty,
      };
    }
    if (!existingBranch && !existingCommit) {
      return incoming;
    }
    return {
      gitBranch: existingBranch ?? incoming.gitBranch,
      gitCommit: existingCommit ?? incoming.gitCommit,
      gitDirty: existingDirty ?? incoming.gitDirty,
    };
  }

  function deleteTracesAndChildren(traceIds: string[]): {
    deletedTraces: number;
    deletedEvents: number;
  } {
    if (traceIds.length === 0) return { deletedTraces: 0, deletedEvents: 0 };
    let deletedTraces = 0;
    let deletedEvents = 0;
    for (let i = 0; i < traceIds.length; i += 500) {
      const chunk = traceIds.slice(i, i + 500);
      const ph = placeholders(chunk.length);
      const evRes = db
        .prepare(`DELETE FROM events WHERE trace_id IN (${ph})`)
        .run(...chunk);
      deletedEvents += Number(evRes.changes);
      db.prepare(`DELETE FROM spans WHERE trace_id IN (${ph})`).run(...chunk);
      const trRes = db
        .prepare(`DELETE FROM traces WHERE trace_id IN (${ph})`)
        .run(...chunk);
      deletedTraces += Number(trRes.changes);
    }
    return { deletedTraces, deletedEvents };
  }

  function recordCollapsedRedirect(
    dupId: string,
    primaryId: string,
    ts: number,
  ): void {
    if (!collapsedTraceRedirects.has(dupId)) {
      trimBurstMap(collapsedTraceRedirects, ts, BURST_WINDOW_MS * 5);
    }
    collapsedTraceRedirects.set(dupId, { primaryId, lastTs: ts });
  }

  function resolveRedirectedTraceId(traceId: string, ts: number): string | null {
    const redir = collapsedTraceRedirects.get(traceId);
    if (!redir) return null;
    if (ts - redir.lastTs > BURST_WINDOW_MS * 5) {
      collapsedTraceRedirects.delete(traceId);
      return null;
    }
    return redir.primaryId;
  }

  function findTraceGitMeta(
    traceRunId: string,
    spans: DbRow[],
    explicitGit?: GitMeta | null,
  ): GitMeta | null {
    if (explicitGit) return explicitGit;
    const primary = getRunGitMeta(traceRunId);
    if (primary) return primary;
    for (const sp of spans) {
      const candidate = getRunGitMeta(String(sp.run_id));
      if (candidate) return candidate;
    }
    return null;
  }

  function rollupTraceRow(
    traceId: string,
    explicitInput?: TraceIngestInput,
    incomingGit?: GitMeta | null,
    recompute = false,
  ): TraceRecord {
    const existing = stmtSelectTrace.get(traceId) as DbRow | undefined;
    const spans = stmtSelectTraceSpans.all(traceId) as DbRow[];

    const existingStatus = existing
      ? (String(existing.status) as SpanStatus)
      : null;
    const existingExplicitStatus =
      existing && existing.explicit_status != null
        ? (String(existing.explicit_status) as SpanStatus)
        : null;

    let explicitStatus: SpanStatus | null = existingExplicitStatus;
    if (explicitInput) {
      explicitStatus = mergeStatus(existingExplicitStatus, explicitInput.status);
    }

    let explicitName = existing ? Number(existing.explicit_name) : 0;
    let traceName = existing ? String(existing.name) : '';
    if (explicitInput) {
      explicitName = 1;
      traceName = explicitInput.name;
    } else if (!explicitName && spans.length > 0) {
      const rootSpan = spans.find((s) => s.parent_span_id == null) ?? spans[0];
      traceName = String(rootSpan.name);
    }

    const spanCount =
      spans.length > 0
        ? spans.length
        : recompute
          ? 0
          : Math.max(
              Number(existing?.span_count ?? 0),
              explicitInput?.spanCount ?? 0,
            );

    const spanErrorCount = spans.filter((s) => s.status === 'error').length;
    const anySpanError = spanErrorCount > 0;
    const anySpanRunning = spans.some((s) => s.status === 'running');
    const rootSpanOk = spans.some(
      (s) => s.parent_span_id == null && s.status === 'ok',
    );

    let nextStatus: SpanStatus;
    if (
      (!recompute && existingStatus === 'error') ||
      explicitStatus === 'error' ||
      anySpanError
    ) {
      nextStatus = 'error';
    } else if (explicitStatus === 'ok') {
      nextStatus = 'ok';
    } else if (spans.length > 0) {
      if (anySpanRunning) {
        nextStatus = 'running';
      } else if (explicitStatus === 'running') {
        nextStatus = rootSpanOk ? 'ok' : 'running';
      } else {
        nextStatus = 'ok';
      }
    } else if (recompute) {
      nextStatus = explicitStatus ?? 'ok';
    } else {
      nextStatus = explicitStatus ?? existingStatus ?? 'running';
    }

    const errorCount =
      spans.length > 0
        ? spanErrorCount
        : recompute
          ? (nextStatus === 'error' ? 1 : 0)
          : Math.max(
              Number(existing?.error_count ?? 0),
              explicitInput?.errorCount ?? 0,
              nextStatus === 'error' ? 1 : 0,
            );

    let startedAt = existing
      ? Number(existing.started_at)
      : (explicitInput?.startedAt ?? Number(spans[0]?.started_at ?? Date.now()));
    if (explicitInput) {
      startedAt = Math.min(startedAt, explicitInput.startedAt);
    }
    for (const s of spans) {
      startedAt = Math.min(startedAt, Number(s.started_at));
    }

    let durationMs: number | null =
      !recompute && existing && existing.duration_ms != null
        ? Number(existing.duration_ms)
        : null;
    if (explicitInput?.durationMs !== undefined && explicitInput.durationMs !== null) {
      durationMs =
        durationMs === null
          ? explicitInput.durationMs
          : Math.max(durationMs, explicitInput.durationMs);
    }
    if (spans.length > 0) {
      let hasDuration = false;
      let maxEnd = startedAt;
      for (const s of spans) {
        if (s.duration_ms != null) {
          hasDuration = true;
          maxEnd = Math.max(maxEnd, Number(s.started_at) + Number(s.duration_ms));
        }
      }
      if (hasDuration) {
        const spanDur = Math.max(0, maxEnd - startedAt);
        durationMs = durationMs === null ? spanDur : Math.max(durationMs, spanDur);
      }
    } else if (recompute && existing && existing.duration_ms != null) {
      durationMs = Number(existing.duration_ms);
    }

    const traceRunId = existing
      ? String(existing.run_id)
      : (explicitInput?.runId ?? String(spans[0].run_id));
    const traceProject = existing
      ? String(existing.project)
      : (explicitInput?.project ?? String(spans[0].project));

    const explicitGit: GitMeta | null =
      explicitInput &&
      (explicitInput.gitBranch != null || explicitInput.gitCommit != null)
        ? {
            gitBranch: explicitInput.gitBranch ?? null,
            gitCommit: explicitInput.gitCommit ?? null,
            gitDirty: toSqlBool(explicitInput.gitDirty),
          }
        : null;
    const candidateGit = mergeGitMeta(
      incomingGit?.gitBranch ?? null,
      incomingGit?.gitCommit ?? null,
      incomingGit?.gitDirty ?? null,
      findTraceGitMeta(traceRunId, spans, explicitGit),
    );
    const mergedGit = mergeGitMeta(
      existing?.git_branch == null ? null : String(existing.git_branch),
      existing?.git_commit == null ? null : String(existing.git_commit),
      existing?.git_dirty == null ? null : Number(existing.git_dirty),
      candidateGit,
    );

    if (existing) {
      stmtUpdateTraceRollup.run(
        traceName,
        nextStatus,
        startedAt,
        durationMs,
        spanCount,
        errorCount,
        mergedGit.gitBranch,
        mergedGit.gitCommit,
        mergedGit.gitDirty,
        explicitName,
        explicitStatus,
        traceId,
      );
    } else {
      stmtInsertTrace.run(
        traceId,
        traceRunId,
        traceProject,
        traceName,
        nextStatus,
        startedAt,
        durationMs,
        spanCount,
        errorCount,
        explicitInput?.burstCount ?? 1,
        toSqlBool(explicitInput?.loopDetected) ?? 0,
        mergedGit.gitBranch,
        mergedGit.gitCommit,
        mergedGit.gitDirty,
        explicitName,
        explicitStatus,
      );
    }

    return rowToTrace(stmtSelectTrace.get(traceId) as DbRow);
  }

  function handleNewTraceBurst(
    traceId: string,
    project: string,
    runId: string,
    name: string,
    status: SpanStatus,
    errorMsg: string,
    ts: number,
  ): string | null {
    const sig = JSON.stringify([project, runId, name, status, errorMsg]);
    const entry = traceBursts.get(sig);
    const withinWindow =
      entry !== undefined &&
      ts >= entry.windowStartTs - BURST_WINDOW_MS &&
      ts - entry.windowStartTs <= BURST_WINDOW_MS &&
      stmtSelectTrace.get(entry.primaryId) !== undefined;

    if (!withinWindow) {
      trimBurstMap(traceBursts, ts);
      traceBursts.set(sig, {
        primaryId: traceId,
        windowStartTs: ts,
        lastTs: ts,
        count: 1,
        extraIds: [],
      });
      return null;
    }

    entry.count += 1;
    entry.lastTs = Math.max(entry.lastTs, ts);

    if (entry.count <= BURST_THRESHOLD) {
      entry.extraIds.push(traceId);
      return null;
    }

    if (entry.extraIds.length > 0) {
      deleteTracesAndChildren(entry.extraIds);
      for (const dupId of entry.extraIds) {
        recordCollapsedRedirect(dupId, entry.primaryId, ts);
      }
      entry.extraIds = [];
    }
    stmtUpdateTraceBurst.run(entry.count, entry.primaryId);
    recordCollapsedRedirect(traceId, entry.primaryId, ts);
    return entry.primaryId;
  }

  function pushTraceDelta(
    saved: TraceRecord,
    addAffectedTrace: (traceId: string) => void,
    deltas: StreamDelta[],
  ): void {
    addAffectedTrace(saved.traceId);
    deltas.push({
      kind: 'trace',
      project: saved.project,
      runId: saved.runId,
      traceId: saved.traceId,
      status: saved.status,
      record: saved,
    });
  }

  function ingestTraceItem(
    tid: string,
    explicitInput: TraceIngestInput | undefined,
    traceSpans: SpanRecord[],
    traceEvents: EventRecord[],
    collapsedInBatch: Set<string>,
    addAffectedTrace: (traceId: string) => void,
    deltas: StreamDelta[],
  ): void {
    const sampleTs =
      explicitInput?.startedAt ?? traceSpans[0]?.startedAt ?? Date.now();
    const redirected = resolveRedirectedTraceId(tid, sampleTs);
    if (redirected) {
      collapsedInBatch.add(tid);
      addAffectedTrace(redirected);
      return;
    }

    const existingTrace = stmtSelectTrace.get(tid) as DbRow | undefined;
    if (!existingTrace) {
      const rootOrFirstSpan =
        traceSpans.find((s) => s.parentSpanId == null) ?? traceSpans[0];
      const project = explicitInput?.project ?? rootOrFirstSpan.project;
      const runId = explicitInput?.runId ?? rootOrFirstSpan.runId;
      const name = explicitInput?.name ?? rootOrFirstSpan.name;
      const status: SpanStatus =
        explicitInput?.status === 'error' ||
        traceSpans.some((s) => s.status === 'error')
          ? 'error'
          : explicitInput?.status ??
            (traceSpans.some((s) => s.status === 'running') ? 'running' : 'ok');
      const errSpan = traceSpans.find((s) => s.error !== undefined);
      const errEvent = traceEvents.find((e) => e.level === 'error');
      const errorMsg = errSpan
        ? extractErrorMsg(errSpan.error)
        : errEvent
          ? errEvent.message
          : '';

      const collapsedInto = handleNewTraceBurst(
        tid,
        project,
        runId,
        name,
        status,
        errorMsg,
        sampleTs,
      );
      if (collapsedInto) {
        collapsedInBatch.add(tid);
        const primaryRow = stmtSelectTrace.get(collapsedInto) as
          | DbRow
          | undefined;
        if (primaryRow) {
          pushTraceDelta(rowToTrace(primaryRow), addAffectedTrace, deltas);
        }
        return;
      }
    }

    let incomingGit: GitMeta | null = null;
    for (const sp of traceSpans) {
      stmtUpsertSpan.run(
        sp.spanId,
        sp.traceId,
        sp.parentSpanId ?? null,
        sp.runId,
        sp.project,
        sp.kind,
        sp.name,
        sp.status,
        sp.startedAt,
        sp.durationMs ?? null,
        sp.sourceFile ?? null,
        sp.sourceLine ?? null,
        toJsonText(sp.input),
        toJsonText(sp.output),
        toJsonText(sp.meta),
        toJsonText(sp.error),
      );
      const spanGit = getRunGitMeta(sp.runId);
      if (spanGit) {
        incomingGit = mergeGitMeta(
          incomingGit?.gitBranch ?? null,
          incomingGit?.gitCommit ?? null,
          incomingGit?.gitDirty ?? null,
          spanGit,
        );
      }
      const savedSpan = rowToSpan(stmtSelectSpan.get(sp.spanId) as DbRow);
      deltas.push({
        kind: 'span',
        project: savedSpan.project,
        runId: savedSpan.runId,
        traceId: savedSpan.traceId,
        status: savedSpan.status,
        record: savedSpan,
      });
    }

    const savedTrace = rollupTraceRow(tid, explicitInput, incomingGit);
    pushTraceDelta(savedTrace, addAffectedTrace, deltas);
  }

  function ingestEventItem(
    ev: EventRecord,
    collapsedInBatch: Set<string>,
    deltas: StreamDelta[],
  ): void {
    if (
      ev.traceId &&
      (collapsedInBatch.has(ev.traceId) ||
        resolveRedirectedTraceId(ev.traceId, ev.createdAt))
    ) {
      return;
    }

    const sig = JSON.stringify([
      ev.project,
      ev.runId,
      ev.traceId ?? '',
      ev.level,
      ev.source,
      ev.message,
    ]);
    const entry = eventBursts.get(sig);
    const withinWindow =
      entry !== undefined &&
      ev.createdAt >= entry.windowStartTs - BURST_WINDOW_MS &&
      ev.createdAt - entry.windowStartTs <= BURST_WINDOW_MS &&
      stmtSelectEvent.get(entry.primaryId) !== undefined;

    if (withinWindow) {
      entry.count += 1;
      entry.lastTs = Math.max(entry.lastTs, ev.createdAt);

      if (entry.count > BURST_THRESHOLD) {
        if (entry.extraIds.length > 0) {
          const ph = placeholders(entry.extraIds.length);
          db.prepare(`DELETE FROM events WHERE id IN (${ph})`).run(
            ...entry.extraIds,
          );
          entry.extraIds = [];
        }
        stmtUpdateEventBurst.run(entry.count, entry.primaryId);
        const saved = rowToEvent(stmtSelectEvent.get(entry.primaryId) as DbRow);
        deltas.push({
          kind: 'event',
          project: saved.project,
          runId: saved.runId,
          traceId: saved.traceId ?? undefined,
          level: saved.level,
          record: saved,
        });
        return;
      }
    }

    const info = stmtInsertEvent.run(
      ev.runId,
      ev.traceId ?? null,
      ev.spanId ?? null,
      ev.project,
      ev.level,
      ev.source,
      ev.message,
      ev.sourceFile ?? null,
      ev.sourceLine ?? null,
      toJsonText(ev.data),
      ev.burstCount ?? 1,
      ev.createdAt,
    );
    const insertedId = Number(info.lastInsertRowid);
    if (withinWindow && entry) {
      entry.extraIds.push(insertedId);
    } else {
      trimBurstMap(eventBursts, ev.createdAt);
      eventBursts.set(sig, {
        primaryId: insertedId,
        windowStartTs: ev.createdAt,
        lastTs: ev.createdAt,
        count: 1,
        extraIds: [],
      });
    }

    const saved = rowToEvent(stmtSelectEvent.get(insertedId) as DbRow);
    deltas.push({
      kind: 'event',
      project: saved.project,
      runId: saved.runId,
      traceId: saved.traceId ?? undefined,
      level: saved.level,
      record: saved,
    });
  }

  function ingest(batch: IngestPayload): { traceIds: string[]; deltas: StreamDelta[] } {
    const sanitized = sanitizeIngestBatch(batch);
    const affectedTraceIds: string[] = [];
    const affectedTraceSet = new Set<string>();
    const deltas: StreamDelta[] = [];

    const addAffectedTrace = (tid: string): void => {
      if (!affectedTraceSet.has(tid)) {
        affectedTraceSet.add(tid);
        affectedTraceIds.push(tid);
      }
    };

    runInTransaction(() => {
      if (sanitized.run) {
        const r = sanitized.run;
        stmtUpsertRun.run(
          r.id,
          r.project,
          r.rootDir ?? null,
          r.gitBranch ?? null,
          r.gitCommit ?? null,
          toSqlBool(r.gitDirty) ?? null,
          r.runtime,
          r.startedAt,
          r.endedAt ?? null,
          r.exitCode ?? null,
        );
        const savedRun = rowToRun(stmtSelectRun.get(r.id) as DbRow);
        deltas.push({
          kind: 'run',
          project: savedRun.project,
          runId: savedRun.id,
          record: savedRun,
        });
      }

      const explicitTraceById = new Map<string, TraceIngestInput>();
      for (const tr of sanitized.traces ?? []) {
        explicitTraceById.set(tr.traceId, tr);
      }

      const spansByTrace = new Map<string, SpanRecord[]>();
      for (const sp of sanitized.spans ?? []) {
        let list = spansByTrace.get(sp.traceId);
        if (!list) {
          list = [];
          spansByTrace.set(sp.traceId, list);
        }
        list.push(sp);
      }

      const eventsByTrace = new Map<string, EventRecord[]>();
      for (const ev of sanitized.events ?? []) {
        if (!ev.traceId) continue;
        let list = eventsByTrace.get(ev.traceId);
        if (!list) {
          list = [];
          eventsByTrace.set(ev.traceId, list);
        }
        list.push(ev);
      }

      const orderedTraceIds: string[] = [];
      const seenTid = new Set<string>();
      for (const tr of sanitized.traces ?? []) {
        if (!seenTid.has(tr.traceId)) {
          seenTid.add(tr.traceId);
          orderedTraceIds.push(tr.traceId);
        }
      }
      for (const sp of sanitized.spans ?? []) {
        if (!seenTid.has(sp.traceId)) {
          seenTid.add(sp.traceId);
          orderedTraceIds.push(sp.traceId);
        }
      }

      const collapsedInBatch = new Set<string>();
      for (const tid of orderedTraceIds) {
        ingestTraceItem(
          tid,
          explicitTraceById.get(tid),
          spansByTrace.get(tid) ?? [],
          eventsByTrace.get(tid) ?? [],
          collapsedInBatch,
          addAffectedTrace,
          deltas,
        );
      }

      for (const ev of sanitized.events ?? []) {
        ingestEventItem(ev, collapsedInBatch, deltas);
      }
    });

    return { traceIds: affectedTraceIds, deltas };
  }

  function finishRun(
    runId: string,
    payload: FinishRunPayload,
  ): { synthesizedTraceId: string | null } {
    return runInTransaction(() => {
      const runRow = stmtSelectRun.get(runId) as DbRow | undefined;
      if (!runRow) {
        return { synthesizedTraceId: null };
      }

      const endedAt = payload.endedAt ?? Date.now();
      const exitCode =
        payload.exitCode !== undefined
          ? payload.exitCode
          : runRow.exit_code == null
            ? null
            : Number(runRow.exit_code);
      stmtFinishRun.run(endedAt, exitCode, runId);

      if (String(runRow.runtime) !== 'cli') {
        return { synthesizedTraceId: null };
      }

      const traceCountRow = stmtCountRunTraces.get(runId, runId) as DbRow;
      if (Number(traceCountRow.cnt) > 0) {
        return { synthesizedTraceId: null };
      }

      const synthesizedTraceId = crypto.randomBytes(16).toString('hex');
      const cliSpanId = crypto.randomBytes(8).toString('hex');
      const startedAt = Number(runRow.started_at);
      const durationMs = Math.max(0, endedAt - startedAt);
      const project = String(runRow.project);
      const traceName = `script: ${project}`;
      const status: SpanStatus = exitCode === 0 ? 'ok' : 'error';

      const runEvents = stmtSelectRunEvents.all(runId) as DbRow[];
      const errorEvents = runEvents.filter((e) => e.level === 'error');
      const lastError = errorEvents.at(-1);
      const errorCount =
        status === 'error' ? Math.max(1, errorEvents.length) : errorEvents.length;

      const sourceFile =
        lastError && lastError.source_file != null
          ? String(lastError.source_file)
          : null;
      const sourceLine =
        lastError && lastError.source_line != null
          ? Number(lastError.source_line)
          : null;
      const spanError = lastError
        ? {
            message: String(lastError.message),
            ...(sourceFile ? { sourceFile } : {}),
            ...(sourceLine !== null ? { sourceLine } : {}),
          }
        : status === 'error'
          ? { message: `Process exited with code ${exitCode ?? 'unknown'}` }
          : undefined;

      stmtInsertTrace.run(
        synthesizedTraceId,
        runId,
        project,
        traceName,
        status,
        startedAt,
        durationMs,
        1,
        errorCount,
        1,
        0,
        runRow.git_branch == null ? null : String(runRow.git_branch),
        runRow.git_commit == null ? null : String(runRow.git_commit),
        runRow.git_dirty == null ? null : Number(runRow.git_dirty),
        1,
        status,
      );

      stmtUpsertSpan.run(
        cliSpanId,
        synthesizedTraceId,
        null,
        runId,
        project,
        'cli',
        traceName,
        status,
        startedAt,
        durationMs,
        sourceFile,
        sourceLine,
        null,
        null,
        toJsonText({ exitCode }),
        toJsonText(spanError),
      );

      stmtAttachRunEvents.run(synthesizedTraceId, cliSpanId, runId);

      return { synthesizedTraceId };
    });
  }

  function listProjects(): ProjectSummary[] {
    const rows = db
      .prepare(
        `
      WITH all_projects AS (
        SELECT project FROM runs
        UNION
        SELECT project FROM traces
        UNION
        SELECT project FROM events
      )
      SELECT
        p.project AS project,
        MAX(
          COALESCE((SELECT MAX(COALESCE(r.ended_at, r.started_at)) FROM runs r WHERE r.project = p.project), 0),
          COALESCE((SELECT MAX(t.started_at) FROM traces t WHERE t.project = p.project), 0),
          COALESCE((SELECT MAX(e.created_at) FROM events e WHERE e.project = p.project), 0)
        ) AS last_activity_at,
        (SELECT COUNT(*) FROM traces t WHERE t.project = p.project) AS trace_count,
        (
          (SELECT COUNT(*) FROM traces t WHERE t.project = p.project AND t.status = 'error') +
          (SELECT COUNT(*) FROM events e WHERE e.project = p.project AND e.level = 'error' AND e.trace_id IS NULL)
        ) AS error_count,
        (SELECT COUNT(*) FROM runs r WHERE r.project = p.project) AS run_count
      FROM all_projects p
      ORDER BY last_activity_at DESC, p.project ASC
    `,
      )
      .all() as DbRow[];

    return rows.map((row) => ({
      project: String(row.project),
      lastActivityAt: Number(row.last_activity_at ?? 0),
      traceCount: Number(row.trace_count ?? 0),
      errorCount: Number(row.error_count ?? 0),
      runCount: Number(row.run_count ?? 0),
    }));
  }

  function listRuns(project?: string, limit = 50): RunRecord[] {
    const safeLimit = Math.max(1, Math.floor(limit));
    const rows = project
      ? (db
          .prepare(
            'SELECT * FROM runs WHERE project = ? ORDER BY started_at DESC, rowid DESC LIMIT ?',
          )
          .all(project, safeLimit) as DbRow[])
      : (db
          .prepare('SELECT * FROM runs ORDER BY started_at DESC, rowid DESC LIMIT ?')
          .all(safeLimit) as DbRow[]);
    return rows.map(rowToRun);
  }

  function queryTraces(filters: QueryFilters): TraceRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];

    if (filters.project) {
      where.push('t.project = ?');
      params.push(filters.project);
    }
    if (filters.runId) {
      where.push(
        '(t.run_id = ? OR EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = t.trace_id AND s.run_id = ?))',
      );
      params.push(filters.runId, filters.runId);
    }
    if (filters.status) {
      where.push('t.status = ?');
      params.push(filters.status);
    }
    if (filters.gitCommit) {
      where.push('t.git_commit = ?');
      params.push(filters.gitCommit);
    }
    if (filters.sinceMs !== undefined) {
      where.push('t.started_at >= ?');
      params.push(filters.sinceMs);
    }

    const ftsQuery = toFtsQuery(filters.q);
    if (ftsQuery) {
      where.push(`(
        t.rowid IN (SELECT rowid FROM traces_fts WHERE traces_fts MATCH ?)
        OR t.trace_id IN (SELECT s.trace_id FROM spans_fts sf JOIN spans s ON s.rowid = sf.rowid WHERE spans_fts MATCH ?)
        OR t.trace_id IN (SELECT e.trace_id FROM events_fts ef JOIN events e ON e.id = ef.rowid WHERE e.trace_id IS NOT NULL AND events_fts MATCH ?)
      )`);
      params.push(ftsQuery, ftsQuery, ftsQuery);
    }

    const limit = Math.max(1, Math.floor(filters.limit ?? 100));
    const offset = Math.max(0, Math.floor(filters.offset ?? 0));
    params.push(limit, offset);

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const sql = `
      SELECT t.* FROM traces t
      ${whereSql}
      ORDER BY t.started_at DESC, t.rowid DESC
      LIMIT ? OFFSET ?
    `;

    return (db.prepare(sql).all(...params) as DbRow[]).map(rowToTrace);
  }

  function getTraceDetail(traceId: string): TraceDetail | null {
    const traceRow = stmtSelectTrace.get(traceId) as DbRow | undefined;
    if (!traceRow) return null;
    const spans = (stmtSelectTraceSpans.all(traceId) as DbRow[]).map(rowToSpan);
    const events = (stmtSelectTraceEvents.all(traceId) as DbRow[]).map(rowToEvent);
    return {
      trace: rowToTrace(traceRow),
      spans,
      events,
    };
  }

  function queryEvents(filters: QueryFilters): EventRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];

    if (filters.project) {
      where.push('e.project = ?');
      params.push(filters.project);
    }
    if (filters.runId) {
      where.push('e.run_id = ?');
      params.push(filters.runId);
    }
    if (filters.level) {
      where.push('e.level = ?');
      params.push(filters.level);
    }
    if (filters.minLevel) {
      const levels: EventLevel[] = ['debug', 'info', 'warn', 'error'];
      const allowed = levels.slice(levels.indexOf(filters.minLevel));
      where.push(`e.level IN (${placeholders(allowed.length)})`);
      params.push(...allowed);
    }
    if (filters.source) {
      where.push('e.source = ?');
      params.push(filters.source);
    }
    if (filters.gitCommit) {
      where.push(
        'EXISTS (SELECT 1 FROM runs r WHERE r.id = e.run_id AND r.git_commit = ?)',
      );
      params.push(filters.gitCommit);
    }
    if (filters.sinceMs !== undefined) {
      where.push('e.created_at >= ?');
      params.push(filters.sinceMs);
    }

    const ftsQuery = toFtsQuery(filters.q);
    if (ftsQuery) {
      where.push('e.id IN (SELECT rowid FROM events_fts WHERE events_fts MATCH ?)');
      params.push(ftsQuery);
    }

    const limit = Math.max(1, Math.floor(filters.limit ?? 200));
    const offset = Math.max(0, Math.floor(filters.offset ?? 0));
    params.push(limit, offset);

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const sql = `
      SELECT e.* FROM events e
      ${whereSql}
      ORDER BY e.created_at ${filters.order === 'asc' ? 'ASC' : 'DESC'}, e.id ${filters.order === 'asc' ? 'ASC' : 'DESC'}
      LIMIT ? OFFSET ?
    `;

    return (db.prepare(sql).all(...params) as DbRow[]).map(rowToEvent);
  }

  function searchSpans(filters: SpanQueryFilters): SpanSearchItem[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    const add = (clause: string, value: SQLInputValue | undefined): void => {
      if (value !== undefined) { where.push(clause); params.push(value); }
    };
    add('s.project = ?', filters.project);
    add('s.run_id = ?', filters.runId);
    add('s.trace_id = ?', filters.traceId);
    add('s.kind = ?', filters.kind);
    add('s.status = ?', filters.status);
    add("s.name LIKE ? ESCAPE '\\'", filters.name === undefined ? undefined : `%${escapeSqlLike(filters.name)}%`);
    add('s.duration_ms >= ?', filters.minDurationMs);
    add('s.started_at >= ?', filters.sinceMs);
    const q = toFtsQuery(filters.q);
    if (q) add('s.rowid IN (SELECT rowid FROM spans_fts WHERE spans_fts MATCH ?)', q);
    params.push(Math.max(1, Math.floor(filters.limit ?? 30)), Math.max(0, Math.floor(filters.offset ?? 0)));
    const order = filters.sort === 'slowest' ? 's.duration_ms IS NULL, s.duration_ms DESC, s.started_at DESC' : 's.started_at DESC';
    const sql = `SELECT s.*, t.name AS trace_name, t.status AS trace_status,
      COALESCE(r.git_commit, t.git_commit) AS span_git_commit
      FROM spans s LEFT JOIN traces t ON t.trace_id = s.trace_id
      LEFT JOIN runs r ON r.id = s.run_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY ${order}, s.rowid DESC LIMIT ? OFFSET ?`;
    return (db.prepare(sql).all(...params) as DbRow[]).map((row) => ({
      ...rowToSpan(row), traceName: row.trace_name == null ? null : String(row.trace_name),
      traceStatus: row.trace_status == null ? null : String(row.trace_status) as SpanStatus,
      gitCommit: row.span_git_commit == null ? null : String(row.span_git_commit),
    }));
  }

  function getSpanDetail(spanId: string): SpanDetailResult | null {
    const row = stmtSelectSpan.get(spanId) as DbRow | undefined;
    if (!row) return null;
    const span = rowToSpan(row);
    const traceRow = stmtSelectTrace.get(span.traceId) as DbRow | undefined;
    if (!traceRow) return null;
    return {
      trace: rowToTrace(traceRow), span,
      childSpans: (db.prepare('SELECT * FROM spans WHERE trace_id = ? AND parent_span_id = ? ORDER BY started_at, rowid').all(span.traceId, spanId) as DbRow[]).map(rowToSpan),
      events: (db.prepare('SELECT * FROM events WHERE span_id = ? ORDER BY created_at, id').all(spanId) as DbRow[]).map(rowToEvent),
    };
  }

  function getRecentErrors(filters: QueryFilters): RecentErrorItem[] {
    const traces = queryTraces({ project: filters.project, runId: filters.runId, sinceMs: filters.sinceMs, status: 'error', limit: filters.limit ?? 20 });
    const errorSpan = db.prepare(`SELECT s.span_id, s.source_file, s.source_line, s.error_json,
        r.git_branch AS span_branch, r.git_commit AS span_commit, r.git_dirty AS span_dirty
      FROM spans s LEFT JOIN runs r ON r.id = s.run_id WHERE s.trace_id = ? AND s.status = 'error'
      ORDER BY s.started_at DESC, s.rowid DESC LIMIT 1`);
    const errors: RecentErrorItem[] = traces.map((trace) => {
      const row = errorSpan.get(trace.traceId) as DbRow | undefined;
      const error = parseJsonText(row?.error_json);
      let message = extractErrorMsg(error);
      if (error && typeof error === 'object' && 'name' in error && typeof error.name === 'string' && error.name && message && !message.startsWith(`${error.name}: `)) {
        message = `${error.name}: ${message}`;
      }
      return {
        kind: 'trace', project: trace.project, runId: trace.runId, traceId: trace.traceId,
        spanId: row?.span_id == null ? null : String(row.span_id), timestamp: trace.startedAt, title: trace.name,
        message: message || trace.name, sourceFile: row?.source_file == null ? null : String(row.source_file),
        sourceLine: row?.source_line == null ? null : Number(row.source_line),
        gitBranch: row?.span_branch == null ? trace.gitBranch : String(row.span_branch),
        gitCommit: row?.span_commit == null ? trace.gitCommit : String(row.span_commit),
        gitDirty: row?.span_dirty == null ? trace.gitDirty : Boolean(row.span_dirty),
        burstCount: trace.burstCount ?? 1, loopDetected: trace.loopDetected, error,
      };
    });
    const where = ["e.level = 'error'", 'e.trace_id IS NULL'];
    const params: SQLInputValue[] = [];
    if (filters.project) { where.push('e.project = ?'); params.push(filters.project); }
    if (filters.runId) { where.push('e.run_id = ?'); params.push(filters.runId); }
    if (filters.sinceMs !== undefined) { where.push('e.created_at >= ?'); params.push(filters.sinceMs); }
    params.push(Math.max(1, Math.floor(filters.limit ?? 20)));
    const rows = db.prepare(`SELECT e.id, e.run_id, e.span_id, e.project, e.message, e.source_file,
      e.source_line, e.burst_count, e.created_at, r.git_branch, r.git_commit, r.git_dirty FROM events e
      LEFT JOIN runs r ON r.id = e.run_id WHERE ${where.join(' AND ')}
      ORDER BY e.created_at DESC, e.id DESC LIMIT ?`).all(...params) as DbRow[];
    for (const row of rows) {
      const message = String(row.message);
      errors.push({ kind: 'event', project: String(row.project), runId: String(row.run_id), traceId: null,
        spanId: row.span_id == null ? null : String(row.span_id), eventId: Number(row.id),
        timestamp: Number(row.created_at), title: message, message,
        sourceFile: row.source_file == null ? null : String(row.source_file),
        sourceLine: row.source_line == null ? null : Number(row.source_line),
        gitBranch: row.git_branch == null ? null : String(row.git_branch),
        gitCommit: row.git_commit == null ? null : String(row.git_commit),
        gitDirty: row.git_dirty == null ? undefined : Boolean(row.git_dirty), burstCount: Number(row.burst_count ?? 1) });
    }
    return errors.sort((a, b) => b.timestamp - a.timestamp).slice(0, filters.limit ?? 20);
  }

  function getErrorGroups(filters: QueryFilters): ErrorGroupItem[] {
    const groups = new Map<string, ErrorGroupItem>();
    const errors = getRecentErrors({ ...filters, limit: Number.MAX_SAFE_INTEGER });
    for (const error of errors) {
      const signature = error.message.toLowerCase()
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
        .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
        .replace(/\b(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi, '<hex>')
        .replace(/\b\d+(?:\.\d+)?\b/g, '<n>');
      const group = groups.get(signature);
      if (group) {
        group.count += error.burstCount;
        group.rowCount += 1;
        group.firstSeenAt = Math.min(group.firstSeenAt, error.timestamp);
        group.lastSeenAt = Math.max(group.lastSeenAt, error.timestamp);
        if (error.gitCommit && !group.gitCommits.includes(error.gitCommit)) group.gitCommits.push(error.gitCommit);
      } else {
        groups.set(signature, { signature, kind: error.kind, exampleMessage: error.message,
          count: error.burstCount, rowCount: 1, firstSeenAt: error.timestamp, lastSeenAt: error.timestamp,
          sourceFile: error.sourceFile, sourceLine: error.sourceLine, gitCommits: error.gitCommit ? [error.gitCommit] : [],
          sampleTraceId: error.traceId, sampleSpanId: error.spanId, sampleRunId: error.runId });
      }
    }
    return [...groups.values()].sort((a, b) => b.count - a.count || b.lastSeenAt - a.lastSeenAt).slice(0, filters.limit ?? 20);
  }

  function getLoopBursts(filters: QueryFilters): LoopBurstsResult {
    const traceWhere = ['(t.loop_detected = 1 OR t.burst_count > 1)'];
    const eventWhere = ['e.burst_count > 1'];
    const traceParams: SQLInputValue[] = [];
    const eventParams: SQLInputValue[] = [];
    if (filters.project) { traceWhere.push('t.project = ?'); eventWhere.push('e.project = ?'); traceParams.push(filters.project); eventParams.push(filters.project); }
    if (filters.runId) {
      traceWhere.push('(t.run_id = ? OR EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = t.trace_id AND s.run_id = ?))');
      traceParams.push(filters.runId, filters.runId);
      eventWhere.push('e.run_id = ?'); eventParams.push(filters.runId);
    }
    if (filters.sinceMs !== undefined) { traceWhere.push('t.started_at >= ?'); eventWhere.push('e.created_at >= ?'); traceParams.push(filters.sinceMs); eventParams.push(filters.sinceMs); }
    const limit = Math.max(1, Math.floor(filters.limit ?? 20));
    traceParams.push(limit); eventParams.push(limit);
    return {
      traces: (db.prepare(`SELECT t.* FROM traces t WHERE ${traceWhere.join(' AND ')} ORDER BY t.burst_count DESC, t.started_at DESC LIMIT ?`).all(...traceParams) as DbRow[]).map(rowToTrace),
      events: (db.prepare(`SELECT e.* FROM events e WHERE ${eventWhere.join(' AND ')} ORDER BY e.burst_count DESC, e.created_at DESC LIMIT ?`).all(...eventParams) as DbRow[]).map(rowToEvent),
    };
  }

  function searchBySource(filters: { file: string; line?: number; lineWindow?: number; project?: string; runId?: string; limit?: number }): SourceSearchResult {
    const select = (alias: 's' | 'e'): { sql: string; params: SQLInputValue[] } => {
      const where = [`${alias}.source_file LIKE ? ESCAPE '\\'`];
      const params: SQLInputValue[] = [`%${escapeSqlLike(filters.file)}%`];
      if (filters.line !== undefined) {
        const window = Math.max(0, filters.lineWindow ?? 0);
        where.push(`${alias}.source_line BETWEEN ? AND ?`); params.push(filters.line - window, filters.line + window);
      }
      if (filters.project) { where.push(`${alias}.project = ?`); params.push(filters.project); }
      if (filters.runId) { where.push(`${alias}.run_id = ?`); params.push(filters.runId); }
      params.push(Math.max(1, Math.floor(filters.limit ?? 30)));
      return { sql: where.join(' AND '), params };
    };
    const spans = select('s'); const events = select('e');
    const spanRows = db.prepare(`SELECT s.*, t.name AS trace_name, t.status AS trace_status,
      COALESCE(r.git_commit, t.git_commit) AS span_git_commit FROM spans s
      LEFT JOIN traces t ON t.trace_id = s.trace_id LEFT JOIN runs r ON r.id = s.run_id
      WHERE ${spans.sql} ORDER BY s.started_at DESC, s.rowid DESC LIMIT ?`).all(...spans.params) as DbRow[];
    return {
      spans: spanRows.map((row) => ({ ...rowToSpan(row),
        traceName: row.trace_name == null ? null : String(row.trace_name),
        traceStatus: row.trace_status == null ? null : String(row.trace_status) as SpanStatus,
        gitCommit: row.span_git_commit == null ? null : String(row.span_git_commit) })),
      events: (db.prepare(`SELECT e.* FROM events e WHERE ${events.sql} ORDER BY e.created_at DESC, e.id DESC LIMIT ?`).all(...events.params) as DbRow[]).map(rowToEvent),
    };
  }

  function getRunSummary(runId: string): RunSummaryResult | null {
    const row = stmtSelectRun.get(runId) as DbRow | undefined;
    if (!row) return null;
    const traceRows = db.prepare(`SELECT t.status, t.loop_detected FROM traces t WHERE t.run_id = ?
      OR EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = t.trace_id AND s.run_id = ?)`).all(runId, runId) as DbRow[];
    const traceCounts = { total: traceRows.length, ok: 0, error: 0, running: 0, loopDetected: 0 };
    for (const trace of traceRows) {
      const status = String(trace.status) as SpanStatus;
      if (status in traceCounts) traceCounts[status] += 1;
      if (trace.loop_detected) traceCounts.loopDetected += 1;
    }
    const eventCountsByLevel = { debug: 0, info: 0, warn: 0, error: 0 };
    const counts = db.prepare('SELECT level, SUM(burst_count) AS count FROM events WHERE run_id = ? GROUP BY level').all(runId) as DbRow[];
    for (const item of counts) {
      const level = String(item.level) as EventLevel;
      if (level in eventCountsByLevel) eventCountsByLevel[level] = Number(item.count);
    }
    return { run: rowToRun(row), traceCounts, eventCountsByLevel,
      slowestSpans: searchSpans({ runId, sort: 'slowest', limit: 10 })
        .filter((span) => span.durationMs != null),
      topErrors: getRecentErrors({ runId, limit: 10 }), loopBursts: getLoopBursts({ runId }) };
  }

  function compareRuns(baseRunId: string, targetRunId: string): RunComparisonResult | null {
    const base = getRunSummary(baseRunId); const target = getRunSummary(targetRunId);
    if (!base || !target) return null;
    const stats = (runId: string): Map<string, DbRow> => {
      const rows = db.prepare(`SELECT kind, name, COUNT(*) AS count,
        SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors,
        AVG(duration_ms) AS average, MAX(duration_ms) AS maximum
        FROM spans WHERE run_id = ? GROUP BY kind, name`).all(runId) as DbRow[];
      return new Map(rows.map((row) => [JSON.stringify([row.kind, row.name]), row]));
    };
    const a = stats(baseRunId); const b = stats(targetRunId);
    const keys = new Set([...a.keys(), ...b.keys()]);
    const spanPerfDiff = [...keys].map((key) => {
      const left = a.get(key); const right = b.get(key);
      const [kind, name] = JSON.parse(key) as [SpanKind, string];
      const baseAvgDurationMs = left?.average == null ? null : Number(left.average);
      const targetAvgDurationMs = right?.average == null ? null : Number(right.average);
      return { kind, name, baseCount: Number(left?.count ?? 0), targetCount: Number(right?.count ?? 0),
        baseErrorCount: Number(left?.errors ?? 0), targetErrorCount: Number(right?.errors ?? 0),
        baseAvgDurationMs, targetAvgDurationMs,
        baseMaxDurationMs: left?.maximum == null ? null : Number(left.maximum),
        targetMaxDurationMs: right?.maximum == null ? null : Number(right.maximum),
        avgDurationDeltaMs: baseAvgDurationMs == null || targetAvgDurationMs == null ? null : targetAvgDurationMs - baseAvgDurationMs };
    });
    const baseErrors = new Set(getErrorGroups({ runId: baseRunId, limit: Number.MAX_SAFE_INTEGER }).map((group) => group.signature));
    const targetErrors = new Set(getErrorGroups({ runId: targetRunId, limit: Number.MAX_SAFE_INTEGER }).map((group) => group.signature));
    const baseRate = base.traceCounts.total ? base.traceCounts.error / base.traceCounts.total : 0;
    const targetRate = target.traceCounts.total ? target.traceCounts.error / target.traceCounts.total : 0;
    return { baseRun: base.run, targetRun: target.run, gitChanged: {
      branchChanged: base.run.gitBranch !== target.run.gitBranch, commitChanged: base.run.gitCommit !== target.run.gitCommit,
      baseBranch: base.run.gitBranch ?? null, targetBranch: target.run.gitBranch ?? null,
      baseCommit: base.run.gitCommit ?? null, targetCommit: target.run.gitCommit ?? null,
      baseDirty: Boolean(base.run.gitDirty), targetDirty: Boolean(target.run.gitDirty),
    }, summaryDiff: {
      baseTraces: base.traceCounts.total, targetTraces: target.traceCounts.total,
      baseErrors: base.traceCounts.error, targetErrors: target.traceCounts.error,
      baseErrorRate: baseRate, targetErrorRate: targetRate, errorRateDelta: targetRate - baseRate,
      baseLoops: base.traceCounts.loopDetected, targetLoops: target.traceCounts.loopDetected,
    }, spanPerfDiff, newErrors: [...targetErrors].filter((key) => !baseErrors.has(key)),
    resolvedErrors: [...baseErrors].filter((key) => !targetErrors.has(key)) };
  }

  function compareTraces(traceAId: string, traceBId: string): TraceComparisonResult | null {
    const a = getTraceDetail(traceAId); const b = getTraceDetail(traceBId);
    if (!a || !b) return null;
    const index = (spans: SpanRecord[]): Map<string, { span: SpanRecord; occurrence: number }> => {
      const result = new Map<string, { span: SpanRecord; occurrence: number }>();
      const counts = new Map<string, number>();
      for (const span of spans) {
        const name = JSON.stringify([span.kind, span.name]);
        const occurrence = (counts.get(name) ?? 0) + 1;
        counts.set(name, occurrence);
        result.set(JSON.stringify([span.kind, span.name, occurrence]), { span, occurrence });
      }
      return result;
    };
    const left = index(a.spans); const right = index(b.spans);
    const keys = new Set([...left.keys(), ...right.keys()]);
    const spanDiffs: TraceSpanDiff[] = [...keys].map((key) => {
      const x = left.get(key); const y = right.get(key);
      const spanA = x?.span; const spanB = y?.span;
      const span = spanA ?? spanB!;
      const metaDiff: TraceSpanDiff['metaDiff'] = Object.create(null);
      for (const metaKey of new Set([...Object.keys(spanA?.meta ?? {}), ...Object.keys(spanB?.meta ?? {})])) {
        const valueA = spanA?.meta && Object.hasOwn(spanA.meta, metaKey) ? spanA.meta[metaKey] : undefined;
        const valueB = spanB?.meta && Object.hasOwn(spanB.meta, metaKey) ? spanB.meta[metaKey] : undefined;
        if (!isDeepStrictEqual(valueA, valueB)) metaDiff[metaKey] = { a: valueA, b: valueB };
      }
      const durationMsA = spanA?.durationMs ?? null; const durationMsB = spanB?.durationMs ?? null;
      return { key, kind: span.kind, name: span.name, occurrence: (x ?? y)!.occurrence,
        spanIdA: spanA?.spanId ?? null, spanIdB: spanB?.spanId ?? null,
        statusA: spanA?.status ?? null, statusB: spanB?.status ?? null, durationMsA, durationMsB,
        durationDeltaMs: durationMsA == null || durationMsB == null ? null : durationMsB - durationMsA,
        metaDiff, errorA: spanA?.error ?? null, errorB: spanB?.error ?? null };
    });
    return { traceA: a.trace, traceB: b.trace,
      durationDeltaMs: a.trace.durationMs == null || b.trace.durationMs == null ? null : b.trace.durationMs - a.trace.durationMs,
      spanDiffs };
  }

  function getCollectorStatus(): CollectorStatusInfo {
    let dbSizeBytes = 0;
    if (isFileDb(resolvedPath)) {
      for (const filename of [resolvedPath, `${resolvedPath}-wal`, `${resolvedPath}-shm`]) {
        try { dbSizeBytes += fs.statSync(filename).size; } catch { /* File may not exist. */ }
      }
    }
    const running = db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN started_at < ? THEN 1 ELSE 0 END) AS stuck FROM traces WHERE status = 'running'`).get(Date.now() - 30_000) as DbRow;
    const time = db.prepare(`SELECT MIN(stamp) AS oldest, MAX(stamp) AS newest FROM (
      SELECT started_at AS stamp FROM runs UNION ALL SELECT started_at FROM traces
      UNION ALL SELECT started_at FROM spans UNION ALL SELECT created_at FROM events)`).get() as DbRow;
    return { dbPath: resolvedPath, dbSizeBytes, counts: getHealth().counts,
      runningTraceCount: Number(running.total), stuckRunningTraceCount: Number(running.stuck ?? 0),
      oldestRecordAt: time.oldest == null ? null : Number(time.oldest),
      newestRecordAt: time.newest == null ? null : Number(time.newest) };
  }

  function clearBurstCaches(
    predicate?: (project: string, runId: string) => boolean,
  ): void {
    if (!predicate) {
      traceBursts.clear();
      eventBursts.clear();
      collapsedTraceRedirects.clear();
      return;
    }
    const matches = (key: string): boolean => {
      try {
        const parsed = JSON.parse(key) as unknown[];
        return predicate(String(parsed[0] ?? ''), String(parsed[1] ?? ''));
      } catch {
        return false;
      }
    };
    for (const key of traceBursts.keys()) {
      if (matches(key)) traceBursts.delete(key);
    }
    for (const key of eventBursts.keys()) {
      if (matches(key)) eventBursts.delete(key);
    }
    collapsedTraceRedirects.clear();
  }

  function deleteRunAndCleanup(rid: string): {
    deletedTraces: number;
    deletedEvents: number;
  } {
    const ownedRows = db
      .prepare('SELECT trace_id FROM traces WHERE run_id = ?')
      .all(rid) as DbRow[];
    const ownedTraceIds = ownedRows.map((row) => String(row.trace_id));

    const affectedParentRows = db
      .prepare(
        'SELECT DISTINCT trace_id FROM spans WHERE run_id = ? AND trace_id NOT IN (SELECT trace_id FROM traces WHERE run_id = ?)',
      )
      .all(rid, rid) as DbRow[];

    const traceDel = deleteTracesAndChildren(ownedTraceIds);
    let deletedEvents = traceDel.deletedEvents;
    const deletedTraces = traceDel.deletedTraces;

    const evDel = db.prepare('DELETE FROM events WHERE run_id = ?').run(rid);
    deletedEvents += Number(evDel.changes);
    db.prepare('DELETE FROM spans WHERE run_id = ?').run(rid);
    db.prepare('DELETE FROM runs WHERE id = ?').run(rid);

    for (const row of affectedParentRows) {
      const tid = String(row.trace_id);
      if (stmtSelectTrace.get(tid)) {
        rollupTraceRow(tid, undefined, undefined, true);
      }
    }

    return { deletedTraces, deletedEvents };
  }

  function clearData(target: {
    project?: string;
    runId?: string;
    all?: boolean;
  }): void {
    runInTransaction(() => {
      if (target.all) {
        db.exec(`
          DELETE FROM events_fts;
          DELETE FROM spans_fts;
          DELETE FROM traces_fts;
          DELETE FROM events;
          DELETE FROM spans;
          DELETE FROM traces;
          DELETE FROM runs;
        `);
        clearBurstCaches();
        return;
      }

      if (target.runId) {
        deleteRunAndCleanup(target.runId);
        clearBurstCaches((_project, rid) => rid === target.runId);
        return;
      }

      if (target.project) {
        db.prepare('DELETE FROM events WHERE project = ?').run(target.project);
        db.prepare('DELETE FROM spans WHERE project = ?').run(target.project);
        db.prepare('DELETE FROM traces WHERE project = ?').run(target.project);
        db.prepare('DELETE FROM runs WHERE project = ?').run(target.project);
        clearBurstCaches((project) => project === target.project);
      }
    });
  }

  function getCurrentDbSizeBytes(): number {
    if (isFileDb(resolvedPath)) {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      const mainSize = fs.existsSync(resolvedPath)
        ? fs.statSync(resolvedPath).size
        : 0;
      const walPath = `${resolvedPath}-wal`;
      const walSize = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
      return mainSize + walSize;
    }
    const pageCount = Number(
      (db.prepare('PRAGMA page_count').get() as DbRow).page_count ?? 0,
    );
    const pageSize = Number(
      (db.prepare('PRAGMA page_size').get() as DbRow).page_size ?? 4096,
    );
    return pageCount * pageSize;
  }

  function getActiveDbSizeBytes(): number {
    const pageCount = Number(
      (db.prepare('PRAGMA page_count').get() as DbRow).page_count ?? 0,
    );
    const freelistCount = Number(
      (db.prepare('PRAGMA freelist_count').get() as DbRow).freelist_count ?? 0,
    );
    const pageSize = Number(
      (db.prepare('PRAGMA page_size').get() as DbRow).page_size ?? 4096,
    );
    return Math.max(0, pageCount - freelistCount) * pageSize;
  }

  function pruneRetention(
    maxAgeDays?: number,
    maxDbBytes?: number,
  ): { deletedTraces: number; deletedEvents: number } {
    const envDays = Number(process.env.LDBG_RETENTION_DAYS);
    const days =
      maxAgeDays ??
      (Number.isFinite(envDays) && envDays > 0 ? envDays : DEFAULT_RETENTION_DAYS);

    const envMb = Number(process.env.LDBG_MAX_DB_MB);
    const maxBytes =
      maxDbBytes ??
      (Number.isFinite(envMb) && envMb > 0
        ? envMb * 1024 * 1024
        : DEFAULT_MAX_DB_BYTES);

    const cutoffMs = Date.now() - days * MS_PER_DAY;
    let deletedTraces = 0;
    let deletedEvents = 0;
    let deletedSpans = 0;

    runInTransaction(() => {
      const affectedParentRows = db
        .prepare(
          `SELECT DISTINCT trace_id FROM spans WHERE started_at < ? AND trace_id NOT IN (SELECT trace_id FROM traces WHERE started_at < ?)`,
        )
        .all(cutoffMs, cutoffMs) as DbRow[];

      const evDel = db
        .prepare(
          `DELETE FROM events WHERE created_at < ? OR trace_id IN (SELECT trace_id FROM traces WHERE started_at < ?)`,
        )
        .run(cutoffMs, cutoffMs);
      deletedEvents += Number(evDel.changes);

      const spDel = db
        .prepare(
          `DELETE FROM spans WHERE started_at < ? OR trace_id IN (SELECT trace_id FROM traces WHERE started_at < ?)`,
        )
        .run(cutoffMs, cutoffMs);
      deletedSpans += Number(spDel.changes);

      const trDel = db
        .prepare('DELETE FROM traces WHERE started_at < ?')
        .run(cutoffMs);
      deletedTraces += Number(trDel.changes);

      for (const row of affectedParentRows) {
        const tid = String(row.trace_id);
        if (stmtSelectTrace.get(tid)) {
          rollupTraceRow(tid, undefined, undefined, true);
        }
      }

      db.prepare(
        `DELETE FROM runs WHERE ended_at IS NOT NULL AND ended_at < ?
         AND NOT EXISTS (SELECT 1 FROM traces t WHERE t.run_id = runs.id)
         AND NOT EXISTS (SELECT 1 FROM spans s WHERE s.run_id = runs.id)
         AND NOT EXISTS (SELECT 1 FROM events e WHERE e.run_id = runs.id)`,
      ).run(cutoffMs);
    });

    if (deletedTraces > 0 || deletedEvents > 0 || deletedSpans > 0) {
      clearBurstCaches();
      if (getCurrentDbSizeBytes() > maxBytes) {
        db.exec('VACUUM;');
      }
    }

    const deleteOldestCompletedRunOrOrphan = (): boolean => {
      const oldestCompleted = db
        .prepare(
          'SELECT id FROM runs WHERE ended_at IS NOT NULL ORDER BY ended_at ASC, started_at ASC LIMIT 1',
        )
        .get() as DbRow | undefined;

      if (oldestCompleted) {
        const rid = String(oldestCompleted.id);
        const res = deleteRunAndCleanup(rid);
        deletedEvents += res.deletedEvents;
        deletedTraces += res.deletedTraces;
        return true;
      }

      const orphanTrace = db
        .prepare(
          'SELECT trace_id FROM traces WHERE NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = traces.run_id) ORDER BY started_at ASC LIMIT 1',
        )
        .get() as DbRow | undefined;

      if (orphanTrace) {
        const tid = String(orphanTrace.trace_id);
        const res = deleteTracesAndChildren([tid]);
        deletedEvents += res.deletedEvents;
        deletedTraces += res.deletedTraces;
        return true;
      }

      return false;
    };

    let vacuumedFreelist = false;
    let currentSize = getCurrentDbSizeBytes();
    while (currentSize > maxBytes) {
      if (getActiveDbSizeBytes() <= maxBytes) {
        if (vacuumedFreelist) {
          break;
        }
        vacuumedFreelist = true;
        db.exec('VACUUM;');
        currentSize = getCurrentDbSizeBytes();
        continue;
      }

      let deletedInBatch = false;
      runInTransaction(() => {
        while (getActiveDbSizeBytes() > maxBytes) {
          if (!deleteOldestCompletedRunOrOrphan()) {
            break;
          }
          deletedInBatch = true;
        }
      });

      if (!deletedInBatch) {
        break;
      }

      clearBurstCaches();
      db.exec('VACUUM;');
      vacuumedFreelist = true;
      currentSize = getCurrentDbSizeBytes();
    }

    return { deletedTraces, deletedEvents };
  }

  function getHealth(): HealthInfo {
    const countOf = (table: string): number =>
      Number((db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as DbRow).cnt);

    return {
      ok: true,
      dbPath: resolvedPath,
      uptimeMs: Date.now() - openedAt,
      counts: {
        runs: countOf('runs'),
        traces: countOf('traces'),
        spans: countOf('spans'),
        events: countOf('events'),
      },
    };
  }

  function close(): void {
    if (closed) return;
    closed = true;
    db.close();
  }

  return {
    ingest,
    finishRun,
    listProjects,
    listRuns,
    queryTraces,
    getTraceDetail,
    queryEvents,
    getRecentErrors,
    getErrorGroups,
    searchSpans,
    getSpanDetail,
    getRunSummary,
    getLoopBursts,
    searchBySource,
    compareRuns,
    compareTraces,
    getCollectorStatus,
    clearData,
    pruneRetention,
    getHealth,
    close,
  };
}
