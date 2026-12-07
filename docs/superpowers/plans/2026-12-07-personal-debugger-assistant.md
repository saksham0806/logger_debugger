# Personal Debugger Assistant (`ldbg`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `ldbg`, a local-only personal debugger assistant providing zero-code CLI stdout wrapping, 1-file Python/TS helpers, correlated trace/RAG payload inspection in a compact Web UI, and an MCP-ready SQLite store.

**Architecture:** A single Node 22 + TypeScript server/CLI (`src/`) stores ingested runs, traces, spans, and events in SQLite (`node:sqlite` WAL + FTS5) and serves both an SSE-backed REST API and compiled Vite/React Web UI (`web/` -> `dist/web/`) on `127.0.0.1:4319`. Zero-dependency single-file helpers (`helpers/python/ldbg.py` and `helpers/ts/ldbg.ts`) plus `ldbg run` capture git metadata, source `file:line`, summarized ML/RAG payloads, and W3C `traceparent` headers.

**Tech Stack:** Node.js v22.23.5 (`node:sqlite`, `node:http`, `node:test`), TypeScript, pnpm, React + Vite (`web/`), Python 3.14 stdlib (`helpers/python/ldbg.py`, `unittest`).

**Spec:** [2026-12-07-personal-debugger-assistant-design.md](file:///run/media/saksham/Saksham/Code/Projects/logger_debugger/docs/superpowers/specs/2026-12-07-personal-debugger-assistant-design.md)

## Global Constraints

- Target runtime verified locally: Node.js `v22.23.5`, `pnpm 12.26.0`, Python `3.14.10`, `uv 0.13.13`.
- Collector binds strictly to `127.0.0.1` (default port `4319`, env `LDBG_PORT`), no auth, localhost permissive CORS.
- SQLite DB at `~/.local/share/ldbg/ldbg.db` (overridable via `LDBG_DB_PATH` or `LDBG_HOME`), WAL mode, `PRAGMA synchronous = NORMAL`, 7-day (`LDBG_RETENTION_DAYS`) and 500 MB (`LDBG_MAX_DB_MB`) rolling retention.
- Zero runtime npm dependencies in the collector/CLI server (built-in `node:*` modules only; React/Vite used only to build `dist/web/`); zero third-party dependencies in `helpers/python/ldbg.py` (stdlib only) and `helpers/ts/ldbg.ts`.
- Helpers must never hang or crash user apps when the collector is offline (bounded queues, <=500ms HTTP timeouts, silent drop on failure).
- Payload limits: dense vectors/arrays >32 numeric items and duck-typed tensors/dataframes summarized; strings capped at 256 KB (`262144` bytes/chars); arrays capped at 50 items; object nesting capped at depth 8; sensitive keys/tokens masked as `[REDACTED]`.
- Browser `fetch` injects `traceparent` only (never `x-ldbg-trace-id`) and only for same-origin, loopback (`localhost`/`127.0.0.1`, excluding `LDBG_URL`), and explicit `propagateOrigins`.

## Review Focus

- **Non-JSON / circular / NaN payloads in helpers and sanitizer:** Circular objects, `NaN`/`Infinity`, `BigInt`, `bytes`, or custom Python objects must serialize safely to `[Circular]`, `null`/`"NaN"`, or string summaries without throwing or dropping the trace. (Tested in Tasks 1, 6, 7)
- **Offline or hung collector resilience in Python/TS helpers:** When `LDBG_URL` refuses connections or times out, `init()`, `step()`, `log()`, `error()`, and process exit `flush()` must return quickly without raising exceptions. (Tested in Tasks 6, 7)
- **CORS-safe browser `fetch` scoping & malformed `traceparent` headers:** Third-party URLs (`https://api.openai.com/...`) must not receive `traceparent` unless explicitly configured, and malformed incoming `traceparent` headers on server middleware must fall back to a new trace ID instead of crashing requests. (Tested in Tasks 6, 7)
- **Split-chunk stdout/stderr tracebacks in `ldbg run`:** Multi-line Python/Node stack traces arriving across arbitrary stream buffer boundaries must fold into one `error` event with extracted `source_file` and `source_line`. (Tested in Task 4)
- **Out-of-order cross-process span arrival & FTS5 query punctuation:** Child spans arriving before/after parent updates must preserve `error` trace status and backfill `git_*` metadata, while search queries containing `-`, `:`, or unmatched `"` must not fail with FTS5 syntax errors. (Tested in Task 2)

---

### File Structure Map

- `package.json`, `tsconfig.json`, `.gitignore`: Root TS/Node package, `ldbg` bin entry (`dist/src/cli.js`), scripts.
- `src/types.ts`: Wire & DB interfaces (`RunRecord`, `TraceRecord`, `SpanRecord`, `EventRecord`, `IngestPayload`, `FinishRunPayload`, `QueryFilters`, `StreamDelta`).
- `src/sanitize.ts`: Recursive value sanitizer, numeric vector summarization, secret redaction, batch sanitizer.
- `src/db.ts`: `LdbgDatabase` wrapping `node:sqlite` (schema, FTS5, ingest transaction, cross-run backfill, burst collapsing, `finishRun` auto-`cli` wrap, retention pruning, MCP-ready read queries).
- `src/server.ts`: `createServer()` HTTP ingest/query/SSE router and static `dist/web/` file server.
- `src/git.ts`: `detectProjectContext()` extracting project name, repo root, branch, commit, dirty flag.
- `src/runner.ts`: `ldbg run` child process wrapper, ANSI stripping, JSON-line parsing, chunk-safe Python/Node traceback folding.
- `src/cli.ts`: `ldbg` CLI (`start`, `stop`, `status`, `run`, `tail`, `clear`), warning suppression for `node:sqlite`, PID management.
- `helpers/python/ldbg.py`, `helpers/python/pyproject.toml`: Single-file stdlib Python helper + ASGI middleware.
- `helpers/ts/ldbg.ts`, `helpers/ts/package.json`: Single-file Browser/Node helper + `fetch` wrapper + Node HTTP middleware.
- `web/`: Vite + React SPA (`index.html`, `vite.config.ts`, `src/App.tsx`, `src/TraceWaterfall.tsx`, `src/PayloadInspector.tsx`, `src/ConsoleView.tsx`, `src/api.ts`, `src/styles.css`).
- `ai-rules/LDBG_AGENTS.md`: Copyable agent rule snippet.

---

### Task 1: Project Scaffold, Shared Types & Sanitizer

**Files:**
- Create: `.gitignore`, `package.json`, `tsconfig.json`, `src/types.ts`, `src/sanitize.ts`
- Test: `tests/sanitize.test.ts`

**Interfaces:**
- Consumes: none
- Produces:
  - `src/types.ts`: `RunRecord`, `TraceRecord`, `SpanRecord`, `EventRecord`, `IngestPayload`, `FinishRunPayload`, `TraceDetail`, `QueryFilters`, `StreamDelta`, `ProjectSummary`, `HealthInfo`
  - `src/sanitize.ts`: `sanitizeValue(value: unknown, opts?: { maxStringChars?: number; maxArrayItems?: number; maxDepth?: number }): unknown`, `redactText(text: string): string`, `sanitizeIngestBatch(payload: IngestPayload): IngestPayload`

- [ ] **Step 1: Initialize git repo and scaffold root config files**

Initialize git if `.git` does not exist, create `.gitignore` (ignore `node_modules/`, `dist/`, `.vite/`, `*.db*`), `package.json` (`"type": "module"`, `"bin": { "ldbg": "./dist/src/cli.js" }`, scripts: `"build": "tsc && tsc --noEmit -p web/tsconfig.json && vite build --config web/vite.config.ts"` once Task 8 adds `web/`, or `"build:core": "tsc"`, `"test": "node --no-warnings --import tsx --test tests/*.test.ts"`, devDependencies: `typescript`, `tsx`, `@types/node`, `vite`, `react`, `react-dom`, `@types/react`, `@types/react-dom`, `@vitejs/plugin-react`), and `tsconfig.json` (`"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, `"target": "ES2023"`, `"strict": true`, `"outDir": "dist"`, `"rootDir": "."`, `"include": ["src/**/*.ts", "helpers/ts/**/*.ts"]`). Install dependencies with `pnpm install`.

- [ ] **Step 2: Create `src/types.ts` with exact wire and DB types**

Define `RunRecord` (`id`, `project`, `rootDir`, `gitBranch`, `gitCommit`, `gitDirty`, `runtime: 'cli'|'python'|'node'|'browser'`, `startedAt`, `endedAt?`, `exitCode?`), `TraceRecord`, `SpanRecord` (`kind: 'browser'|'http'|'rag'|'llm'|'ml'|'fn'|'cli'`, `status: 'running'|'ok'|'error'`, `sourceFile?`, `sourceLine?`, `input?`, `output?`, `meta?`, `error?`), `EventRecord` (`level: 'debug'|'info'|'warn'|'error'`, `source: 'sdk'|'stdout'|'stderr'|'browser_console'|'unhandled_error'`), `IngestPayload`, `FinishRunPayload`, `QueryFilters`, `TraceDetail`, `ProjectSummary`, `HealthInfo`, and `StreamDelta`.

- [ ] **Step 3: Write failing tests in `tests/sanitize.test.ts`**

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeValue, sanitizeIngestBatch } from '../src/sanitize.ts';

test('summarizes numeric arrays longer than 32 elements', () => {
  const vec = Array.from({ length: 1536 }, (_, i) => i * 0.5);
  const out = sanitizeValue(vec) as Record<string, unknown>;
  assert.equal(out.__ldbg, 'vector');
  assert.equal(out.len, 1536);
  assert.equal(out.min, 0);
  assert.equal(out.max, 1535 * 0.5);
  assert.deepEqual(out.sample, [0, 0.5, 1, 1.5, 2, 2.5]);
});

test('truncates strings above 256KB and preserves smaller RAG chunks', () => {
  const big = 'a'.repeat(262_144 + 100);
  const out = sanitizeValue(big) as string;
  assert.ok(out.startsWith('a'.repeat(100)));
  assert.match(out, /\[truncated 100 chars\]$/);
});

test('redacts secret keys and bearer/sk tokens', () => {
  const out = sanitizeIngestBatch({
    events: [{
      runId: 'r1', project: 'p1', level: 'info', source: 'sdk',
      message: 'Auth Bearer secret-jwt-123 and key sk-proj-abcdef123456',
      data: { authorization: 'Bearer xyz', apiKey: '12345', safe: 'ok' },
      createdAt: 1000,
    }],
  });
  const ev = out.events![0];
  assert.equal((ev.data as Record<string, unknown>).authorization, '[REDACTED]');
  assert.equal((ev.data as Record<string, unknown>).apiKey, '[REDACTED]');
  assert.equal((ev.data as Record<string, unknown>).safe, 'ok');
  assert.ok(!ev.message.includes('secret-jwt-123'));
  assert.ok(!ev.message.includes('sk-proj-abcdef123456'));
});

test('handles circular refs, NaN, Infinity, BigInt, and depth > 8 safely', () => {
  const a: Record<string, unknown> = { num: Number.NaN, inf: Infinity, big: 42n };
  a.self = a;
  let deep: Record<string, unknown> = { leaf: 'v' };
  for (let i = 0; i < 12; i++) deep = { nested: deep };
  const out = sanitizeValue({ a, deep }) as Record<string, Record<string, unknown>>;
  assert.equal(out.a.self, '[Circular]');
  assert.equal(out.a.num, 'NaN');
  assert.equal(out.a.inf, 'Infinity');
  assert.equal(out.a.big, '42');
  assert.ok(JSON.stringify(out).includes('[MaxDepth]'));
});
```

- [ ] **Step 4: Run test to verify it fails**

Run: `node --no-warnings --import tsx --test tests/sanitize.test.ts`
Expected: FAIL (cannot find `../src/sanitize.ts`).

- [ ] **Step 5: Implement `src/sanitize.ts`**

Implement `redactText`, `sanitizeValue` (with `WeakSet` cycle tracking, `ArrayBuffer.isView` + `number[]` >32 summarization, non-finite number/BigInt/Error conversion, key regex `/authorization|cookie|set-cookie|api[_-]?key|apikey|secret|token|password|credential/i`, 50-item array cap with `... (+N more)`, 262,144-char string cap, max depth 8 -> `'[MaxDepth]'`), and `sanitizeIngestBatch`.

- [ ] **Step 6: Run test to verify it passes and commit**

Run: `node --no-warnings --import tsx --test tests/sanitize.test.ts`
Expected: PASS (4/4 tests).
```bash
git add .gitignore package.json pnpm-lock.yaml tsconfig.json src/types.ts src/sanitize.ts tests/sanitize.test.ts
git commit -m "feat: scaffold project, wire types, and payload sanitizer"
```

---

### Task 2: SQLite Store, FTS5 Search, Burst Collapsing & Retention (`src/db.ts`)

**Files:**
- Create: `src/db.ts`
- Test: `tests/db.test.ts`

**Interfaces:**
- Consumes: `src/types.ts`, `src/sanitize.ts`
- Produces: `openDatabase(dbPath?: string): LdbgDatabase` with methods:
  - `ingest(batch: IngestPayload): { traceIds: string[]; deltas: StreamDelta[] }`
  - `finishRun(runId: string, payload: FinishRunPayload): { synthesizedTraceId: string | null }`
  - `listProjects(): ProjectSummary[]`
  - `listRuns(project?: string, limit?: number): RunRecord[]`
  - `queryTraces(filters: QueryFilters): TraceRecord[]`
  - `getTraceDetail(traceId: string): TraceDetail | null`
  - `queryEvents(filters: QueryFilters): EventRecord[]`
  - `clearData(target: { project?: string; runId?: string; all?: boolean }): void`
  - `pruneRetention(maxAgeDays?: number, maxDbBytes?: number): { deletedTraces: number; deletedEvents: number }`
  - `getHealth(): HealthInfo`
  - `close(): void`

- [ ] **Step 1: Write failing tests in `tests/db.test.ts`**

Test:
1. `ingest` creates `runs`, `traces`, `spans`, `events` in temp SQLite DB, backfills `gitBranch`/`gitCommit`/`gitDirty` onto a browser-initiated trace when a backend span arrives later, and never downgrades trace `status` from `'error'` back to `'ok'` when another `'ok'` span arrives out of order.
2. `queryTraces({ runId: backendRunId })` returns browser-initiated traces that contain a child span from `backendRunId`.
3. `queryTraces({ q })` and `queryEvents({ q })` work safely with FTS5 special characters (`routes.py:48`, `foo-bar`, unmatched `"`).
4. Burst collapsing: ingesting 15 identical `(project, runId, name, status, errorMsg)` traces/events within 2 seconds creates 1 row with `burstCount >= 11` and `loopDetected = true` instead of 15 separate rows.
5. `finishRun` on a `cli` run with zero SDK traces synthesizes one completed `cli` trace (`script: <name>`) attaching that run's events; `finishRun` on a `cli` run that emitted SDK traces does NOT synthesize a `cli` trace.
6. `pruneRetention(7, maxBytes)` deletes entries older than 7 days and trims oldest completed runs when exceeding size threshold.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --no-warnings --import tsx --test tests/db.test.ts`
Expected: FAIL (`../src/db.ts` not found).

- [ ] **Step 3: Implement `src/db.ts`**

Use `DatabaseSync` from `node:sqlite` (`WAL`, `synchronous = NORMAL`). Create `runs`, `traces`, `spans`, `events`, `events_fts`, `spans_fts`, plus indexes on `project`, `run_id`, `trace_id`, `started_at`. Wrap `q` tokens safely for FTS5 by quoting double-quoted literals (`'"' + term.replace(/"/g, '""') + '"'`) joined by `AND`. Track recent burst signatures in an in-memory `Map<string, { id: string; lastTs: number; count: number }>` (2000ms window, threshold `> 10` updates existing row's `burst_count` and `loop_detected = 1`). Implement `finishRun` transaction checking `SELECT COUNT(*) FROM traces WHERE run_id = ?`.

- [ ] **Step 4: Run test to verify it passes and commit**

Run: `node --no-warnings --import tsx --test tests/db.test.ts`
Expected: PASS.
```bash
git add src/db.ts tests/db.test.ts
git commit -m "feat: add SQLite WAL/FTS5 store, burst guard, and retention"
```

---

### Task 3: Local HTTP Collector & SSE Stream Server (`src/server.ts`)

**Files:**
- Create: `src/server.ts`
- Test: `tests/server.test.ts`

**Interfaces:**
- Consumes: `src/db.ts`, `src/sanitize.ts`, `src/types.ts`
- Produces: `startServer(opts: { db: LdbgDatabase; port?: number; host?: string; webDistDir?: string; retentionIntervalMs?: number }): Promise<{ server: http.Server; port: number; url: string; close: () => Promise<void> }>`

- [ ] **Step 1: Write failing tests in `tests/server.test.ts`**

Test against ephemeral port `0`:
1. `OPTIONS /v1/ingest` returns `204` with CORS headers allowing `Content-Type, traceparent, x-ldbg-trace-id`.
2. `POST /v1/ingest` persists sanitized trace+span+event and `GET /v1/traces/:traceId` returns the assembled `TraceDetail`; `GET /v1/projects` and `GET /v1/runs` reflect it.
3. `GET /v1/stream?project=app-a` receives SSE `data:` frame when `POST /v1/ingest` writes an event for `app-a` and ignores events for `app-b`.
4. `POST /v1/runs/:runId/finish` and `POST /v1/clear` work end-to-end.
5. `GET /../../etc/passwd` never escapes `webDistDir` (returns 403/404).

- [ ] **Step 2: Run test to verify it fails**

Run: `node --no-warnings --import tsx --test tests/server.test.ts`
Expected: FAIL (`../src/server.ts` not found).

- [ ] **Step 3: Implement `src/server.ts`**

Bind strictly to `opts.host ?? '127.0.0.1'` (`opts.port ?? 4319`). Parse JSON bodies (cap max body size at e.g. 4 MB with `413` on abuse), call `sanitizeIngestBatch`, call `db.ingest`, broadcast `StreamDelta`s to matching `GET /v1/stream` SSE connections (send `: keepalive\n\n` every 20s `unref()`ed), serve static files from `webDistDir` using resolved path containment check (`resolved.startsWith(root + path.sep)`). Run periodic `db.pruneRetention()` via `unref()`ed timer.

- [ ] **Step 4: Run test to verify it passes and commit**

Run: `node --no-warnings --import tsx --test tests/server.test.ts`
Expected: PASS.
```bash
git add src/server.ts tests/server.test.ts
git commit -m "feat: add HTTP collector, query API, and SSE stream server"
```

---

### Task 4: Git Context Helper & `ldbg run` Process Wrapper (`src/git.ts`, `src/runner.ts`)

**Files:**
- Create: `src/git.ts`, `src/runner.ts`
- Test: `tests/runner.test.ts`

**Interfaces:**
- Consumes: `src/types.ts`
- Produces:
  - `src/git.ts`: `detectProjectContext(cwd: string, explicitProject?: string): { project: string; rootDir: string; gitBranch: string | null; gitCommit: string | null; gitDirty: boolean }`
  - `src/runner.ts`: `stripAnsi(text: string): string`, `StackTraceAccumulator`, `runWrappedProcess(opts: { command: string; args: string[]; project?: string; collectorUrl: string; cwd?: string; streamStdout?: NodeJS.WritableStream; streamStderr?: NodeJS.WritableStream }): Promise<number>`

- [ ] **Step 1: Write failing tests in `tests/runner.test.ts`**

Test:
1. `stripAnsi` strips ANSI color sequences cleanly without mangling text.
2. `StackTraceAccumulator` handles partial pipe chunks split mid-line across Python `Traceback (most recent call last):` and Node `Error:` stack traces, emitting one folded `error` event with extracted `sourceFile` and `sourceLine` (the innermost project frame when available, else first frame).
3. `StackTraceAccumulator` parses structured JSON stdout lines (`{"level":"warn","msg":"slow query","ms":210}`) into `level: 'warn'` + `data`.
4. `runWrappedProcess` spawns `node -e "console.log('hi'); console.error('boom');"` against a live ephemeral collector, passes `LDBG_URL`, `LDBG_PROJECT`, `LDBG_RUN_ID` in child env, forwards stdout/stderr to the provided streams, and finishes with a synthesized `cli` trace containing both events!

- [ ] **Step 2: Run test to verify it fails**

Run: `node --no-warnings --import tsx --test tests/runner.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/git.ts` and `src/runner.ts`**

In `src/git.ts`, run `git rev-parse --show-toplevel`, `--abbrev-ref HEAD`, `rev-parse --short HEAD`, and `status --porcelain` with short timeout (`500ms`), falling back gracefully when `cwd` is not a git repo. In `src/runner.ts`, buffer incomplete lines per stream, fold Python tracebacks (`Traceback (most recent call last):` -> indented/File lines -> final exception line) and JS error blocks (`Error:` / `TypeError:` -> `    at ...` lines) with a short idle flush timeout (150ms) so traces don't stick indefinitely on interactive servers, flush all buffered lines and POST `/v1/runs/:runId/finish` on child exit / forwarded `SIGINT` / `SIGTERM`.

- [ ] **Step 4: Run test to verify it passes and commit**

Run: `node --no-warnings --import tsx --test tests/runner.test.ts`
Expected: PASS.
```bash
git add src/git.ts src/runner.ts tests/runner.test.ts
git commit -m "feat: add git context detector and ldbg run process wrapper"
```

---

### Task 5: CLI Entrypoint & Daemon Management (`src/cli.ts`)

**Files:**
- Create: `src/cli.ts`
- Test: `tests/cli.test.ts`

**Interfaces:**
- Consumes: `src/db.ts`, `src/server.ts`, `src/runner.ts`
- Produces: `parseCliArgs(argv: string[])`, executable `dist/src/cli.js` handling `start [--port N] [--bg]`, `stop`, `status`, `run [--project NAME] [--no-autostart] -- <cmd...>`, `tail [--project NAME] [--level LEVEL] [--follow]`, `clear [--project NAME | --all]`

- [ ] **Step 1: Write failing tests in `tests/cli.test.ts`**

Test:
1. `parseCliArgs` parses all subcommands and flags cleanly (`run --project rag-app --no-autostart -- python eval.py`, `start --port 4400 --bg`, `tail --level error --follow`, `clear --all`).
2. Executing `cli.ts` in an isolated temp `LDBG_HOME` and ephemeral port: `start --bg` spawns detached daemon -> `status` prints running URL & zero `ExperimentalWarning` -> `clear --all` succeeds -> `stop` terminates daemon cleanly and removes PID file.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --no-warnings --import tsx --test tests/cli.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/cli.ts`**

Put `#!/usr/bin/env node` at line 1 and filter out Node's `ExperimentalWarning` for `SQLite` via `process.emit` / warning hook before dynamically importing `./db.js` & `./server.js` (so running `ldbg` globally outputs zero noisy warnings). Resolve `LDBG_HOME` (default `~/.local/share/ldbg`), `LDBG_DB_PATH` (`$LDBG_HOME/ldbg.db`), and `ldbg.pid`. Implement `--bg` detached daemon spawning (`stdio: 'ignore'` or log file `$LDBG_HOME/collector.log`, polling `/v1/health` up to 3s), `ensureCollectorRunning()` for `ldbg run`, and `tail` reading `/v1/events` + streaming `/v1/stream` when `--follow` is passed.

- [ ] **Step 4: Run test to verify it passes and commit**

Run: `node --no-warnings --import tsx --test tests/cli.test.ts`
Expected: PASS.
```bash
git add src/cli.ts tests/cli.test.ts
git commit -m "feat: add ldbg CLI lifecycle, tail, clear, and run commands"
```

---

### Task 6: Python 1-File Zero-Dependency Helper (`helpers/python/ldbg.py`)

**Files:**
- Create: `helpers/python/ldbg.py`, `helpers/python/pyproject.toml`
- Test: `tests/python/test_ldbg.py`

**Interfaces:**
- Consumes: collector `/v1/ingest` HTTP protocol, `LDBG_URL`/`LDBG_PROJECT`/`LDBG_RUN_ID` env vars, W3C `traceparent` & `x-ldbg-trace-id` headers
- Produces: single-file module `ldbg` exposing `init(project=None, url=None, capture_exceptions=True, capture_logging=False)`, `step(name, kind="fn", input=None)` (decorator sync+async & context manager), `log(msg, level="info", **data)`, `error(err_or_msg, **data)`, `flush(timeout=1.0)`, `asgi_middleware(app)`

- [ ] **Step 1: Write failing tests in `tests/python/test_ldbg.py`**

Using `unittest` + an in-process `http.server.ThreadingHTTPServer` mock collector:
1. Sync and `async def` nested `@dbg.step` + `with dbg.step(...)` calls emit correlated parent/child spans sharing one 32-hex `traceId` with `sourceFile`/`sourceLine` captured.
2. Duck-typed tensor/ndarray (mock class with `.shape`, `.dtype`, `.min()`, `.max()`, `.flatten()`) and `list[float]` of len 1536 summarize to `__ldbg: "tensor" | "vector"` without dumping 1536 numbers; circular dicts, `float("nan")`, `bytes`, and custom objects sanitize cleanly without raising; secrets (`api_key`, `Bearer ...`) redact.
3. Offline collector (closed port) never raises or blocks `step()`, `log()`, `error()`, or `flush(0.2)` beyond ~0.5s.
4. `asgi_middleware` parses valid `traceparent` (`00-<32hex>-<16hex>-01`) so server span becomes a child of browser span, and safely falls back to a fresh `trace_id` when given malformed `traceparent: garbage`.
5. `capture_logging=True` forwards Python `logging.warning/error` records into `events` attached to the active `step()`.

- [ ] **Step 2: Run test to verify it fails**

Run: `python3 -m unittest discover -s tests/python -v`
Expected: FAIL (`ModuleNotFoundError: No module named 'ldbg'`).

- [ ] **Step 3: Implement `helpers/python/ldbg.py` and `helpers/python/pyproject.toml`**

Use pure Python 3.10+ stdlib only. Background daemon thread drains `queue.Queue(maxsize=1000)` in micro-batches (up to 25 items or 100ms) via `urllib.request.urlopen(..., timeout=0.3)`. Register `atexit.register(flush)` + optional `sys.excepthook` + optional `logging.Handler`. Track `(trace_id, span_id)` using `contextvars.ContextVar` so async tasks stay isolated. Implement `set_output(val)` / `set_meta(data)` on the step handle returned by `with dbg.step(...) as s:`. In `pyproject.toml`, configure `[project] name = "ldbg"`, `dependencies = []`, `[tool.setuptools] py-modules = ["ldbg"]`.

- [ ] **Step 4: Run test to verify it passes and commit**

Run: `python3 -m unittest discover -s tests/python -v`
Expected: PASS.
```bash
git add helpers/python/ldbg.py helpers/python/pyproject.toml tests/python/test_ldbg.py
git commit -m "feat: add zero-dependency single-file Python ldbg helper"
```

---

### Task 7: TypeScript / Browser 1-File Helper (`helpers/ts/ldbg.ts`)

**Files:**
- Create: `helpers/ts/ldbg.ts`, `helpers/ts/package.json`
- Test: `tests/ts_helper.test.ts`

**Interfaces:**
- Consumes: collector `/v1/ingest` HTTP protocol, W3C `traceparent`
- Produces: single-file module exporting `init(opts?)`, `step(name, fn, opts?)`, `log(msg, data?)`, `error(err, data?)`, `flush(timeoutMs?)`, `httpMiddleware()`

- [ ] **Step 1: Write failing tests in `tests/ts_helper.test.ts`**

Test against an ephemeral `startServer` collector:
1. Nested `step()` calls in Node async functions track `traceId` & `parentSpanId` concurrently via `AsyncLocalStorage`, capture `sourceFile`/`sourceLine`, and sanitize `Float32Array(1536)` + circular refs + secrets.
2. Fetch wrapper (tested with mocked `globalThis.fetch` + `window` shim): injects `traceparent` on `http://localhost:8000/chat` and `/api/chat`, does **NOT** inject `traceparent` on `https://api.openai.com/v1/chat` (unless `https://api.openai.com` is in `propagateOrigins`) or onto `LDBG_URL`, and captures 422/500 error response body preview cleanly.
3. `httpMiddleware()` extracts valid `traceparent`, attaches child HTTP span to that trace, and falls back cleanly on malformed `traceparent: invalid`.
4. Offline collector (`http://127.0.0.1:1`) causes zero uncaught rejections and `flush()` resolves cleanly within timeout.
5. Browser `console.error`, `window.onerror`, and `unhandledrejection` hooks emit `error` events with captured message/stack when enabled in `init()`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --no-warnings --import tsx --test tests/ts_helper.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `helpers/ts/ldbg.ts` and `helpers/ts/package.json`**

Ensure zero top-level Node-only static imports so Vite/React/Next client bundles compile cleanly: load `node:async_hooks` dynamically only when `typeof process !== 'undefined' && process.versions?.node` (with a simple synchronous fallback stack in browsers). Wrap `globalThis.fetch` only once (`__ldbgPatched` guard) when `captureFetch` is enabled in browser-like environments, using `URL` resolution to restrict `traceparent` injection to `same-origin`, `localhost`/`127.0.0.1` (excluding `LDBG_URL`), and `opts.propagateOrigins`. Use `AbortSignal.timeout(400)` and bounded queue (1000 items). Configure `helpers/ts/package.json` (`"main": "../../dist/helpers/ts/ldbg.js"`, `"types": "../../dist/helpers/ts/ldbg.d.ts"`).

- [ ] **Step 4: Run test to verify it passes and commit**

Run: `node --no-warnings --import tsx --test tests/ts_helper.test.ts`
Expected: PASS.
```bash
git add helpers/ts/ldbg.ts helpers/ts/package.json tests/ts_helper.test.ts
git commit -m "feat: add zero-dependency single-file TS/Browser ldbg helper"
```

---

### Task 8: Web UI (`web/`), AI Rule (`ai-rules/LDBG_AGENTS.md`) & End-to-End Verification

**Files:**
- Create: `web/index.html`, `web/tsconfig.json`, `web/vite.config.ts`, `web/src/main.tsx`, `web/src/styles.css`, `web/src/types.ts`, `web/src/api.ts`, `web/src/App.tsx`, `web/src/TraceWaterfall.tsx`, `web/src/PayloadInspector.tsx`, `web/src/ConsoleView.tsx`, `ai-rules/LDBG_AGENTS.md`
- Modify: `package.json` (set `"build": "tsc && tsc --noEmit -p web/tsconfig.json && vite build --config web/vite.config.ts"`)
- Test: `tests/e2e.test.ts`

**Interfaces:**
- Consumes: `src/server.ts` HTTP/SSE API (`/v1/projects`, `/v1/runs`, `/v1/traces`, `/v1/traces/:id`, `/v1/events`, `/v1/stream`, `/v1/clear`), `helpers/python/ldbg.py`, `helpers/ts/ldbg.ts`
- Produces: compiled `dist/web/` static bundle served by `ldbg`, reusable `ai-rules/LDBG_AGENTS.md`

- [ ] **Step 1: Write failing end-to-end integration test in `tests/e2e.test.ts`**

Test:
1. Verify `dist/web/index.html` and `dist/src/cli.js` exist after build.
2. Start `startServer` pointing `webDistDir` to `dist/web`, verify `GET /` returns `200` HTML.
3. Run a real Python script using `helpers/python/ldbg.py` wrapped via `runWrappedProcess` AND a simulated TS browser span linked by `traceparent`, verify `GET /v1/traces` links both under one trace with git metadata and full span tree in `GET /v1/traces/:traceId`.

Run `node --no-warnings --import tsx --test tests/e2e.test.ts` to verify it fails before `web/` and `dist/` are built.

- [ ] **Step 2: Build `web/` Vite + React SPA**

Create `web/tsconfig.json` and `web/vite.config.ts` (`root: import.meta.dirname`, `build.outDir: '../dist/web'`, `emptyOutDir: true`, dev proxy `/v1` -> `http://127.0.0.1:4319`). Implement:
- `App.tsx`: top bar with Project dropdown, Run dropdown (defaulting to `All runs`, displaying `gitBranch@gitCommit *`), `[Traces & Errors | Console]` view tabs, `Errors only` toggle, FTS search box, `Live/Paused` SSE status indicator, and `Clear` button.
- `TraceWaterfall.tsx`: left list of traces + standalone `ldbg run` error events (with `[ERR]`, `[OK]`, `[BURST xN]` badges) and right nested parent->child span tree with proportional timing bars and kind tags (`[browser]`, `[http]`, `[rag]`, `[llm]`, `[ml]`, `[fn]`, `[cli]`).
- `PayloadInspector.tsx`: displays selected span `input`, `output`, `meta`, `error` stack trace, `sourceFile:sourceLine`, formatted tensor/vector/dataframe summary chips, readable collapsible RAG chunk text viewer, attached events, and a **Copy Debug Summary** button formatting clean Markdown for pasting into AI chats.
- `ConsoleView.tsx`: live ANSI-stripped stdout/stderr viewer for `ldbg run` processes filterable by `runId` and search text.

- [ ] **Step 3: Create `ai-rules/LDBG_AGENTS.md`**

Include copy-ready rules for `~/.gemini/AGENTS.md` / `CLAUDE.md` / repo rules:
- Use `ldbg.py` / `ldbg.ts` if present or available locally (never install OTel or heavy tracing dependencies).
- Wrap API handlers, RAG retrieval/reranking/LLM steps, and ML pipeline stages with `dbg.step(...)`.
- Never write silent `try/catch` or `except` fallbacks without calling `dbg.error(err, ...)`.
- Allow `traceparent` in local cross-port backend CORS headers (e.g., FastAPI/Express `allow_headers`) and pass `traceparent` in any custom HTTP client bypassing `window.fetch`.

- [ ] **Step 4: Run build and full verification suite, then commit**

Run:
```bash
pnpm build
pnpm test
python3 -m unittest discover -s tests/python -v
```
Expected: build succeeds cleanly (`dist/src/` and `dist/web/` populated), all Node tests PASS, all Python tests PASS.
```bash
git add web/ ai-rules/LDBG_AGENTS.md tests/e2e.test.ts
git commit -m "feat: add Web UI, AI agent rules, and end-to-end verification"
```
