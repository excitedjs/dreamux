# Verification

## Local checks (final state after review fixes)

| Check | Result | Notes |
| --- | --- | --- |
| `node common/scripts/install-run-rush.js install` | Passed | Linked workspace dependencies in clean worktree. |
| `node common/scripts/install-run-rush.js build` | Passed | All 11 workspace packages built cleanly. |
| `node common/scripts/install-run-rush.js lint` | Passed | All 11 packages passed ESLint (including no-sync-IO gate). |
| `node common/scripts/install-run-rush.js typecheck:tests` | Passed | All 10 tested packages typechecked cleanly. |
| `node common/scripts/install-run-rush.js test` | Passed | All 10 tested packages passed (`@excitedjs/agent-runtime-antigravity` and all sibling/host packages). |
| `node .agents/scripts/check.mjs` | Passed | Full knowledge-base and task-record check passed. |
| `git diff --check` | Passed | No whitespace or conflict-marker issues. |

## Live verification against local `agy 1.5.27`

- Executed compiled `createAntigravityAgentRuntimeProvider()` (`packages/agent-runtime/antigravity/dist/index.js`) with `transport: 'acp'` against local `agy 1.5.27` using an isolated mock MCP server (`probe-live-acp-9f14`, hyphenated name, cleaned up after run; `~/.dreamux/config.json` and live daemon untouched):
  - Session A started with 3 tools (`tool_0`, `tool_1`, `tool_2`); Session B started concurrently with the same server name and 1 tool (`tool_0`), overwriting the shared `<appDataDir>/mcp/probe-live-acp-9f14/` cache to `["tool_0.json"]`.
  - Session A directly invoked `mcp_probe-live-acp-9f14_tool_2` (absent from disk) without reading any schema file and completed with `OK_TOOL_2`.
  - Session A was stopped and resumed via `session/load` (`continuity: "resumed"`), and still reported `Eager: tool_0, tool_1, tool_2`, `Lazy: none`.
- Separate pre-implementation scale probe against `agy 1.5.27` verified 45 tools (~45 KB schemas, exceeding current Dispatcher scale) loaded 45/45 eagerly via `_meta.antigravity.eagerMcpServers` with no drops or lazy fallback.

## Independent implementation review

- Reviewer: independent heterogeneous TeamMate (`gpt-astra`) inspected the full uncommitted worktree diff across all changed files against `AGENTS.md`, `engineering-whitepaper`, `requirement.md`, and `technical-design/final.md`.
- Blocking findings: None.
- Non-blocking findings and dispositions:

| Finding | Accept, reject, or defer | Evidence and reason | Operator ruling affected |
| --- | --- | --- | --- |
| Rush change file comment implied disk overwrites were prevented rather than bypassed by eager declarations | Accept | Verified against live probe (`tool_0.json` still overwrites disk while eager Session A calls `tool_2` directly); reworded comment in `common/changes/@excitedjs/agent-runtime-antigravity/eager-antigravity-acp-mcp_2026-12-10-00-20.json` for factual accuracy. | None (factual wording polish within approved boundary). |
| Missing unit-test assertion for empty `mcpServers` combined with non-empty `systemPrompt.append` | Accept | Added exact `peer.setup` assertion in `packages/agent-runtime/antigravity/tests/acp-runtime.test.ts` verifying `_meta.antigravity` carries only `systemPrompt.append` when `mcpServers` is `[]`. | None (covers existing approved acceptance criterion). |

## Knowledge closeout

- Task record (`.agents/tasks/architecture/eager-antigravity-acp-mcp/`): Updated (`README.md`, `requirement.md`, `technical-design/final.md`, `verification.md`).
- `.agents/domains/provider-runtime.md`: Updated (`Antigravity External Provider` section documents `_meta.antigravity.eagerMcpServers` on `session/new` and `session/load`).
- `packages/agent-runtime/antigravity/README.md`: Updated to note ACP eager opt-in for Core-supplied MCP servers.
- `.agents/product/README.md`: N/A (bug fix restoring expected Antigravity ACP tool behavior; no user-visible product contract change).
- `CLAUDE.md` / `.agents/glossary.md` / `.agents/root.md`: N/A (no new invariant, term, or routing path).
- `packages/dreamux/skills/dispatcher/dreamux-maintenance/`: N/A (no config or persisted-state shape/validation/default/ownership change).

## Coverage limits and residual risks

- Older `agy` versions (`1.5.15–1.5.25`) were not available locally to run live against `_meta.antigravity.eagerMcpServers`; ACP `_meta` is an open extension map and `agy` already parses `_meta.antigravity` on `session/new` / `session/load`, so older versions are expected to ignore unknown keys while already loading MCP servers eagerly.
- Same-session server-name collision between a Dreamux-injected ACP MCP server and a user-configured `mcp_config.json` / plugin MCP server (where `agy` may disambiguate or rename a colliding server) was not live-probed.
- `agy` still writes `<appDataDir>/mcp/<serverName>/*.json` on disk even for eager servers; external non-Dreamux lazy readers sharing the same home and server names would still observe last-writer-wins disk files.
- `tmux` and `stream-json` transports use `.agents/mcp_config.json` and were intentionally not modified.
