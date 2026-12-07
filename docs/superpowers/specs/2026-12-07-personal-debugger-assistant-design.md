# Personal Debugger Assistant (`ldbg`) — Design Spec

**Date:** 2026-12-07  
**Status:** Ready for User Approval (Builder Check Complete)

---

## 1. Intent & Why

You build across many local projects—polyglot full-stack web apps (JS/TS frontends, Node/Python/Go backends), standalone scripts, RAG pipelines, recommender systems, and AI/ML workflows—and currently **do not use any tracing libraries**. When debugging code that AI generated (silent `try/catch` swallowing, frontend/backend contract mismatches, infinite `useEffect`/retry loops, or bad RAG retrieval chunks), `print()` and `console.log()` fragments across terminals don't show the connected execution flow.

`ldbg` is a **lean personal debugger assistant**: a single local collector, SQLite database, compact Web UI, CLI runner, and 1-file Python/TS helpers that turn plain output and lightweight step instrumentation into correlated execution traces, with git/source context baked in from day one so a Phase 2 MCP server can investigate failures directly.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Zero-code baseline for existing projects:** `ldbg run -- <command>` immediately captures stdout, stderr, exit codes, git metadata, and parsed stack traces for any project using plain `print()` or `console.log()`.
- **Minimal-friction deep visibility:** Single-file, zero-external-dependency helpers (`ldbg.py` and `ldbg.ts`) capture correlated trace trees across browser → API → Python RAG/ML steps along with inspectable inputs/outputs and source `file:line` call sites.
- **AI-built code hygiene:** A reusable `AGENTS.md` / skill instruction template teaches AI coding agents to avoid silent error swallowing and wrap pipeline boundaries automatically.
- **ML/RAG ergonomics:** Dense numeric vectors and tensors are summarized (shape, dtype, stats, sample) while readable prompts, retrieved chunks, and JSON payloads are preserved up to ~256 KB.
- **Phase 2 MCP readiness:** Shared SQLite query module (`src/db.ts`) and schema store `project`, `run_id`, `git_branch`, `git_commit`, `git_dirty`, and `source_file:source_line` from day one.

### Non-Goals (Out of Scope for v1)
- OpenTelemetry / OTLP compliance or external telemetry adapters.
- Remote/hosted ingestion, user authentication, multi-user tenancy, or cloud storage.
- Two-way active debugger control (live breakpoints, step-through debugging, remote request replay, dynamic runtime verbosity toggling).
- ML experiment tracking dashboards (epoch loss curves, hyperparameter sweeps, model registries).
- Shipping the MCP server itself in v1 (deferred to Phase 2).

### Anti-Goals
- **No enterprise observability bloat:** Must stay a small, hackable single-repo tool—not a heavy multi-package distributed tracing platform.
- **No dependency pollution in project environments:** `ldbg.py` must use Python stdlib only so it never conflicts with PyTorch/LangChain/conda/uv environments.
- **Never hang or crash user apps:** If the `ldbg` collector is not running or slows down, helpers must drop/skip gracefully with short timeouts and bounded queues.
- **No DB/UI choke on ML data or AI loops:** Raw 1536-dim float arrays and tight infinite retry loops must never flood SQLite or freeze the browser UI.

---

## 3. Constraints

- **Environment:** Local Linux development machine (`Node.js v22.23.5`, `pnpm 12.26.0`, `Python 3.14.10`, `uv 0.13.13` verified available; `bun` and `go` not installed).
- **Local-only:** Binds strictly to `127.0.0.1` (default port `4319`, configurable via `LDBG_PORT`). No authentication needed; permissive localhost CORS allows browser apps on any local port to ingest directly.
- **Zero assumed tracing stack:** Projects have no OTel or tracing packages installed.

---

## 4. Approaches Considered

| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **A. Lean Personal Monorepo + Custom JSON/HTTP** | Single Node 22 + `node:sqlite` server/CLI + Vite/React Web UI + 1-file Python/TS helpers + `ldbg run` wrapper + AI rule. | Fastest to build and maintain; tailored ML/RAG summarization and zero-dep 1-file helpers; doesn't speak OTLP out of the box (though 32-hex W3C trace IDs leave OTLP easy later). | **Chosen** |
| **B. OTLP-Compatible Local Collector** | Collector implements OpenTelemetry OTLP/HTTP JSON (`v1/traces`, `v1/logs`) and maps spans to SQLite. | Compatible with community OTel instrumentors, but forces awkward attribute mapping for RAG chunks/tensors, heavier boilerplate, and violates keeping projects free of tracing stacks. | Rejected |
| **C. Serverless SQLite-First Runner** | Python/Node scripts write straight to SQLite WAL on disk; HTTP receiver runs only on demand for browser apps. | No background daemon for standalone scripts, **but** browsers cannot write to SQLite, forcing two separate ingestion paths and SQLite multi-writer contention. | Rejected |

---

## 5. System Architecture & Components

### Repository Structure
```text
logger_debugger/
├── package.json              # Root Node 22 + TS package (`ldbg` CLI bin, server, build scripts)
├── tsconfig.json
├── src/
│   ├── cli.ts                # Commands: start, stop, status, run, tail, clear
│   ├── server.ts             # HTTP ingest, query API, SSE live stream, static UI serving
│   ├── db.ts                 # node:sqlite WAL + FTS5 schema, retention, MCP-ready query functions
│   ├── sanitize.ts           # Payload caps, secret masking, loop/burst collapsing
│   └── types.ts              # Shared TypeScript wire & DB types
├── web/                      # Compact React + Vite UI (compiled to dist/web/)
├── helpers/
│   ├── python/
│   │   ├── ldbg.py           # Single-file zero-dep Python 3.10+ stdlib helper
│   │   └── pyproject.toml    # Minimal metadata for `uv pip install -e ./helpers/python`
│   └── ts/
│       ├── ldbg.ts           # Single-file zero-dep Node + Browser TS helper
│       └── package.json      # Optional local link/import
└── ai-rules/
    └── LDBG_AGENTS.md        # Reusable prompt rule for AGENTS.md / CLAUDE.md / skills
```

*(Note: Node 22.23.5 built-in `node:sqlite` with `FTS5` was verified in this environment and requires zero native C++ compilation. The CLI entrypoint should suppress Node's `ExperimentalWarning` on `node:sqlite` or allow swapping to `better-sqlite3` cleanly inside `src/db.ts`.)*

---

### Data Model & SQLite Schema (`~/.local/share/ldbg/ldbg.db`)

SQLite runs with `PRAGMA journal_mode = WAL` and `PRAGMA synchronous = NORMAL`.

1. **`runs`** — Groups one execution/launch of a project (`ldbg run` invocation or `dbg.init()` session):
   - `id` (TEXT PK), `project` (TEXT indexed), `root_dir` (TEXT), `git_branch` (TEXT), `git_commit` (TEXT), `git_dirty` (INTEGER 0/1), `runtime` (`cli` | `python` | `node` | `browser`), `started_at` (INTEGER ms), `ended_at` (INTEGER ms nullable), `exit_code` (INTEGER nullable).
2. **`traces`** — Correlated unit of work (e.g. browser action → API request → RAG pipeline, or standalone script run):
   - `trace_id` (TEXT PK, 32-hex W3C format), `run_id` (TEXT indexed — initiating run), `project` (TEXT indexed), `name` (TEXT), `status` (`running` | `ok` | `error`), `started_at` (INTEGER ms), `duration_ms` (INTEGER nullable), `span_count` (INTEGER), `error_count` (INTEGER), `burst_count` (INTEGER default 1), `loop_detected` (INTEGER 0/1 default 0), `git_branch` (TEXT nullable), `git_commit` (TEXT nullable), `git_dirty` (INTEGER 0/1 nullable).
   - *Design call — cross-process correlation:* Because browser tabs don't know git state while backend runs do, whenever any span arrives on a `trace_id` from a `run` with git metadata, the collector backfills `git_branch`/`git_commit`/`git_dirty` onto the parent `traces` row. Queries filtering `traces` by `run_id` match `traces.run_id = :run_id OR EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = traces.trace_id AND s.run_id = :run_id)` so full-stack traces show up under both frontend and backend runs.
3. **`spans`** — Steps inside a trace tree:
   - `span_id` (TEXT PK, 16-hex), `trace_id` (TEXT indexed), `parent_span_id` (TEXT nullable), `run_id` (TEXT), `project` (TEXT), `kind` (`browser` | `http` | `rag` | `llm` | `ml` | `fn` | `cli`), `name` (TEXT), `status` (`running` | `ok` | `error`), `started_at` (INTEGER ms), `duration_ms` (INTEGER nullable), `source_file` (TEXT nullable), `source_line` (INTEGER nullable), `input_json` (TEXT nullable), `output_json` (TEXT nullable), `meta_json` (TEXT nullable), `error_json` (TEXT nullable).
4. **`events`** — Attached structured logs, errors, browser console errors, or captured stdout/stderr lines:
   - `id` (INTEGER PK AUTOINCREMENT), `run_id` (TEXT indexed), `trace_id` (TEXT nullable indexed), `span_id` (TEXT nullable), `project` (TEXT indexed), `level` (`debug` | `info` | `warn` | `error`), `source` (`sdk` | `stdout` | `stderr` | `browser_console` | `unhandled_error`), `message` (TEXT), `source_file` (TEXT nullable), `source_line` (INTEGER nullable), `data_json` (TEXT nullable), `burst_count` (INTEGER default 1), `created_at` (INTEGER ms).
5. **`events_fts`** / **`spans_fts`** (FTS5 virtual tables) — Keyword search across `message`, `data_json`, span `name`, `input_json`, `output_json`, and `error_json`.

**Rolling Retention (Defaults):**
- Prune traces, spans, and events older than **7 days** (`LDBG_RETENTION_DAYS`), and if DB file exceeds **500 MB** (`LDBG_MAX_DB_MB`), delete oldest completed runs/traces until back under limit. Runs periodically in collector background timer.

---

### Collector HTTP & SSE Endpoints (`src/server.ts`)

- `POST /v1/ingest` — Accepts batched JSON `{ run?, traces?, spans?, events? }`. Runs server-side sanitization & burst collapsing, writes inside a single SQLite transaction, and pushes live deltas to SSE subscribers.
- `POST /v1/runs/:runId/finish` — Marks a `run` ended (`ended_at`, `exit_code`). If the run was started by `ldbg run` and emitted zero SDK traces during its lifetime, the server automatically wraps the run into one completed `cli` summary trace (attaching its stdout/stderr/error events) so short scripts appear in the Trace view without turning long-lived dev servers into perpetual `running` traces.
- `GET /v1/projects` — Lists distinct projects with latest activity and error counts.
- `GET /v1/runs?project=...` — Recent runs with git branch/commit/dirty state.
- `GET /v1/traces?project=...&run_id=...&status=...&q=...&limit=...` — Paginated trace feed (matching initiating or participating `span.run_id`, plus optional `git_commit` filter).
- `GET /v1/traces/:traceId` — Full trace metadata, ordered span tree, and attached events.
- `GET /v1/events?project=...&run_id=...&level=...&q=...&limit=...` — Standalone + attached event stream.
- `GET /v1/stream` — Server-Sent Events (`text/event-stream`) with optional `?project=...&level=...` filters for Web UI and `ldbg tail`.
- `POST /v1/clear` — Deletes data by `{ project }` or `{ run_id }` or `{ all: true }`.
- `GET /v1/health` — Returns collector status, DB path, and row counts.
- `GET /*` — Serves static `dist/web/` assets.

---

### Two-Tier Integration Design

#### Tier 1: Zero-Code Wrapper (`ldbg run [--project NAME] -- <cmd...>`)
- Auto-starts the local collector in background if `GET /v1/health` is unreachable (opt-out via `--no-autostart`).
- Resolves `project` from `--project`, else git repo root directory name, else current folder name. Captures `git branch`, `git rev-parse --short HEAD`, and `git status --porcelain` dirty flag.
- Injects `LDBG_URL`, `LDBG_PROJECT`, and `LDBG_RUN_ID` into the child process environment so if the child also uses `ldbg.py`/`ldbg.ts`, its rich spans attach to the exact same `run_id`.
- Tees child `stdout` and `stderr` to the user's terminal untouched while batching parsed lines to `/v1/ingest` (displayed live in the Web UI's `Console` tab):
  - Attempts JSON-line parsing (`{"level":..., "msg":...}`); otherwise stores clean ANSI-stripped lines.
  - Detects multi-line Python tracebacks and Node/JS stack traces, folding them into a single `error` event with extracted `source_file` and `source_line` (surfaced in both `Console` and the `Traces & Errors` feed).
  - On child exit (`exit` / `SIGINT` / `SIGTERM`), flushes buffered output and calls `POST /v1/runs/:runId/finish`. Plain scripts with no SDK traces automatically materialize as a completed `cli` trace summary, whereas long-running dev servers leave their console output in `Console` alongside individual SDK traces.

#### Tier 2: 1-File Helpers (`helpers/python/ldbg.py` & `helpers/ts/ldbg.ts`)
Both helpers can be copied directly into a project **or** linked globally (`uv pip install -e ./helpers/python` / `pnpm link`), with **zero runtime dependencies**:
- **Trace propagation (*design call — CORS-safe scoping*):** Browser `fetch` wrapper injects standard W3C `traceparent` (`00-<trace_id>-<span_id>-01`) **only** onto same-origin and loopback (`localhost` / `127.0.0.1`) requests (always excluding `LDBG_URL`), plus any explicit origins passed in `propagateOrigins`. Sending `traceparent` alone (without custom `x-ldbg-trace-id` from the browser) prevents breaking third-party APIs (OpenAI, S3, Stripe) with CORS preflights; server-side Node/Python HTTP clients may accept/send either `traceparent` or `x-ldbg-trace-id` fallback. Python/Node middleware extracts those headers so backend spans become children of the browser span.
- **Python (`ldbg.py`) core surface:**
  - `init(project=None, capture_exceptions=True, capture_logging=False)` — Reuses `LDBG_RUN_ID`/`LDBG_PROJECT` from env when launched under `ldbg run`, or inspects git state from `cwd`. Uses a background daemon thread + bounded `queue.Queue(maxsize=1000)` + `urllib.request` with `0.3s` timeout; drops cleanly when queue is full or collector is offline.
  - `step(name, kind="fn", input=None)` — Works both as `@dbg.step(...)` decorator (sync & async) and `with dbg.step(...) as s:` context manager; tracks active `(trace_id, span_id)` via `contextvars.ContextVar`; captures caller `file:line` via `inspect`.
  - `log(msg, level="info", **data)` and `error(err_or_msg, **data)` — Attaches to active trace/span if inside `step()`, else standalone run event.
  - Optional lightweight ASGI middleware `asgi_middleware(app)` (works for FastAPI/Starlette with zero FastAPI import dependency!).
- **TypeScript / Browser (`ldbg.ts`) core surface:**
  - `init({ project?, url?, captureFetch?, captureErrors?, captureConsoleErrors?, propagateOrigins? })` — Uses `fetch` (`keepalive: true` on page unload) and micro-batching (`~100ms` or batch size 20).
  - Browser auto-capture: wraps `window.fetch` (records URL, method, status, duration, and error response body preview—catching silent 4xx/5xx mismatches), `window.onerror`, `unhandledrejection`, and `console.error`.
  - Node context: uses `AsyncLocalStorage` (lazy/conditional import so the same single file runs cleanly in browser bundles!) + optional `httpMiddleware()` for Express/Node HTTP/Hono.
  - `step(name, fn, opts?)`, `log(msg, data?)`, `error(err, data?)`.

---

### ML/RAG Sanitization, Secret Masking & Loop Guard (`sanitize.ts` + Helpers)

Helpers perform **pre-serialization trimming** (especially in Python before `json.dumps` so huge tensors never serialize), and `sanitize.ts` enforces server-side bounds:
- **Dense Vectors & Tensors:**
  - Python: duck-types objects having `.shape` and `.dtype` (covers PyTorch `Tensor`, NumPy `ndarray`, JAX without importing them) and lists/tuples of numbers with `len > 32` -> `{ "__ldbg": "tensor|vector", "shape": [...], "dtype": "...", "min": x, "max": y, "sample": [first 6...] }`.
  - Python DataFrames: duck-types `.shape` and `.columns` -> `{ "__ldbg": "dataframe", "shape": [r, c], "columns": [...] }`.
  - TS: summarizes `TypedArray` and numeric arrays with `len > 32` identically.
- **Text & General Caps:** Readable strings (prompts, retrieved RAG chunks, JSON responses) preserved up to **256 KB** per payload field with a `[truncated N chars]` suffix; general arrays capped at 50 items (`+N more`); object nesting capped at depth 8.
- **Secret Redaction:** Keys matching `/authorization|cookie|set-cookie|api[_-]?key|secret|token|password|credential/i` and `Bearer <tok>` / `sk-<tok>` patterns are masked as `[REDACTED]` before storage.
- **Loop / Burst Detection:** If identical `(project, run_id, name, status, error_message)` occurs more than 10 times within a 2-second window, the collector increments `burst_count` on the existing record and sets `loop_detected = 1` instead of writing hundreds of duplicate rows.

---

### Web UI & CLI Design

#### CLI (`src/cli.ts`)
- `ldbg start [--port 4319] [--bg]` — Starts collector + Web UI (`--bg` detaches with PID file at `~/.local/share/ldbg/ldbg.pid`).
- `ldbg stop` / `ldbg status` — Lifecycle management.
- `ldbg run [--project NAME] [--no-autostart] -- <cmd...>` — Tier 1 process wrapper.
- `ldbg tail [--project NAME] [--level error] [--follow]` — Terminal stream/query view.
- `ldbg clear [--project NAME | --all]` — Clears stored traces/events.

#### Web UI (`web/`, served at `http://localhost:4319`)
```text
+-----------------------------------------------------------------------------+
| [Project: rag-app v] [Run: All runs v] [Traces & Errors | Console] [Search] |
+------------------------------+----------------------------------------------+
| TRACES & ERRORS [Errors only]| TRACE WATERFALL & PAYLOAD INSPECTOR          |
|                              |                                              |
| [ERR] POST /chat       412ms | Trace #9f2a  branch:main@a3f9c *  412ms      |
|  └─ browser: SendBtn   click | ├─ [browser] fetch POST /chat    [500] 412ms |
| [BURST x42] GET /items  12ms | ├─ [http] POST /chat (routes.py:48)    408ms |
| [OK]  script: eval.py   1.2s | │  ├─ [rag] retrieve (ret.py:21)  92ms       |
|                              | │  └─ [llm] generate (llm.py:64) 310ms [ERR] |
|                              |                                              |
|                              | Selected: [rag] retrieve  (ret.py:21)        |
|                              |  Input:  { "query": "...", "top_k": 12 }     |
|                              |  Output: { "chunks": [...], "emb": vec[1536] }|
|                              |  Logs / Stack: ...                           |
+------------------------------+----------------------------------------------+
```
- Built with compact React + Vite (`web/`) compiled to `dist/web/`:
  - **`Traces & Errors` view:** Live waterfall + RAG/JSON payload inspector + standalone parsed `error` events from `ldbg run` processes. Defaults Run filter to `All runs` (*design call* so browser and backend runs correlate seamlessly in one feed).
  - **`Console` view:** Live ANSI-stripped stdout/stderr stream for `ldbg run` processes (especially useful for long-running dev servers like `uvicorn` or `vite`), filterable by `run_id` and search query.
  - **Ergonomics:** SSE (`/v1/stream`) live updates with a pause/auto-scroll toggle, collapsible JSON/markdown-friendly RAG chunk viewer, stack trace highlighting, and a "Copy Debug Summary" button (formats the selected trace/error + git info + source locations cleanly as Markdown so you can paste it into any AI chat even before Phase 2 MCP lands!).

---

### AI Agent Rule (`ai-rules/LDBG_AGENTS.md`)
A concise, drop-in markdown snippet users can place in `~/.gemini/AGENTS.md`, `CLAUDE.md`, or repo-level agent rules:
- Instructs AI agents building Python or TS/React apps to add `ldbg` step instrumentation at API boundaries, RAG retrieval/generation steps, and ML pipeline stages (using the 1-file helper if present or available via `ldbg`, never installing heavy tracing libraries).
- Prohibits silent `try/catch` / `except` error swallowing—every caught error that alters control flow or returns a fallback must call `dbg.error(err, context)`.
- Requires passing `traceparent` if implementing custom HTTP clients bypassing `window.fetch`, and configuring local cross-port backend CORS middleware to allow the `traceparent` header when browser apps call another localhost port.

---

### Phase 2 Readiness (MCP Server — Not Built in v1)
- Phase 2 adds `ldbg mcp` (stdio server using `@modelcontextprotocol/sdk`) importing `src/db.ts` directly so it works even if the HTTP collector is stopped.
- Planned read-only tools enabled by the v1 schema:
  - `list_projects()`, `list_runs(project)`
  - `get_recent_errors(project?, run_id?, limit?)`
  - `search_traces(project?, q?, status?, git_commit?, limit?)`
  - `get_trace_detail(trace_id)` (returns tree, source `file:line` pointers, sanitized RAG/API payloads, attached logs)
  - `tail_events(project?, level?, since_ms?, limit?)`

---

## 6. Left to the Builder

The builder has full freedom over:
- Internal SQLite query helpers, indexing details, and exact HTTP JSON request/response envelope shapes as long as the endpoints and fields above are satisfied.
- Styling, CSS layout system (e.g., Tailwind or plain CSS modules), and component decomposition inside `web/`.
- Exact PID/daemon process spawning mechanics for `ldbg start --bg` and `ldbg run` signal forwarding (`SIGINT`/`SIGTERM`) on Linux.
- Exact ANSI-stripping regex and Python/Node stack-trace line grouping heuristics in `ldbg run`.
- Automated test suite layout and test fixtures (unit tests for sanitization/burst collapsing/DB/FTS5/CLI parsing, integration tests for ingest + Python/TS helper roundtrips).
