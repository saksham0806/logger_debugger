# `ldbg` Usage Guide

Local-only personal debugger assistant for correlated traces, ML/RAG payloads, and plain `print()` / `console.log()` projects.

---

## 1. Install & Build

Requires **Node.js 22+** (`pnpm`) and **Python 3.10+** (`uv` optional) for the Python helper.

```bash
pnpm install
pnpm build
pnpm link --global   # optional: exposes `ldbg` anywhere on PATH
```

If you don't link globally, run `node dist/src/cli.js ...` from this repo instead of `ldbg ...`.

---

## 2. Start the Collector & Web UI

```bash
ldbg start --bg      # starts collector + Web UI in background at http://127.0.0.1:4319
ldbg status          # check running PID, URL, DB path, and row counts
ldbg stop            # stop background collector
```

Open **`http://127.0.0.1:4319`** in your browser:
- **Traces & Errors** tab: live correlated trace waterfall, `[BURST xN]` loop flags, RAG/JSON/tensor payload inspector, `file:line` call sites, and **Copy Debug Summary** (Markdown export for AI chats).
- **Console** tab: live ANSI-stripped `stdout`/`stderr` stream from `ldbg run` processes.

---

## 3. Zero-Code Mode (`ldbg run`, `tail`, `clear`)

Wrap any script or dev server with no code changes (`ldbg run` auto-starts the background collector unless `--no-autostart` is passed):

```bash
ldbg run -- python eval.py
ldbg run --project rag-app -- uvicorn app:app --reload
ldbg run -- pnpm dev
```

- Short scripts that finish without emitting SDK traces are automatically wrapped into a completed `cli` trace; long-running servers stream to **Console** and fold multi-line Python/Node tracebacks into **Traces & Errors**.

Inspect or clear from the terminal:

```bash
ldbg tail --follow
ldbg tail --project rag-app --level error --follow
ldbg clear --project rag-app
ldbg clear --all
```

---

## 4. Python Helper (`helpers/python/ldbg.py`)

Zero third-party dependencies (stdlib only). Copy `helpers/python/ldbg.py` into a project or install editable once:

```bash
uv pip install -e ./helpers/python
```

Example:

```python
import ldbg

ldbg.init(project="rag-app")          # picks up LDBG_RUN_ID / LDBG_URL under `ldbg run`
# app = ldbg.asgi_middleware(app)     # optional FastAPI / Starlette traceparent propagation

@ldbg.step("rag.retrieve", kind="rag")
def retrieve(query: str):
    return {"chunks": ["doc 1", "doc 2"], "scores": [0.91, 0.84]}

with ldbg.step("llm.generate", kind="llm", input={"query": "hello"}) as span:
    span.set_meta({"prompt_tokens": 120, "completion_tokens": 45})
    ldbg.log("calling model", model="local")
    span.set_output({"answer": "hi"})
```

- `ldbg.step(name, kind="fn", input=None)` works as both a sync/async `@decorator` and sync/async `with` context manager.
- `ldbg.error(exc_or_msg, **data)` logs caught errors with source `file:line`.
- Dense numeric lists (`> 32` items), duck-typed tensors/arrays (`.shape` + `.dtype`), and DataFrames (`.shape` + `.columns`) are summarized automatically.
- `ldbg.flush(timeout=1.0)` flushes queued events (also runs on exit via `atexit`); offline collectors never block or raise.

---

## 5. TypeScript / Browser Helper (`helpers/ts/ldbg.ts`)

Zero dependencies, works in both browsers (Vite/React/Next) and Node.js 22+. Copy `helpers/ts/ldbg.ts` into your app or import via `helpers/ts/package.json`.

**Browser:**

```ts
import * as ldbg from './ldbg';

ldbg.init({
  project: 'rag-app',
  captureFetch: true,          // injects `traceparent` on same-origin & localhost/127.0.0.1
  captureErrors: true,         // window.onerror + unhandledrejection
  captureConsoleErrors: true,  // console.error
  // propagateOrigins: ['https://api.example.com'],
});

await ldbg.step('ask_question', async (span) => {
  const res = await fetch('http://localhost:8000/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: 'hi' }),
  });
  const data = await res.json();
  span.setOutput(data);
  return data;
}, { kind: 'browser' });
```

**Node / Express / Connect:**

```ts
app.use(ldbg.httpMiddleware()); // extracts incoming `traceparent` / `x-ldbg-trace-id`
```

> **Cross-port CORS note:** When a browser app on `:5173` calls a backend on `:8000`, allow the `traceparent` header in your backend CORS config (e.g., FastAPI `allow_headers=["Content-Type", "traceparent"]`). Third-party domains (OpenAI, S3, etc.) never receive `traceparent` unless listed in `propagateOrigins`.

---

## 6. AI Agent Rule

To make AI coding assistants instrument new code and avoid silent `try/catch` fallbacks automatically, copy the snippet from `ai-rules/LDBG_AGENTS.md` into your global `~/.gemini/AGENTS.md`, `CLAUDE.md`, or repo `AGENTS.md`.

---

## 7. Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `LDBG_PORT` | `4319` | Collector/Web UI port on `127.0.0.1` |
| `LDBG_URL` | `http://127.0.0.1:4319` | Collector URL override for CLI and helpers |
| `LDBG_HOME` | `~/.local/share/ldbg` | Data directory (`ldbg.db`, `ldbg.pid`, `collector.log`) |
| `LDBG_DB_PATH` | `$LDBG_HOME/ldbg.db` | Explicit SQLite DB file override |
| `LDBG_RETENTION_DAYS` | `7` | Auto-prune records older than N days |
| `LDBG_MAX_DB_MB` | `500` | Auto-prune oldest completed runs above N MB |
| `LDBG_PROJECT` / `LDBG_RUN_ID` | *(auto)* | Set automatically by `ldbg run` for child helpers |

---

## 8. Running Tests

```bash
pnpm test
python3 -m unittest discover -s tests/python -v
```
