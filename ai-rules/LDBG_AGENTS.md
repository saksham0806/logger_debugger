# ldbg Debugging Rules (Copy-Ready for AGENTS.md / CLAUDE.md)

Add the section below to `~/.gemini/AGENTS.md`, `CLAUDE.md`, or a project's `AGENTS.md` so AI coding agents instrument boundaries cleanly and stop writing silent fallbacks.

---

````markdown
## Local Debugging & Tracing (`ldbg`)

When working in a repository where `ldbg` (`ldbg.py` / `ldbg.ts` or the `ldbg` CLI) is present or available locally:

1. **Zero Bloat — Never Install Heavy Tracing Stacks:**
   - Do **not** install OpenTelemetry (`opentelemetry-*`), LangSmith, Sentry, Datadog, or similar heavy tracing packages unless explicitly requested.
   - Use the single-file zero-dependency helper (`ldbg.py` for Python or `ldbg.ts` for TypeScript/Browser) if present in the repo or installed locally, and use `ldbg run -- <cmd>` when launching local scripts or dev servers for debugging.

2. **Instrument Pipeline Boundaries (`step`):**
   - Wrap API endpoints/handlers (`kind="http"` or `ldbg.asgi_middleware(app)` / `ldbg.httpMiddleware()`), RAG retrieval/reranking (`kind="rag"`), LLM calls (`kind="llm"`), and ML stages (`kind="ml"`) with `ldbg.step(...)`.
   - Record concise inputs, outputs, and metadata (`set_output` / `setOutput`, `set_meta` / `setMeta`). Let `ldbg` summarize dense vectors, tensors, and DataFrames automatically — never strip or stringify tensors manually before passing them.

3. **Never Swallow Errors Silently:**
   - Never write a `try/catch` or `except` block that returns a fallback value, retries, or alters control flow silently.
   - Every caught exception or fallback path **must** call `ldbg.error(err, ...)` (Python: `ldbg.error(exc, step="...", fallback=...)`, TS: `ldbg.error(err, { step: '...', fallback: ... })`) so the failure and its source `file:line` surface in `ldbg`.

4. **Cross-Port Correlation (`traceparent` & CORS):**
   - On local cross-port backends (e.g., Vite on `:5173` calling FastAPI on `:8000` or Express on `:3001`), configure CORS middleware to allow `traceparent` (e.g. FastAPI `allow_headers=["Content-Type", "traceparent"]`, Express `allowedHeaders: ["Content-Type", "traceparent"]`).
   - Browser `ldbg.init({ captureFetch: true })` automatically injects W3C `traceparent` on same-origin and loopback requests (`localhost` / `127.0.0.1`). If you implement or wrap a custom HTTP client bypassing `window.fetch`, forward the active `traceparent` header explicitly on local backend requests.

5. **Investigate Runtime Bugs with MCP:**
   - When the `ldbg` MCP server is connected, use its read-only tools to inspect runtime behavior before drawing conclusions. Start with `get_error_groups`, `get_recent_errors`, `get_run_summary`, `get_loop_bursts`, `search_traces`, `search_spans`, and `search_events`. Use `search_by_source`, `get_trace_detail`, and `inspect_span` to locate the failing code and inspect relevant context. Use `compare_runs` and `compare_traces` to check regressions, and `get_collector_status` to check database and collector health.

### Quick Examples

**Python (FastAPI / RAG / ML):**
```python
import ldbg

ldbg.init(project="my-app")  # picks up LDBG_RUN_ID/LDBG_URL under `ldbg run`
app = ldbg.asgi_middleware(app)

@ldbg.step("retrieve", kind="rag")
def retrieve(query: str):
    try:
        chunks = vector_store.search(query, k=8)
        return chunks
    except Exception as exc:
        ldbg.error(exc, query=query, fallback="empty_chunks")
        return []
```

**TypeScript / React (Browser & Node):**
```ts
import * as ldbg from './ldbg';

ldbg.init({ project: 'my-app' });

async function ask(question: string) {
  return ldbg.step(
    'ask_question',
    async () => {
      try {
        const res = await fetch('http://localhost:8000/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ question }),
        });
        return await res.json();
      } catch (err) {
        ldbg.error(err, { question });
        throw err;
      }
    },
    { kind: 'browser', input: { question } },
  );
}
```
````
