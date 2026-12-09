# Requirement

## Initial request

- Investigate and fix cross-role MCP tool schema overwrites observed after upgrading Antigravity CLI to `agy 1.5.27`, where multiple Dreamux roles (Dispatcher, TeamLeader, ordinary TeamMate) share one native `<appDataDir>/mcp/<serverName>/` cache directory while injecting same-named MCP servers (`team`, `channel-feishu`, `teammate`) with distinct per-role tool catalogs and schemas.

## Current alignment

- Status: Approved by operator on the solution interactive card (2026-12-10).
- Confirmed current behavior and evidence:
  - Starting in `agy 1.5.26`, `agy acp` loads client-configured `mcpServers` lazily by default via `call_mcp_tool`, instructing models to read `<appDataDir>/mcp/<serverName>/<toolName>.json` before calling tools. Editors that need eager schemas can opt in via `_meta.antigravity.eagerMcpServers`, `_meta.antigravity.forceAllToolsEager`, or per-tool `_meta["antigravity/alwaysLoad"]`.
  - Dreamux's `AcpRuntime` (`packages/agent-runtime/antigravity/src/acp/runtime.ts`) passes Core-selected `mcpServers` on `session/new` and `session/load` without setting `_meta.antigravity.eagerMcpServers`, so all Dreamux-injected MCP servers load lazily on `agy >= 1.5.26`.
  - All `agy` processes under one user home share `<appDataDir>/mcp/<serverName>/`. `agy 1.5.27` provides no separate flag, environment variable, or setting to relocate `mcp/` without moving the entire app-data root (which breaks OAuth credentials and `brain/<sessionId>` conversation continuity).
  - Three Dreamux MCP server names carry role-dependent catalogs and schemas: `team` (Dispatcher vs TeamLeader), `channel-feishu` (Dispatcher vs TeamLeader), and `teammate` (Dispatcher vs TeamLeader vs ordinary TeamMate's 2-tool `send`/`list` subset). Launching another role overwrites the shared disk directory and breaks schema reads for concurrently running roles.
  - Isolated live probes on `agy 1.5.27` verified that passing `_meta.antigravity.eagerMcpServers` with the injected server names (including hyphenated names) on both `session/new` and `session/load` exposes all tools eagerly as direct declarations (`mcp_<server>_<tool>`), survives concurrent disk overwrites by another process with the same server name, and loads 45 tools (~45 KB schemas, above current Dispatcher size) eagerly without dropping or downgrading tools.
- Desired outcome: Dreamux-injected MCP servers in Antigravity ACP sessions always load eagerly so models receive their exact per-role tool schemas directly without reading the shared disk schema cache.
- Desired behavior:
  - On `session/new` and `session/load`, whenever `context.mcpServers` is non-empty, `AcpRuntime` sets `_meta.antigravity.eagerMcpServers` to the exact list of Core-supplied MCP server names (`mcpServers.map((s) => s.name)`).
  - When `context.mcpServers` is empty, `eagerMcpServers` is omitted (and `_meta` is omitted altogether when `systemPrompt.append` is also empty).
  - User-configured global or workspace MCP servers are not forced eager (`forceAllToolsEager` is not enabled).
- Scope:
  - `@excitedjs/agent-runtime-antigravity` ACP session setup (`packages/agent-runtime/antigravity/src/acp/runtime.ts`) and its unit tests (`packages/agent-runtime/antigravity/tests/acp-runtime.test.ts`).
  - Rush change file for `@excitedjs/agent-runtime-antigravity` and affected `.agents/` knowledge updates at closeout.
- Non-goals:
  - Renaming Dreamux MCP servers by role in Core or in the Antigravity provider.
  - Setting `forceAllToolsEager: true` (which would override lazy loading for user-configured external MCP servers).
  - Emitting Antigravity-specific `_meta["antigravity/alwaysLoad"]` from Core's provider-neutral MCP server (`packages/dreamux/src/mcp/server.ts`).
  - Relocating `agy`'s `--app-data-dir` / `--gemini-dir`.
  - Modifying `tmux` or `stream-json` transports (`.agents/mcp_config.json` is unaffected by `agy 1.5.26`'s ACP default-lazy change).
- Constraints and invariants:
  - Keep changes strictly inside `@excitedjs/agent-runtime-antigravity`; zero changes to Core, `dreamux-types`, channel providers, prompts, skills, or other runtime providers.
  - Preserve existing `_meta.antigravity.systemPrompt.append` behavior when prompt append is present or absent.
  - Keep compatibility with `agy 1.5.15+` (older versions already load ACP MCP servers eagerly and ignore unknown `_meta.antigravity` keys).

## Acceptance criteria

- `AcpRuntime` sends `_meta.antigravity.eagerMcpServers` containing the exact names of all Core-supplied `mcpServers` on both `session/new` and `session/load` when `mcpServers` is non-empty.
- When `systemPrompt.append` is also present, `_meta.antigravity` carries both `systemPrompt` and `eagerMcpServers`.
- When `mcpServers` is empty and `systemPrompt.append` is empty, `_meta` is omitted from `session/new` / `session/load`.
- `forceAllToolsEager` is never set.
- Unit tests cover fresh start (`session/new`), resume (`session/load`), coexistence with `systemPrompt.append`, and empty `mcpServers`.
- Full monorepo checks (`build`, `lint`, `test`, `typecheck:tests`) and `node .agents/scripts/check.mjs` pass.

## Decisions and unknowns

- Confirmed operator decisions:
  - 2026-12-10 (interactive solution-approval card): Operator approved Option A (`_meta.antigravity.eagerMcpServers` in Antigravity ACP adapter) and authorized entering `implementation` within the recorded boundary (excluding `git push`, PR creation, npm publish, host config changes, or daemon restart).
- Assumptions:
  - `agy` versions `1.5.15–1.5.25` tolerate `_meta.antigravity.eagerMcpServers` as an ignored unknown extension field on ACP `_meta`.
- Blocking unknowns: None.
