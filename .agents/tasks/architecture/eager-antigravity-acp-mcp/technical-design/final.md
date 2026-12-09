# Final technical solution

## Decision

Opt Dreamux-injected MCP servers into eager tool loading in `@excitedjs/agent-runtime-antigravity`'s ACP adapter by setting `_meta.antigravity.eagerMcpServers` to the exact list of Core-supplied MCP server names on both `session/new` and `session/load`.

Do not set `forceAllToolsEager: true`, do not rename MCP servers by role, do not emit vendor-specific tool metadata from Core's neutral MCP server, and do not relocate `agy`'s app-data directory.

## Root cause

In `agy 1.5.26`, `agy acp` changed client-configured `mcpServers` to load lazily through `call_mcp_tool` by default while writing discovered tool schemas to the shared `<appDataDir>/mcp/<serverName>/<toolName>.json` directory. Dreamux injects same-named MCP servers with role-specific tool catalogs (`team`, `channel-feishu`, `teammate`) across concurrent `agy` processes (Dispatcher, TeamLeader, ordinary TeamMate). Under lazy loading, whichever role starts last overwrites the shared disk directory, causing other active roles to read missing or mismatched schemas.

`agy 1.5.26+` provides `_meta.antigravity.eagerMcpServers` specifically so ACP clients can opt selected servers into eager tool declarations (`mcp_<server>_<tool>`). Isolated live probes on `agy 1.5.27` confirmed that eager servers inject their exact per-session tool schemas directly into model declarations, remain unaffected even after another process overwrites `<appDataDir>/mcp/<serverName>/`, work with hyphenated server names and `session/load`, and load 45 tools (~45 KB schemas, exceeding current Dispatcher scale) without hitting budget drops.

## Owning component and behavior

Only `packages/agent-runtime/antigravity/src/acp/runtime.ts` changes in production code:

- In `AcpRuntime.startRuntime()`, construct `_meta.antigravity` from the two optional ACP extensions:
  - `systemPrompt: { append: promptAppend }` when `promptAppend !== ''`
  - `eagerMcpServers: mcpServers.map((server) => server.name)` when `mcpServers.length > 0`
- Attach `_meta: { antigravity }` to `setup` only when at least one extension key is present.
- Reuse `setup` for both `session/new` and `session/load` (which already spreads `setup` alongside `sessionId: prior`).

## Implementation boundary and non-goals

- In scope:
  - `packages/agent-runtime/antigravity/src/acp/runtime.ts`
  - `packages/agent-runtime/antigravity/tests/acp-runtime.test.ts`
  - Rush change file (`patch` for `@excitedjs/agent-runtime-antigravity`)
  - Knowledge-base alignment if `.agents/domains/` notes Antigravity ACP `_meta` extensions
- Non-goals:
  - No Core, `dreamux-types`, channel, skill, prompt, or sibling-runtime changes.
  - No `tmux` or `stream-json` transport changes.
  - No configuration schema or persisted state changes (not upgrade-blocking).

## Affected contracts and compatibility

- Neutral `AgentRuntimeProvider` and `AgentRuntimeCreateContext` contracts are unchanged.
- MCP server names (`team`, `teammate`, `cron`, `channel-<provider>`) and existing resumed sessions are unchanged.
- User-configured global/workspace MCP servers keep `agy`'s native eager/lazy behavior because only Dreamux's `context.mcpServers` names are listed in `eagerMcpServers`.
- No config or persisted state format changes; Rush change type is `patch` with an ordinary change note.

## Verification plan

1. Unit tests in `packages/agent-runtime/antigravity/tests/acp-runtime.test.ts`:
   - `session/new` with selected MCP servers sends `_meta.antigravity.eagerMcpServers` with their exact names (including hyphenated names).
   - `session/new` with both `systemPrompt.append` and `mcpServers` sends both `systemPrompt` and `eagerMcpServers` under `_meta.antigravity`.
   - `session/load` sends `_meta.antigravity.eagerMcpServers` alongside `sessionId`.
   - `session/new` with empty `mcpServers` and no `systemPrompt.append` omits `_meta` completely.
2. Full monorepo verification:
   - `node common/scripts/install-run-rush.js build`
   - `node common/scripts/install-run-rush.js lint`
   - `node common/scripts/install-run-rush.js test`
   - `node common/scripts/install-run-rush.js typecheck:tests`
   - `node .agents/scripts/check.mjs`
   - `git diff --check`
3. Live verification against local `agy 1.5.27`:
   - Verify compiled `AcpRuntime` against local `agy 1.5.27` with isolated mock MCP servers (dual concurrent sessions sharing one hyphenated server name with different tool sets + `session/load`), without modifying `~/.dreamux/config.json` or restarting the live daemon.

## Known limitations

- `agy` still writes `<appDataDir>/mcp/<serverName>/*.json` to disk even for eager servers; this fix prevents Dreamux ACP agents from depending on those disk files, rather than stopping `agy` from writing them.
- Dreamux's own MCP schemas remain in prompt tool declarations for ACP sessions (matching `agy <= 1.5.25`, Claude Code, and Codex).
- `tmux` and `stream-json` transports use `.agents/mcp_config.json` and are outside this change.
