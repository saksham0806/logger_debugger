# Project decisions

## Phase 2 MCP transport and storage

Run `ldbg mcp` over stdio and query the existing SQLite database. This lets a local MCP client read traces while the HTTP collector is offline and uses the same data while it is running. An HTTP proxy would depend on a live collector. An MCP write API would exceed the read-only debugging scope.

## Phase 2 payload previews

Apply the plan's per-field caps after reading persisted payloads. Trace inspection can omit the ordinary payloads and keep error context. Span inspection gives the selected span a larger budget and bounds its children and events. A single cap for the whole result could cut off the span tree or produce invalid JSON.

## Run association and error signatures

Include a trace when a run owns it or contributed a span. Use the error span's source and Git metadata when available. Filtering only by the owning run would hide backend failures correlated with a browser trace. Group trace errors and standalone event errors by a message signature that normalizes variable IDs and numbers. Grouping by exact message would split recurring failures across requests.
