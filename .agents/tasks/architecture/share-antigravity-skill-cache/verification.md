# Verification

Date: 2026-12-01.

## Repository gates

Executed against the complete current worktree:

- `node common/scripts/install-run-rush.js build`: passed (10/10 projects).
- `node common/scripts/install-run-rush.js lint`: passed (10/10 projects).
- `node common/scripts/install-run-rush.js typecheck:tests`: passed (9/9 test-bearing projects).
- `node common/scripts/install-run-rush.js test --only @excitedjs/dreamux-utils --only @excitedjs/agent-runtime-claude-code`: passed.
- `DREAMUX_SKIP_LIVE_CODEX=1 node common/scripts/install-run-rush.js test --only @excitedjs/dreamux`: passed (with standard live-Codex skip warnings).
- `vitest run` in `packages/agent-runtime/antigravity` over `provider.test.ts`, `native-customizations.test.ts`, `stream-json-runtime.test.ts`, `acp-runtime.test.ts`, `acp-activity.test.ts`, `config.test.ts`, `transcript-reader.test.ts`: **7 test files, 106 tests passed**.
- `node .agents/scripts/check.mjs`: passed.
- `git diff --check`: passed.

## Local environment exclusions

- `packages/agent-runtime/antigravity/tests/tmux-runtime.test.ts` (13 tests) was not executed locally because `tmux` is not installed in this Linux container. GitHub CI Ubuntu/macOS runs the full `tmux` suite.
- Live Codex tests in `@excitedjs/dreamux` were excluded via `DREAMUX_SKIP_LIVE_CODEX=1`.

## Deterministic coverage

- `packages/dreamux-utils/tests/skill-add-dir.test.ts` (10 tests):
  - Empty `sources` returns `null`.
  - Simultaneous starts converge on one shared view for both `claude-code` (`.claude/skills`) and `antigravity` (`.agents/skills`) layouts.
  - Concurrent valid winner preservation, malformed target replacement, recovery after publication failure, version-1 manifest in-place upgrade, child-skill rename in-place refresh under unchanged root, unreadable source root error naming the source, duplicate skill name rejection, and relative source path rejection.
- `packages/agent-runtime/claude-code/tests/runtime.test.ts`:
  - Added end-to-end wiring test confirming `ClaudeCodeRuntime.start()` materializes `.claude/skills/<name>` under `<cacheDir>/claude-code/skills/<key>` and passes `--add-dir`.
- `packages/agent-runtime/antigravity/tests/native-customizations.test.ts` (4 tests):
  - Two ACP runtimes with distinct `runtimeId`s and identical `skillSources` reuse the exact same `<cacheDir>/antigravity/skills/<key>` directory with nothing created under `native-customizations/`, and in-place skill rename refreshes the same shared root.
  - `tmux` and `outputSchema` (`stream-json`) launches with MCP config or role rules still materialize per-runtime `<cacheDir>/antigravity/native-customizations/dreamux-<runtimeKey>/.agents/`.
  - Empty `skillSources` with no per-runtime files returns `null`.

## Coverage limits

- Windows junction and concurrent `EPERM` handling were not executed locally on a Windows host; GitHub Windows CI runs the full `dreamux-utils`, `claude-code`, and `antigravity` test suites.
