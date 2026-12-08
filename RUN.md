# Run and verify

## MCP server

Build the project, then run the stdio MCP server with `ldbg mcp` or `node dist/src/cli.js mcp`. To select a database, pass `--db PATH`. Otherwise the server reads `LDBG_DB_PATH`, then `LDBG_HOME/ldbg.db`, then `~/.local/share/ldbg/ldbg.db`. It reads SQLite directly and can run while the HTTP collector is stopped.

## Dependencies

The MCP server uses `@modelcontextprotocol/sdk` and `zod`. Dependencies are recorded in `package.json` and `pnpm-lock.yaml`.

## Verification

Phase 2 verification passed. The dependency installation completed with `@modelcontextprotocol/sdk` 1.32.2 and `zod` 3.25.76.

```bash
node --no-warnings --import tsx --test tests/db.test.ts  # 18/18 passed
pnpm build:core                                           # passed
node --no-warnings --import tsx --test tests/cli.test.ts tests/mcp.test.ts  # 13/13 passed before the final health test was added
pnpm build                                                # passed
pnpm test                                                 # 74/74 passed
python3 -m unittest discover -s tests/python -v           # 10/10 passed
```

The final full Node and Python suites ran after all code changes. Sandbox escalation was needed for the database test subprocess and for the full suites' child processes and loopback sockets. The final Node suite covered the compiled `dist/src/cli.js mcp` handshake, concurrent WAL writes, stdio EOF, and SIGTERM shutdown. The earlier targeted CLI/MCP result predates the additional collector health test; the final `pnpm test` includes that test.

The 16 tool names in [usage.md](usage.md) match the registrations in `src/mcp.ts`.

## Independent acceptance tests

An independent tester added four cases in `tests/mcp-verification.test.ts` against Phase 2 commit `26e4198`. The cases cover 17 invalid tool calls and session recovery, combined filters and equal timestamps, per-field payload caps and omission, and stdio database path precedence across `--db`, `LDBG_DB_PATH`, and `LDBG_HOME`.

`pnpm build` passed. `pnpm test` passed all 78 tests, including the four new cases, after escalation for local sockets and subprocesses. The detailed tool schemas omit an adjustable payload cap for `get_run_summary` and `get_loop_bursts`. Both use the 4,000-character preview limit described in the plan.
