# Phase 2 MCP Server (`ldbg mcp`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `ldbg mcp`, a local stdio MCP server exposing 16 read-only debugging tools directly over `ldbg`'s SQLite database so AI coding assistants can inspect errors, trace trees, step-level RAG/ML payloads, tight loops, source hotspots, collector health, and trace/run regressions even when the HTTP collector is stopped.

**Architecture:** `src/mcp.ts` wraps `McpServer` and `StdioServerTransport` from `@modelcontextprotocol/sdk` around `openDatabase()` (`src/db.ts`), adding targeted read queries in `src/db.ts` (`getRecentErrors`, `getErrorGroups`, `searchSpans`, `getSpanDetail`, `getRunSummary`, `getLoopBursts`, `searchBySource`, `compareRuns`, `compareTraces`, `getCollectorStatus`, plus `minLevel` and `order` on `queryEvents`) alongside DFS span tree formatting, per-field context-window payload truncation, and non-blocking collector HTTP health probing (`<=250ms`) in `src/mcp.ts`. `src/cli.ts` wires `ldbg mcp [--db PATH]` after warning suppression so stdout carries strictly JSON-RPC frames.

**Tech Stack:** Node.js v22.23.5 (`node:sqlite`, `node:test`), TypeScript `5.8.3`, `@modelcontextprotocol/sdk`, `zod`, pnpm.

**Spec:** [2026-12-07-personal-debugger-assistant-design.md](file:///run/media/saksham/Saksham/Code/Projects/logger_debugger/docs/superpowers/specs/2026-12-07-personal-debugger-assistant-design.md) (Section 5: Phase 2 Readiness — MCP Server, expanded with additional read-only schema queries)

## Global Constraints

- Target runtime: Node.js `v22.23.5`, `pnpm 12.26.0`, TypeScript `5.8.3` (`NodeNext` ESM relative `.js` imports).
- Direct DB access: `ldbg mcp` imports `src/db.ts` (`openDatabase`) directly so it works whether the HTTP collector is running or stopped (SQLite WAL + `busy_timeout = 5000`).
- Strictly read-only MCP surface: all 16 tools (`list_projects`, `list_runs`, `get_recent_errors`, `get_error_groups`, `search_traces`, `search_spans`, `get_trace_detail`, `inspect_span`, `tail_events`, `search_events`, `get_run_summary`, `get_loop_bursts`, `search_by_source`, `compare_runs`, `compare_traces`, `get_collector_status`) carry `annotations: { readOnlyHint: true, destructiveHint: false }`—no mutating/delete/replay tools.
- Stdio framing hygiene: `ldbg mcp` must emit zero non-JSON-RPC bytes on `stdout` (suppress Node's `SQLite` `ExperimentalWarning`, never call `console.log`).
- DB path resolution: `--db PATH` -> `LDBG_DB_PATH` -> `LDBG_HOME/ldbg.db` -> `~/.local/share/ldbg/ldbg.db`.
- Context-window safety: payload truncation applies **per field** (`span.input`, `span.output`, `span.meta`, `span.error`, `event.data`) via `truncatePayloadForMcp(val, maxPayloadChars)`: `get_trace_detail` defaults `max_payload_chars` to `8000` (max `262144`) and supports `include_payloads: false` (which omits `input`/`output`/`meta`/`data` while **preserving `error`**); `inspect_span` defaults `max_payload_chars` to `65536` (max `262144`, bounding sibling/child/event previews at `min(max_payload_chars, 4000)`); `search_spans`, `tail_events`, `search_events`, `search_by_source`, `get_run_summary`, and `get_loop_bursts` default `max_payload_chars` to `4000` (max `262144`).

## Review Focus

- **Non-JSON-RPC stdout leakage on `ldbg mcp`:** Any stray `console.log`, `ExperimentalWarning`, or CLI banner written to `stdout` breaks MCP client handshakes. (Pinned by real `StdioClientTransport` subprocess test omitting `--no-warnings` in Task 3)
- **`tail_events` head-vs-tail ordering:** `tail_events` must return the **newest `limit`** events in chronological ascending order (query `order: 'desc'` + `.reverse()`), NOT the oldest `limit` events in the DB. (Pinned in Task 2)
- **Cold-start empty DB, concurrent WAL writes, and `get_collector_status` non-locking probe:** Booting `ldbg mcp` when `ldbg.db` does not exist yet or while `ldbg start --bg` writes in WAL mode must succeed without `SQLITE_CANTOPEN`/`SQLITE_BUSY`, and `get_collector_status` must never run `PRAGMA wal_checkpoint`, must handle `:memory:` / missing `-wal` safely, and must preserve `null` timestamps on empty DBs. (Pinned in Tasks 1, 2, 3)
- **Missing IDs & SQL `LIKE` wildcard injection:** Unknown `trace_id`, `span_id`, `run_id`, `base_run_id`/`target_run_id`, or `trace_a`/`trace_b` must return clean `isError: true` tool results without crashing, and `LIKE` inputs in `search_by_source(file)` / `search_spans(name)` must escape `\`, `%`, and `_` (`ESCAPE '\'`). (Pinned in Tasks 1 & 2)
- **Clean shutdown on stdio close or signal:** Closing the client transport (`stdin` EOF) or sending `SIGTERM` must close the MCP server, pause/detach `stdin` listeners, close `db`, and exit `ldbg mcp` with exit code `0` cleanly. (Pinned in Task 3)

---

### File Structure Map

- `package.json`: Add `@modelcontextprotocol/sdk` and `zod` runtime dependencies.
- `src/types.ts`: Add `minLevel?` / `order?` to `QueryFilters` and define `SpanQueryFilters`, `SpanSearchItem`, `RecentErrorItem`, `ErrorGroupItem`, `SpanDetailResult`, `RunSummaryResult`, `LoopBurstsResult`, `SourceSearchResult`, `RunSpanPerfDiff`, `RunComparisonResult`, `TraceSpanDiff`, `TraceComparisonResult`, `CollectorStatusInfo`.
- `src/db.ts`: Add `idx_events_span_id`, `minLevel`/`order` support in `queryEvents()`, and add `getRecentErrors`, `getErrorGroups`, `searchSpans`, `getSpanDetail`, `getRunSummary`, `getLoopBursts`, `searchBySource`, `compareRuns`, `compareTraces`, `getCollectorStatus` to `LdbgDatabase`.
- `src/mcp.ts`: Implement `createLdbgMcpServer()`, DFS + per-field payload truncation helpers, live collector health check (`<=250ms`), and `runMcpStdioServer()`.
- `src/cli.ts`: Add `mcp [--db PATH]` command parsing (rejecting empty `--db ""`), help text, and `main()` dispatch.
- `tests/db.test.ts`, `tests/cli.test.ts`, `tests/mcp.test.ts`: DB query tests, CLI arg tests, in-memory MCP tests for all 16 tools, and real `src/cli.ts mcp` + compiled `dist/src/cli.js mcp` stdio subprocess tests.
- `usage.md`, `ai-rules/LDBG_AGENTS.md`: Document `ldbg mcp` client configuration and all 16 tools.

---

### Type & Tool Contracts

**New Types in `src/types.ts`:**
- `QueryFilters`: add `minLevel?: EventLevel; order?: 'asc' | 'desc';` (`order: 'asc'` is for forward cursor paging with `sinceMs`; default `'desc'`).
- `SpanQueryFilters`: `{ project?: string; runId?: string; traceId?: string; kind?: SpanKind; status?: SpanStatus; name?: string; minDurationMs?: number; q?: string; sinceMs?: number; sort?: 'newest' | 'slowest'; limit?: number; offset?: number; }`
- `RecentErrorItem`: `{ kind: 'trace' | 'event'; project: string; runId: string; traceId: string | null; spanId?: string | null; eventId?: number | null; timestamp: number; title: string; message: string; sourceFile?: string | null; sourceLine?: number | null; gitBranch?: string | null; gitCommit?: string | null; gitDirty?: boolean; burstCount: number; loopDetected?: boolean; error?: unknown; }`
- `ErrorGroupItem`: `{ signature: string; kind: 'trace' | 'event'; exampleMessage: string; count: number; rowCount: number; firstSeenAt: number; lastSeenAt: number; sourceFile?: string | null; sourceLine?: number | null; gitCommits: string[]; sampleTraceId?: string | null; sampleSpanId?: string | null; sampleRunId: string; }`
- `SpanSearchItem`: `SpanRecord & { traceName?: string | null; traceStatus?: SpanStatus | null; gitCommit?: string | null; }`
- `SpanDetailResult`: `{ trace: TraceRecord; span: SpanRecord; childSpans: SpanRecord[]; events: EventRecord[]; }`
- `RunSummaryResult`: `{ run: RunRecord; traceCounts: { total: number; ok: number; error: number; running: number; loopDetected: number }; eventCountsByLevel: { debug: number; info: number; warn: number; error: number }; slowestSpans: SpanSearchItem[]; topErrors: RecentErrorItem[]; loopBursts: LoopBurstsResult; }`
- `LoopBurstsResult`: `{ traces: TraceRecord[]; events: EventRecord[]; }`
- `SourceSearchResult`: `{ spans: SpanSearchItem[]; events: EventRecord[]; }`
- `RunSpanPerfDiff`: `{ kind: SpanKind; name: string; baseCount: number; targetCount: number; baseErrorCount: number; targetErrorCount: number; baseAvgDurationMs: number | null; targetAvgDurationMs: number | null; baseMaxDurationMs: number | null; targetMaxDurationMs: number | null; avgDurationDeltaMs: number | null; }`
- `RunComparisonResult`: `{ baseRun: RunRecord; targetRun: RunRecord; gitChanged: { branchChanged: boolean; commitChanged: boolean; baseBranch: string | null; targetBranch: string | null; baseCommit: string | null; targetCommit: string | null; baseDirty: boolean; targetDirty: boolean }; summaryDiff: { baseTraces: number; targetTraces: number; baseErrors: number; targetErrors: number; baseErrorRate: number; targetErrorRate: number; errorRateDelta: number; baseLoops: number; targetLoops: number }; spanPerfDiff: RunSpanPerfDiff[]; newErrors: string[]; resolvedErrors: string[]; }`
- `TraceSpanDiff`: `{ key: string; kind: SpanKind; name: string; occurrence: number; spanIdA: string | null; spanIdB: string | null; statusA: SpanStatus | null; statusB: SpanStatus | null; durationMsA: number | null; durationMsB: number | null; durationDeltaMs: number | null; metaDiff: Record<string, { a: unknown; b: unknown }>; errorA: unknown; errorB: unknown; }`
- `TraceComparisonResult`: `{ traceA: TraceRecord; traceB: TraceRecord; durationDeltaMs: number | null; spanDiffs: TraceSpanDiff[]; }`
- `CollectorStatusInfo`: `{ dbPath: string; dbSizeBytes: number; counts: { runs: number; traces: number; spans: number; events: number }; runningTraceCount: number; stuckRunningTraceCount: number; oldestRecordAt: number | null; newestRecordAt: number | null; }`

**16 MCP Tool Schemas & Response Envelopes (`src/mcp.ts` — all snake_case params, JSON text content):**
1. `list_projects({})` -> `{ projects: ProjectSummary[] }`
2. `list_runs({ project?: string, limit?: number })` (`limit` default `20`, max `100`) -> `{ runs: RunRecord[] }`
3. `get_recent_errors({ project?: string, run_id?: string, limit?: number })` (`limit` default `20`, max `100`) -> `{ errors: RecentErrorItem[] }`
4. `get_error_groups({ project?: string, run_id?: string, since_ms?: number, limit?: number })` (`limit` default `20`, max `100`) -> `{ groups: ErrorGroupItem[] }`
5. `search_traces({ project?: string, run_id?: string, q?: string, status?: 'running'|'ok'|'error', git_commit?: string, since_ms?: number, limit?: number })` (`limit` default `20`, max `100`) -> `{ traces: TraceRecord[] }`
6. `search_spans({ project?: string, run_id?: string, trace_id?: string, kind?: SpanKind, status?: SpanStatus, name?: string, min_duration_ms?: number, q?: string, since_ms?: number, sort?: 'newest'|'slowest', limit?: number, max_payload_chars?: number })` (`sort` default `'newest'`, `limit` default `30`, max `100`, `max_payload_chars` default `4000`) -> `{ spans: SpanSearchItem[] }`
7. `get_trace_detail({ trace_id: string, include_payloads?: boolean, max_payload_chars?: number })` (`include_payloads` default `true`, `max_payload_chars` default `8000`) -> `{ trace: TraceRecord, spans: Array<SpanRecord & { depth: number }>, events: EventRecord[] }` (`isError: true` if missing)
8. `inspect_span({ span_id: string, max_payload_chars?: number })` (`max_payload_chars` default `65536`) -> `SpanDetailResult` (`isError: true` if missing)
9. `tail_events({ project?: string, run_id?: string, level?: EventLevel, source?: EventSource, since_ms?: number, limit?: number, max_payload_chars?: number })` (`limit` default `50`, max `200`, `max_payload_chars` default `4000`) -> `{ events: EventRecord[] }` (newest `limit` events returned oldest-to-newest)
10. `search_events({ project?: string, run_id?: string, q?: string, level?: EventLevel, min_level?: EventLevel, source?: EventSource, git_commit?: string, since_ms?: number, order?: 'asc'|'desc', limit?: number, max_payload_chars?: number })` (`order` default `'desc'`, `limit` default `50`, max `200`, `max_payload_chars` default `4000`) -> `{ events: EventRecord[] }`
11. `get_run_summary({ run_id: string })` -> `RunSummaryResult` (`isError: true` if missing)
12. `get_loop_bursts({ project?: string, run_id?: string, since_ms?: number, limit?: number })` (`limit` default `20`, max `100`) -> `LoopBurstsResult`
13. `search_by_source({ file: string, line?: number, line_window?: number, project?: string, run_id?: string, limit?: number, max_payload_chars?: number })` (`line_window` default `0`, `limit` default `30`, max `100`, `max_payload_chars` default `4000`) -> `SourceSearchResult`
14. `compare_runs({ base_run_id: string, target_run_id: string })` -> `RunComparisonResult` (`isError: true` if either missing)
15. `compare_traces({ trace_a: string, trace_b: string })` -> `TraceComparisonResult` (`isError: true` if either missing)
16. `get_collector_status({})` -> `CollectorStatusInfo & { httpCollectorReachable: boolean; httpCollectorUrl: string }`

---

### Task 1: Dependencies, Query Filters & Read-Only DB Methods (`src/types.ts`, `src/db.ts`)

**Files:**
- Modify: `package.json`, `src/types.ts`, `src/db.ts`
- Test: `tests/db.test.ts`

**Interfaces:**
- Consumes: `src/types.ts`, `src/db.ts` (`openDatabase`, `LdbgDatabase`)
- Produces: new types in `src/types.ts`, `queryEvents` (`minLevel`, `order`), and the 10 new read methods on `LdbgDatabase` in `src/db.ts`.

- [x] **Step 1: Install MCP SDK and Zod**

Run `pnpm add @modelcontextprotocol/sdk@^1.0.0 zod@^3.24.0` (try sandboxed first; if npm registry requires network access, run `pnpm add` with `BypassSandbox: true`, then verify `node_modules/@modelcontextprotocol/sdk/package.json` `peerDependencies` and inspect `node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.d.ts` and `stdio.d.ts` for exact `NodeNext` `.js` subpath exports and `registerTool` vs `tool` signatures before Task 2). Also commit any updated plan doc changes cleanly alongside Task 1 or before starting if desired.

- [x] **Step 2: Write failing tests in `tests/db.test.ts`**

Add tests covering:
1. `queryEvents` supports `minLevel: 'warn'` (returns `warn` + `error`) and `order: 'asc' | 'desc'`, while keeping `level` exact.
2. `getRecentErrors` returns unified newest-first failed cross-process traces (enriched with latest error span `sourceFile:sourceLine` + `gitCommit`, extracting message cleanly across `{ name, message }`, `{ message }`, and string errors without double-prefixing `Name: Name: ...`, not duplicating attached trace error events) and standalone `level: 'error'` events (`traceId: null`, joining `runs` for `gitCommit`), filtering cleanly by `runId`.
3. `getErrorGroups` aggregates repeated identical errors (even separated >2s across traces/events, without double-counting attached trace events), sums `burstCount` into `count` alongside `rowCount`, normalizes UUIDs/hex/numbers in signatures, collects `gitCommits`, and sorts `count DESC, lastSeenAt DESC`.
4. `searchSpans` filters by `kind`, `status`, `name` (with `LIKE` wildcard escaping), `minDurationMs`, `sinceMs`, and `spans_fts` `q`, sorting `sort: 'slowest'` with `durationMs === null` spans **last**.
5. `getSpanDetail(spanId)` returns `{ trace, span, childSpans, events }` using `trace_id = ? AND parent_span_id = ?` (and `null` when missing).
6. `getRunSummary(runId)` returns run metadata, cross-process trace counts (`total`, `ok`, `error`, `running`, `loopDetected`), `SUM(burst_count)` event counts by level, `slowestSpans` (`duration_ms IS NOT NULL`), `topErrors`, and `loopBursts` (and `null` when missing).
7. `getLoopBursts` returns `{ traces, events }` with collapsed loop traces (`loopDetected` / `burstCount > 1`) and burst events (`burstCount > 1`) ordered by `burstCount DESC`.
8. `searchBySource` queries **both** `spans` and `events`, escapes SQL `LIKE` wildcards (`my_rag_module.py` does NOT match `myXragXmodule.py`), filters `line` +/- `lineWindow` (ignoring `lineWindow` when `line` is omitted), and returns `{ spans, events }` newest-first.
9. `compareRuns(baseRunId, targetRunId)` guards `0 / 0 -> 0` error rate (no `NaN`), excludes `null` `durationMs` from latency averages (`null` when 0 completed spans), computes `newErrors` and `resolvedErrors`, and returns `null` if either run is missing.
10. `compareTraces(traceAId, traceBId)` aligns spans by `(kind, name, occurrence)`, returns `null` `durationDeltaMs` when either duration is `null` (no `null - 10` coercion), keeps unmatched spans (`spanIdA: null` or `spanIdB: null`), deep-compares nested `meta` keys for `metaDiff`, and returns `null` if either trace is missing.
11. `getCollectorStatus()` returns `dbPath`, `dbSizeBytes` (`0` for `:memory:`, valid byte sum for file DB + `-wal`/`-shm` without calling `PRAGMA wal_checkpoint`), `counts`, `runningTraceCount`, `stuckRunningTraceCount` (`running` > 30s), and preserves `null` (not `0`) for `oldestRecordAt`/`newestRecordAt` on an empty DB.

- [x] **Step 3: Run test to verify it fails**

Run: `node --no-warnings --import tsx --test tests/db.test.ts`
Expected: FAIL (`db.getRecentErrors is not a function`).

- [x] **Step 4: Implement new types and DB methods in `src/types.ts` and `src/db.ts`**

Add the interfaces in `src/types.ts`. In `src/db.ts`:
- Add `CREATE INDEX IF NOT EXISTS idx_events_span_id ON events(span_id);` to `SCHEMA_SQL`.
- Update `queryEvents` with `minLevel` and `order`.
- Implement `escapeSqlLike(raw)` (`raw.replace(/[\\%_]/g, '\\$&')` with `ESCAPE '\'`) for `searchBySource` and `searchSpans(name)`.
- Implement `getRecentErrors`, `getErrorGroups`, `searchSpans`, `getSpanDetail` (`WHERE trace_id = ? AND parent_span_id = ?`), `getRunSummary`, `getLoopBursts`, `searchBySource`, `compareRuns`, `compareTraces`, and `getCollectorStatus` (using `try { fs.statSync(p).size } catch { 0 }` without `PRAGMA wal_checkpoint`, and `row.val == null ? null : Number(row.val)`).

- [x] **Step 5: Run tests, build, and commit**

Run: `node --no-warnings --import tsx --test tests/db.test.ts && pnpm build:core`
Expected: PASS and exit 0.
```bash
git add package.json pnpm-lock.yaml src/types.ts src/db.ts tests/db.test.ts
git commit -m "feat(mcp): add deps and 10 read-only MCP query methods in db"
```

---

### Task 2: MCP Server & 16 Read-Only Tools (`src/mcp.ts`)

**Files:**
- Create: `src/mcp.ts`
- Test: `tests/mcp.test.ts`

**Interfaces:**
- Consumes: `src/db.ts` (`openDatabase`, `LdbgDatabase`), `src/types.ts`, `@modelcontextprotocol/sdk`, `zod`
- Produces:
  - `src/mcp.ts`: `createLdbgMcpServer(db: LdbgDatabase, opts?: { collectorUrl?: string | (() => string) }): McpServer`, `formatTraceDetailForMcp(...)`, `truncatePayloadForMcp(...)`, `runMcpStdioServer(opts?: { dbPath?: string; collectorUrl?: string | (() => string) }): Promise<void>`

- [x] **Step 1: Write failing tests in `tests/mcp.test.ts`**

Import from `../src/mcp.js` (`NodeNext` `.js` extension). Using `@modelcontextprotocol/sdk`'s `Client` and `InMemoryTransport.createLinkedPair()` against `createLdbgMcpServer(db)`:
1. `listTools()` returns all 16 tools with `readOnlyHint: true`.
2. Empty DB safety: query/list tools return empty arrays/zero counts cleanly; unknown IDs on `get_trace_detail`, `inspect_span`, `get_run_summary`, `compare_runs`, and `compare_traces` return `isError: true`.
3. `get_trace_detail` returns DFS-ordered span tree with `depth` + attached `events`, caps individual payload fields (`input`, `output`, `meta`, `error`, `data`) at `max_payload_chars` (default `8000`, custom `500`), and supports `include_payloads: false` (omitting `input`/`output`/`meta`/`data` while preserving `error`); `inspect_span` expands one span cleanly up to `max_payload_chars` (default `65536`) while bounding sibling/event previews at `min(max_payload_chars, 4000)`.
4. `tail_events` queries `order: 'desc'` and reverses to return the **newest `limit`** events in chronological ascending order filtered by minimum severity `level` (`warn` -> `warn` + `error`); `search_events` searches FTS5 `q` across `stdout`/`stderr`/`sdk` events; `search_spans`, `get_error_groups`, `get_run_summary`, `get_loop_bursts`, `search_by_source`, `compare_runs`, `compare_traces`, and `get_collector_status` (verifying `httpCollectorReachable: false` in `<=250ms` when offline and `true` against live `startServer`, plus trimming trailing slashes on `collectorUrl`) all return accurate structured JSON.

- [x] **Step 2: Run test to verify it fails**

Run: `node --no-warnings --import tsx --test tests/mcp.test.ts`
Expected: FAIL (cannot find module `../src/mcp.js`).

- [x] **Step 3: Implement `src/mcp.ts`**

Use the exact installed `@modelcontextprotocol/sdk/server/mcp.js` (`McpServer`) and `@modelcontextprotocol/sdk/server/stdio.js` (`StdioServerTransport`) signatures verified in Task 1. Implement:
- `truncatePayloadForMcp(val, maxChars)` and `formatTraceDetailForMcp(detail, opts)`: builds DFS-ordered span tree with cycle/orphan fallback, strips/caps fields cleanly with `... [mcp truncated N chars; pass max_payload_chars to expand]`.
- Register all 16 tools with `zod` input schemas and `annotations: { readOnlyHint: true, destructiveHint: false }`.
- `get_collector_status`: resolves `collectorUrl` safely (evaluating callback inside `try/catch`, falling back to `LDBG_URL` or `http://127.0.0.1:${LDBG_PORT || 4319}`, stripping trailing slashes) and probes `/v1/health` with `AbortSignal.timeout(250)`.
- `runMcpStdioServer`: opens DB via `openDatabase(dbPath)`, connects `StdioServerTransport`, listens once for `stdin` `end`/`close`, `transport.onclose`, `SIGINT`, and `SIGTERM`, removes listeners, ignores harmless `EPIPE`, closes `server` and calls `process.stdin.pause()` so Node exits naturally, and closes `db` in `finally`. Never writes to `process.stdout` or `console.log`.

- [x] **Step 4: Run test to verify it passes and commit**

Run: `node --no-warnings --import tsx --test tests/mcp.test.ts && pnpm build:core`
Expected: PASS and exit 0.
```bash
git add src/mcp.ts tests/mcp.test.ts
git commit -m "feat(mcp): implement stdio MCP server and 16 read-only debug tools"
```

---

### Task 3: CLI `ldbg mcp` Subcommand & Real Stdio Subprocess Test

**Files:**
- Modify: `src/cli.ts`, `tests/cli.test.ts`, `tests/mcp.test.ts`

**Interfaces:**
- Consumes: `src/mcp.ts` (`runMcpStdioServer`), `src/cli.ts` (`parseCliArgs`, `suppressSqliteExperimentalWarning`, `resolveDbPath`, `resolveCollectorTarget`, `main`)
- Produces: `ldbg mcp [--db PATH]` CLI command (including compiled `dist/src/cli.js mcp`)

- [x] **Step 1: Write failing tests in `tests/cli.test.ts` and `tests/mcp.test.ts`**

1. In `tests/cli.test.ts`: test `parseCliArgs(['mcp'])` -> `{ command: 'mcp' }`, `parseCliArgs(['mcp', '--db', '/tmp/a.db'])` -> `{ command: 'mcp', dbPath: '/tmp/a.db' }`, `parseCliArgs(['mcp', '--db='])` / `['mcp', '--db', '   ']` throw, and unknown option throws.
2. In `tests/mcp.test.ts`: add a real subprocess test spawning `src/cli.ts mcp` via `process.execPath` (`['--import', 'tsx', CLI_TS_PATH, 'mcp']`, intentionally omitting `--no-warnings`) using `StdioClientTransport` with an isolated temp `LDBG_HOME`, an ephemeral free `LDBG_PORT`, and explicit `env: { PATH: process.env.PATH ?? '', LDBG_HOME, LDBG_PORT: String(freePort) }`:
   - Cold-start non-existent `ldbg.db`: `listTools` returns all 16 tools, `list_projects` returns `{ projects: [] }`, and `get_collector_status` returns `httpCollectorReachable: false` with zero `ExperimentalWarning` or stdout handshake corruption.
   - Start an ephemeral `startServer` on `freePort` sharing `LDBG_DB_PATH` concurrently while `src/cli.ts mcp` is connected, ingest an error trace + loop burst + stdout event, call `get_recent_errors`, `get_error_groups`, `search_spans`, `get_trace_detail`, `inspect_span`, and `get_collector_status` (`httpCollectorReachable: true`) over stdio, verify results match, then close `StdioClientTransport` and assert child process exits cleanly (`code === 0`) within 2s.

- [x] **Step 2: Run tests to verify they fail**

Run: `node --no-warnings --import tsx --test tests/cli.test.ts tests/mcp.test.ts`
Expected: FAIL (`Unknown command: mcp`).

- [x] **Step 3: Wire `mcp [--db PATH]` into `src/cli.ts`**

Update `ParsedCliArgs` (`| { command: 'mcp'; dbPath?: string }`), `parseCliArgs()` (`mcp` case accepting `--db` / `--db=...` trimmed and rejecting empty strings, plus `--help`/`-h`), `printHelp()` (`ldbg mcp [--db PATH]`), and `main()` (`case 'mcp':` dynamically imports `./mcp.js` after `suppressSqliteExperimentalWarning()` and awaits `runMcpStdioServer({ dbPath: parsed.dbPath ?? resolveDbPath(), collectorUrl: () => resolveCollectorTarget().url })`).

- [x] **Step 4: Run tests, build, and commit**

Run: `pnpm build:core && node --no-warnings --import tsx --test tests/cli.test.ts tests/mcp.test.ts`
Expected: PASS and exit 0.
```bash
git add src/cli.ts tests/cli.test.ts tests/mcp.test.ts
git commit -m "feat(mcp): wire ldbg mcp CLI command and stdio subprocess test"
```

---

### Task 4: Documentation, Compiled Smoke Check & Full Verification

**Files:**
- Modify: `usage.md`, `ai-rules/LDBG_AGENTS.md`, `tests/e2e.test.ts`

**Interfaces:**
- Consumes: `ldbg mcp [--db PATH]`, compiled `dist/src/cli.js mcp`, 16 MCP tools from Task 2
- Produces: Ready-to-paste MCP client configuration, updated AI agent rule, compiled `dist/src/cli.js mcp` E2E verification

- [x] **Step 1: Update `usage.md` and `ai-rules/LDBG_AGENTS.md`**

In `usage.md`, add an **MCP Server (`ldbg mcp`)** section showing:
- Running `ldbg mcp [--db PATH]` over stdio (works even when the HTTP collector is stopped; shares `LDBG_HOME`/`LDBG_DB_PATH`).
- Copy-ready MCP client JSON config (`"command": "ldbg"`, `"args": ["mcp"]`, plus absolute `node /path/to/logger_debugger/dist/src/cli.js` alternative).
- Concise table of all 16 read-only tools.

In `ai-rules/LDBG_AGENTS.md`, add rule `5.` **inside** the existing quadruple-backtick ````markdown` fence instructing AI agents to query `ldbg`'s MCP tools (`get_error_groups`, `get_recent_errors`, `get_run_summary`, `get_loop_bursts`, `search_traces`, `search_spans`, `search_events`, `search_by_source`, `get_trace_detail`, `inspect_span`, `compare_runs`, `compare_traces`, `get_collector_status`) when investigating runtime bugs if the `ldbg` MCP server is connected.

- [x] **Step 2: Add compiled `dist/src/cli.js mcp` check in `tests/e2e.test.ts`**

Add a test in `tests/e2e.test.ts` spawning compiled `dist/src/cli.js mcp` (without `--no-warnings`) via `StdioClientTransport` against an isolated temp `LDBG_HOME`, asserting `initialize` + `listTools()` returns all 16 tools and exits cleanly on close.

- [x] **Step 3: Run full build and test suites**

Run:
```bash
pnpm build
pnpm test
python3 -m unittest discover -s tests/python -v
```
Expected: `pnpm build` exit 0, all Node tests (including `dist/src/cli.js mcp` handshake) PASS, all Python tests PASS (`OK`).

- [x] **Step 4: Commit documentation, plan, and E2E test updates**

```bash
git add usage.md ai-rules/LDBG_AGENTS.md tests/e2e.test.ts docs/superpowers/plans/2026-12-08-mcp-server.md
git commit -m "docs(mcp): document ldbg mcp configuration, 16 tools, and compiled E2E test"
```
