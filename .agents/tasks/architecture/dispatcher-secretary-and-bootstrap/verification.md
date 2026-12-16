# Verification

## Automated Gates

- `node common/scripts/install-run-rush.js update`: passed (refreshed `common/config/rush/pnpm-lock.yaml` with `@excitedjs/dreamux-plugin-bootstrap` moved to `@excitedjs/dreamux` runtime `dependencies`).
- `node common/scripts/install-run-rush.js build`: passed (11/11 packages).
- `node common/scripts/install-run-rush.js smoke-built-cli`: passed.
- `node common/scripts/install-run-rush.js typecheck`: passed (10/10 packages).
- `node common/scripts/install-run-rush.js typecheck:tests`: passed (10/10 packages).
- `node common/scripts/install-run-rush.js lint`: passed (11/11 packages, including ESLint 700-line cap, Prettier, dependency-cruiser, and knip).
- `node common/scripts/install-run-rush.js change --verify --target-branch origin/next --no-fetch`: passed.
- `node common/scripts/check-internal-content.mjs --tree`: passed.
- `git diff --check`: passed.
- Package test suites:
  - `@excitedjs/dreamux-plugin-bootstrap`: passed (Dispatcher-only scope, TeamLeader receives nothing, `.workspace/memory.md` complete + onboarding + blank + non-ENOENT error coverage).
  - `@excitedjs/dreamux`: 114 test files passed, 1414 tests passed, 0 failed (including `team-last.test.ts`, `team-leader-dispatcher-messaging.test.ts`, `team-leader-status.test.ts`, `team-leader-prompt.test.ts`, `mcp-tool-descriptions.test.ts`, `mcp-public-failures.test.ts`, `mcp-result-projections.test.ts`, `team-mcp-results.test.ts`, `official-provider-entries.test.ts`, `package-boundary-guards.test.ts`, `no-sync-io-gate.test.ts`, and `worktree-manager.test.ts`).
  - `@excitedjs/dreamux-types`, `@excitedjs/dreamux-utils`, `@excitedjs/agent-runtime-claude-code`, `@excitedjs/agent-runtime-codex`, `@excitedjs/agent-runtime-pi`, `@excitedjs/feishu-channel`, `@excitedjs/feishu-transport`: all passed via `rush test`.
  - `@excitedjs/agent-runtime-antigravity` (untouched by this PR): local `tmux-runtime.test.ts` requires an installed `tmux` binary absent in this container; full matrix runs in CI.
- `node .agents/scripts/check.mjs`: passed.
- Alpha OIDC prerelease verification: published `@excitedjs/dreamux-plugin-bootstrap` and `@excitedjs/dreamux` via GitHub Actions `release.yml` OIDC trusted publishing with Sigstore provenance, installed globally, and verified `dreamux doctor` passes with `builtin:bootstrap` enabled (`taps: dispatcher`).

## Independent Reviews

- Solution review: GPT-Astra and Claude independently reviewed `requirement.md` and `technical-design/final.md`; all Majors and Minors were reconciled before operator development authorization.
- Implementation review: GPT-Astra and Claude independently reviewed the initial diff; all findings (per-submission callback wording on `team.send` / `leader.ts` / `leader-mcp.ts`, single-owner calling conditions, neutral `ACTIVITY_SESSION_UNAVAILABLE` guidance, awaiting `service.closed` in `team-last.test.ts`, busy-running Dispatcher `appended` test, `renderMemory` cleanup, and documenting the `worktree-cleanup.ts` extraction and `TeamService` line budget) were applied and re-verified.
- Post-PR multi-model review (GPT-Astra, Seed, MiniMax): resolved all verified findings — `starting` map lookup for in-flight `team.last` reads across config replacement, `team.report` visibility warning and removal of duplicate-delivery folded-turn wording, unconditional `renderMemory` guidance during onboarding, `team.last` `cursor` `maxLength: 4096`, `AGENT_PEER_REMINDER` role-neutral wording, and accurate `last` field descriptions in KB (`@excitedjs/agent-runtime-pi` was bootstrapped on npm and restored to `shouldPublish: true` in `rush.json`).
- Operator naming adjustment: renamed the TeamLeader upward reporting tool on `team` MCP from `message_dispatcher` to `report` (`team.report`, operator ruling `"改成 team.report 吧"`).
- Caller-boundary reminder taxonomy (operator decision: Dispatcher privileges preserved on Dispatcher → TeamLeader and Dispatcher → TeamMate, distinct from TeamLeader → TeamMate): implemented `DISPATCHER_TASK_REMINDER`, `AGENT_TASK_REMINDER`, and `AGENT_PEER_REMINDER` across `team.create`/`team.send`, `teammate.spawn`/`teammate.send`, and scope-aware Workflow steps, with unit and integration coverage for idle, busy/appended, and peer edges.
