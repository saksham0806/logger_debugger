# Phase 2 MCP Server (`ldbg mcp`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `ldbg mcp`, a local stdio MCP server exposing 12 read-only debugging tools directly over `ldbg`'s SQLite database so AI coding assistants can inspect errors, trace trees, RAG/ML payloads, tight loops, source-line hotspots, and run-to-run regressions even when the HTTP collector is stopped.

**Architecture:** `src/mcp.ts` wraps `McpServer` and `StdioServerTransport` from `@modelcontextprotocol/sdk` around `openDatabase()` (`src/db.ts`), adding targeted read queries in `src/db.ts` (`getRecentErrors`, `getSpanDetail`, `getRunSummary`, `getLoopBursts`, `searchBySource`, `compareRuns`, plus `minLevel` and `order` on `queryEvents`) alongside DFS span tree formatting and context-window payload truncation in `src/mcp.ts`. `src/cli.ts` wires `ldbg mcp [--db PATH]` after warning suppression so stdout carries strictly JSON-RPC frames.

**Tech Stack:** Node.js v22.23.5 (`node:sqlite`, `node:test`), TypeScript, `@modelcontextprotocol/sdk`, `zod`, pnpm.

**Spec:** [2026-12-07-personal-debugger-assistant-design.md](file:///run/media/saksham/Saksham/Code/Projects/logger_debugger/docs/superpowers/specs/2026-12-07-personal-debugger-assistant-design.md) (Section 5: Phase 2 Readiness — MCP Server, expanded with additional read-only schema queries)

## Global Constraints

- Target runtime: Node.js `v22.23.5`, `pnpm 12.26.0`, TypeScript `5.8.3` (`NodeNext` ESM relative `.js` imports).
- Direct DB access: `ldbg mcp` imports `src/db.ts` (`openDatabase`) directly so it works whether the HTTP collector is running or stopped (SQLite WAL + `busy_timeout = 5000`).
- Read-only MCP surface: all 12 tools (`list_projects`, `list_runs`, `get_recent_errors`, `search_traces`, `get_trace_detail`, `tail_events`, `search_events`, `inspect_span`, `get_run_summary`, `get_loop_bursts`, `search_by_source`, `compare_runs`) are strictly read-only (`readOnlyHint: true`)—no mutating/delete/replay tools.
- Stdio framing hygiene: `ldbg mcp` must emit zero non-JSON-RPC bytes on `stdout` (suppress Node's `SQLite` `ExperimentalWarning`, never call `console.log`).
- DB path resolution: `--db PATH` -> `LDBG_DB_PATH` -> `LDBG_HOME/ldbg.db` -> `~/.local/share/ldbg/ldbg.db`.
- Context-window safety: `get_trace_detail` defaults `max_payload_chars` to `8000` (max `262144`) and supports `include_payloads: false`; `inspect_span` defaults `max_payload_chars` to `65536` (max `262144`); `search_events`, `tail_events`, `search_by_source`, and `get_loop_bursts` bound returned `data`/`input`/`output` fields (default `4000` chars).

## Review Focus

- **Non-JSON-RPC stdout leakage on `ldbg mcp`:** Any stray `console.log`, `ExperimentalWarning`, or CLI banner written to `stdout` breaks MCP client handshakes. (Pinned by real `StdioClientTransport` subprocess test in Task 3)
- **Context-window explosion on large RAG/ML traces & event logs:** Traces with multiple 256 KB spans or large log payloads must be bounded cleanly by `max_payload_chars`, while `inspect_span` lets AI expand a single span on demand. (Pinned in Task 2)
- **Cold-start empty DB and concurrent collector WAL writes:** Booting `ldbg mcp` when `ldbg.db` does not exist yet or while `ldbg start --bg` is actively ingesting must not fail with `SQLITE_CANTOPEN` or `SQLITE_BUSY`. (Pinned in Tasks 2 & 3)
- **Missing IDs & SQL `LIKE` wildcard injection in source queries:** Unknown `trace_id`, `span_id`, `run_id`, or `base_run_id`/`target_run_id` must return clean `isError: true` MCP tool results without crashing, and `search_by_source(file)` containing `%` or `_` (e.g. `my_rag_module.py`) must escape SQL `LIKE` wildcards (`ESCAPE '\'`). (Pinned in Tasks 1 & 2)
- **Clean shutdown on stdio close or signal:** Closing the client transport (`stdin` EOF) or sending `SIGTERM` must close `db` and exit `ldbg mcp` cleanly without orphaned processes. (Pinned in Task 3)

---

### File Structure Map

- `package.json`: Add `@modelcontextprotocol/sdk` and `zod` runtime dependencies.
- `src/types.ts`: Add `minLevel?` / `order?` to `QueryFilters` and define `RecentErrorItem`, `SpanDetailResult`, `RunSummaryResult`, `LoopBurstsResult`, `SourceSearchResult`, `RunComparisonResult`.
- `src/db.ts`: Add `idx_events_span_id`, `minLevel`/`order` support in `queryEvents()`, and add `getRecentErrors`, `getSpanDetail`, `getRunSummary`, `getLoopBursts`, `searchBySource`, `compareRuns` to `LdbgDatabase`.
- `src/mcp.ts`: Implement `createLdbgMcpServer()`, payload-bounded + DFS trace formatters, and `runMcpStdioServer()`.
- `src/cli.ts`: Add `mcp [--db PATH]` command parsing, help text, and `main()` dispatch.
- `tests/db.test.ts`, `tests/cli.test.ts`, `tests/mcp.test.ts`: DB query tests, CLI arg tests, in-memory MCP tests for all 12 tools, and real `src/cli.ts mcp` stdio subprocess test.
- `usage.md`, `ai-rules/LDBG_AGENTS.md`: Document `ldbg mcp` client configuration and all 12 tools.

---

### Task 1: Dependencies, Query Filters & Read-Only DB Methods (`src/types.ts`, `src/db.ts`)

**Files:**
- Modify: `package.json`, `src/types.ts`, `src/db.ts`
- Test: `tests/db.test.ts`

**Interfaces:**
- Consumes: `src/types.ts`, `src/db.ts` (`openDatabase`, `LdbgDatabase`)
- Produces:
  - `src/types.ts`: `QueryFilters` with `minLevel?: EventLevel` & `order?: 'asc' | 'desc'`, plus `RecentErrorItem`, `SpanDetailResult`, `RunSummaryResult`, `LoopBurstsResult`, `SourceSearchResult`, `RunComparisonResult`
  - `src/db.ts`: `getRecentErrors`, `getSpanDetail`, `getRunSummary`, `getLoopBursts`, `searchBySource`, `compareRuns` on `LdbgDatabase`

- [ ] **Step 1: Install MCP SDK and Zod**

Run `pnpm add @modelcontextprotocol/sdk zod` (inspect installed `node_modules/@modelcontextprotocol/sdk` `.d.ts` files to verify exact `McpServer` and `StdioServerTransport` signatures before Task 2).

- [ ] **Step 2: Write failing tests in `tests/db.test.ts`**

Add tests covering:
1. `queryEvents` supports `minLevel: 'warn'` (returns `warn` + `error`) and `order: 'asc' | 'desc'`, while keeping `level` exact.
2. `getRecentErrors` returns unified newest-first failed cross-process traces (enriched with failing span `sourceFile:sourceLine` + `gitCommit`) and standalone `level: 'error'` events (`traceId: null`), and filters cleanly by `runId` (including participating backend spans).
3. `getSpanDetail(spanId)` returns `{ trace, span, childSpans, events }` (and `null` when missing).
4. `getRunSummary(runId)` returns run metadata, trace counts (`total`, `ok`, `error`, `running`, `loopDetected`), event counts by level, slowest spans, top errors, and loop bursts (and `null` when missing).
5. `getLoopBursts` returns collapsed loop traces (`loopDetected` / `burstCount > 1`) and burst events (`burstCount > 1`) ordered by `burstCount DESC`.
6. `searchBySource` matches `file` substrings cleanly while escaping SQL `LIKE` underscores (`my_rag_module.py` does NOT match `myXragXmodule.py`) and filters by optional `line` / `lineWindow`.
7. `compareRuns(baseRunId, targetRunId)` compares git state, error rate delta, per-`(kind, name)` latency/error changes, `newErrors`, and `resolvedErrors` (and `null` if either run is missing).

- [ ] **Step 3: Run test to verify it fails**

Run: `node --no-warnings --import tsx --test tests/db.test.ts`
Expected: FAIL (`db.getRecentErrors is not a function`).

- [ ] **Step 4: Implement new types and DB methods in `src/types.ts` and `src/db.ts`**

Add the types to `src/types.ts`. In `src/db.ts`:
- Add `CREATE INDEX IF NOT EXISTS idx_events_span_id ON events(span_id);` to `SCHEMA_SQL`.
- Update `queryEvents` with `minLevel` and `order` (`ASC` vs default `DESC`).
- Implement `getRecentErrors`, `getSpanDetail`, `getRunSummary`, `getLoopBursts`, `searchBySource` (escaping `\`, `%`, `_` with `LIKE ... ESCAPE '\'`), and `compareRuns` (using cross-process trace matching `traces.run_id = ? OR EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = traces.trace_id AND s.run_id = ?)`).

- [ ] **Step 5: Run tests, build, and commit**

Run: `node --no-warnings --import tsx --test tests/db.test.ts && pnpm build:core`
Expected: PASS and exit 0.
```bash
git add package.json pnpm-lock.yaml src/types.ts src/db.ts tests/db.test.ts
git commit -m "feat(mcp): add deps and read-only MCP query methods in db"
```

---

### Task 2: MCP Server & 12 Read-Only Tools (`src/mcp.ts`)

**Files:**
- Create: `src/mcp.ts`
- Test: `tests/mcp.test.ts`

**Interfaces:**
- Consumes: `src/db.ts` (`openDatabase`, `LdbgDatabase`), `src/types.ts`, `@modelcontextprotocol/sdk`, `zod`
- Produces:
  - `src/mcp.ts`: `createLdbgMcpServer(db: LdbgDatabase): McpServer`, `formatTraceDetailForMcp(...)`, `truncatePayloadForMcp(...)`, `runMcpStdioServer(opts?: { dbPath?: string }): Promise<void>`

- [ ] **Step 1: Write failing tests in `tests/mcp.test.ts`**

Using `@modelcontextprotocol/sdk`'s `Client` and `InMemoryTransport.createLinkedPair()` against `createLdbgMcpServer(db)`:
1. `listTools()` returns all 12 tools (`list_projects`, `list_runs`, `get_recent_errors`, `search_traces`, `get_trace_detail`, `tail_events`, `search_events`, `inspect_span`, `get_run_summary`, `get_loop_bursts`, `search_by_source`, `compare_runs`) with `readOnlyHint: true`.
2. Empty DB safety: `list_projects`, `list_runs`, `get_recent_errors`, `search_traces`, `tail_events`, `search_events`, `get_loop_bursts`, `search_by_source` return empty results without throwing; unknown IDs on `get_trace_detail`, `inspect_span`, `get_run_summary`, and `compare_runs` return `isError: true`.
3. `get_trace_detail` returns DFS-ordered span tree with `depth`, truncates 20 KB span fields cleanly at `max_payload_chars` (default `8000`, custom `500`), and supports `include_payloads: false`; `inspect_span` expands a single span cleanly up to `max_payload_chars` (default `65536`).
4. `tail_events` uses minimum severity `level` (`warn` -> `warn` + `error`) in chronological order; `search_events` searches FTS5 `q` across `stdout`/`stderr`/`sdk` events; `get_run_summary`, `get_loop_bursts`, `search_by_source`, and `compare_runs` return accurate structured JSON results.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --no-warnings --import tsx --test tests/mcp.test.ts`
Expected: FAIL (`../src/mcp.ts` not found).

- [ ] **Step 3: Implement `src/mcp.ts`**

Inspect installed `node_modules/@modelcontextprotocol/sdk` types first to match exact `McpServer` (`registerTool` / `tool` with `annotations: { readOnlyHint: true, destructiveHint: false }`) and `StdioServerTransport` signatures. Implement:
- `truncatePayloadForMcp` / `formatTraceDetailForMcp`: builds DFS-ordered span tree (sorting siblings by `startedAt`, with cycle/orphan fallback), strips or caps serialized payload fields beyond `maxPayloadChars` with `... [mcp truncated N chars; pass max_payload_chars to expand]`.
- Register all 12 tools with clear descriptions and `zod` input schemas, clamping `limit` (`1..200`).
- `runMcpStdioServer({ dbPath })`: opens DB via `openDatabase(dbPath)`, connects `StdioServerTransport`, shuts down cleanly on `stdin` `end`/`close` or `SIGINT`/`SIGTERM`, calling `server.close()` and `db.close()` in `finally`. Never writes to `process.stdout` or `console.log`.

- [ ] **Step 4: Run test to verify it passes and commit**

Run: `node --no-warnings --import tsx --test tests/mcp.test.ts && pnpm build:core`
Expected: PASS and exit 0.
```bash
git add src/mcp.ts tests/mcp.test.ts
git commit -m "feat(mcp): implement stdio MCP server and 12 read-only debug tools"
```

---

### Task 3: CLI `ldbg mcp` Subcommand & Real Stdio Subprocess Test

**Files:**
- Modify: `src/cli.ts`, `tests/cli.test.ts`, `tests/mcp.test.ts`

**Interfaces:**
- Consumes: `src/mcp.ts` (`runMcpStdioServer`), `src/cli.ts` (`parseCliArgs`, `suppressSqliteExperimentalWarning`, `resolveDbPath`, `main`)
- Produces: `ldbg mcp [--db PATH]` CLI command (including compiled `dist/src/cli.js mcp`)

- [ ] **Step 1: Write failing tests in `tests/cli.test.ts` and `tests/mcp.test.ts`**

1. In `tests/cli.test.ts`: test `parseCliArgs(['mcp'])` -> `{ command: 'mcp' }`, `parseCliArgs(['mcp', '--db', '/tmp/a.db'])` -> `{ command: 'mcp', dbPath: '/tmp/a.db' }`, and unknown option throws.
2. In `tests/mcp.test.ts`: add a real subprocess test spawning `src/cli.ts mcp` via `process.execPath` (`['--import', 'tsx', CLI_TS_PATH, 'mcp']`, intentionally omitting `--no-warnings` so `cli.ts`'s own warning suppression is exercised) using `@modelcontextprotocol/sdk`'s `Client` and `StdioClientTransport` in an isolated temp `LDBG_HOME`:
   - Connect on a cold-start non-existent `ldbg.db` -> `listTools` returns all 12 tools and `list_projects` returns `[]` with zero `ExperimentalWarning` or stdout handshake corruption.
   - Start an ephemeral `startServer` writing to the SAME `LDBG_DB_PATH` concurrently while `src/cli.ts mcp` is connected, ingest an error trace + loop burst + stdout event, call `get_recent_errors`, `get_trace_detail`, `inspect_span`, and `get_loop_bursts` over stdio, verify results match, then close `StdioClientTransport` and assert child exits cleanly within 2s.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --no-warnings --import tsx --test tests/cli.test.ts tests/mcp.test.ts`
Expected: FAIL (`Unknown command: mcp`).

- [ ] **Step 3: Wire `mcp [--db PATH]` into `src/cli.ts`**

Update `ParsedCliArgs` (`| { command: 'mcp'; dbPath?: string }`), `parseCliArgs()` (`mcp` case accepting `--db` / `--db=...` and `--help`/`-h`), `printHelp()` (`ldbg mcp [--db PATH]`), and `main()` (`case 'mcp':` dynamically imports `./mcp.js` after `suppressSqliteExperimentalWarning()` and awaits `runMcpStdioServer({ dbPath: parsed.dbPath ?? resolveDbPath() })`).

- [ ] **Step 4: Run tests, build, and commit**

Run: `pnpm build:core && node --no-warnings --import tsx --test tests/cli.test.ts tests/mcp.test.ts`
Expected: PASS and exit 0.
```bash
git add src/cli.ts tests/cli.test.ts tests/mcp.test.ts
git commit -m "feat(mcp): wire ldbg mcp CLI command and stdio subprocess test"
```

---

### Task 4: Documentation & Full Verification

**Files:**
- Modify: `usage.md`, `ai-rules/LDBG_AGENTS.md`

**Interfaces:**
- Consumes: `ldbg mcp [--db PATH]`, 12 MCP tools from Task 2
- Produces: Ready-to-paste MCP client configuration and updated documentation

- [ ] **Step 1: Update `usage.md` and `ai-rules/LDBG_AGENTS.md`**

In `usage.md`, add an **MCP Server (`ldbg mcp`)** section showing:
- Running `ldbg mcp [--db PATH]` over stdio (works even when the HTTP collector is stopped; shares `LDBG_HOME`/`LDBG_DB_PATH`).
- Copy-ready MCP client JSON config (`"command": "ldbg"`, `"args": ["mcp"]`, plus absolute `node /path/to/logger_debugger/dist/src/cli.js` alternative).
- Concise table of all 12 read-only tools (`list_projects`, `list_runs`, `get_recent_errors`, `search_traces`, `get_trace_detail`, `tail_events`, `search_events`, `inspect_span`, `get_run_summary`, `get_loop_bursts`, `search_by_source`, `compare_runs`).

In `ai-rules/LDBG_AGENTS.md`, add a short bullet instructing AI agents to query `ldbg`'s MCP tools (`get_recent_errors`, `get_run_summary`, `get_loop_bursts`, `search_traces`, `search_events`, `search_by_source`, `get_trace_detail`, `inspect_span`, `compare_runs`) when investigating runtime bugs if the `ldbg` MCP server is connected.

- [ ] **Step 2: Run full build, compiled `dist/src/cli.js mcp` check, and all test suites**

Run `pnpm build`, verify compiled `dist/src/cli.js mcp` passes MCP `initialize` + `listTools` over `StdioClientTransport`, and run:
```bash
pnpm test
python3 -m unittest discover -s tests/python -v
```
Expected: `pnpm build` exit 0, compiled `dist/src/cli.js mcp` passes handshake, all Node tests PASS, all Python tests PASS (`OK`).

- [ ] **Step 3: Commit documentation updates**

```bash
git add usage.md ai-rules/LDBG_AGENTS.md
git commit -m "docs(mcp): document ldbg mcp configuration and 12 tools"
```
