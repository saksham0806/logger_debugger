# Agent notes

## Local debugging

`ldbg mcp` exposes 16 read-only tools and reads SQLite directly. It resolves the database from `--db PATH`, then `LDBG_DB_PATH`, then `LDBG_HOME/ldbg.db`, with `~/.local/share/ldbg/ldbg.db` as the default. See [usage.md](usage.md) for client setup and the tool list.

Keep stdout reserved for MCP JSON-RPC frames. Send diagnostics to stderr. Use isolated temporary databases in tests so fixtures do not touch a developer's local records. See [ai-rules/LDBG_AGENTS.md](ai-rules/LDBG_AGENTS.md) for copy-ready instructions for repositories instrumented with `ldbg`.

## Verification

When independent verification is requested, assign one independent agent to write and run acceptance tests through the public entrypoints. Record the exact commands, results, and any limits in [RUN.md](RUN.md).

Run `pnpm build` before `pnpm test`. The full test suite checks the compiled CLI MCP handshake, so it needs the build output. The suite launches temporary subprocesses, runs Git and Python fixtures, and binds loopback sockets. Check execution permissions for these operations before running it.
