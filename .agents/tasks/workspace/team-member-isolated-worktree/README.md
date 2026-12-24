# Support optional isolated worktrees for Team members

## Current state

- Goal: Allow Team-scoped `teammate.spawn` and workflow `agent()` calls to opt into isolated managed git worktrees (or explicit target directories), with integrated Team dissolve assessment and cleanup.
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/workspace/team-member-isolated-worktree/requirement.md)
- Final solution: [Final technical solution](/.agents/tasks/workspace/team-member-isolated-worktree/technical-design/final.md)
- Verification: [Verification record](/.agents/tasks/workspace/team-member-isolated-worktree/verification.md)
- Solution review Issue: Not created.
- Blockers: None.
- Next action: Open public PR targeting `next`, wait for required CI, and request merge authorization.
- Related tasks: None.

## Operator decisions

- 2026-12-21 — Decision 1 (Team-scoped `teammate.spawn` workspace contract): Operator selected "复用 repo 参数 (Recommended)" on interactive card — reuse `REPO_REQUEST_SCHEMA` symmetrically with Dispatcher-root `teammate.spawn` (omitting `repo` inherits the Team's shared directory; `repo: { mode: "managed" }` without `path` creates an isolated worktree from the Team's repository and current `HEAD`; explicit `path` and `reuse-cwd` remain accepted).
- 2026-12-22 — Decision 2 (`team.dissolve` worktree assessment and cleanup scope): Operator replied "联合检查并清理全部残留" and ratified it on the solution-approval card — non-forced dissolve assesses both the Team's and all members' non-terminal managed `delete-on-close` worktrees (live, cold/never-materialized, and previously closed with residual non-deleted worktrees), refusing with blocking targets if dirty/unmerged; `force: true` overrides blocked removal for all of them while preserving `cleanup: "keep"` checkouts, reused directories, source repositories, and Git branches/commits.
- 2026-12-22 — TeamLeader `teammate.close` worktree-cleanup notice: Operator instructed "不过这里需要告知 teamleader，teammate 的 close 会清理他的 worktree，仅在确保不再需要该 teammate 时才调用 close 清理 teammate" — inform TeamLeaders that `teammate.close` cleans up a member's managed `delete-on-close` worktree and should only be called once sure the TeamMate is no longer needed.
- 2026-12-22 — Sibling/external repository confirmation: Operator asked "Team leader 可以给TeamMate 指定其他仓库吗？就是不在当前仓库下。比如和当前仓库平级的其他目录的仓库"; confirmed supported via explicit `repo.path` under Decision 1.
- 2026-12-22 — Workflow worktree extension: Operator requested "对了，workflow 也可以一起支持指定 worktree", asked to check Claude Code's built-in workflow mechanism via `minimax`, and confirmed Option 2 ("选方案 2 吧" — "增加 isolation 简写"): per-agent `agent(prompt, { repo })` reusing the canonical `repo` contract plus `isolation: 'worktree'` shorthand (equivalent to `repo: { mode: 'managed' }`, mutually exclusive with `repo`), across both Team and Dispatcher workflow scopes, reusing existing close/dissolve cleanup rules and updating `dynamic-workflow` skill docs.
- 2026-12-23 — Rollback scheduling simplification (Option 1): After independent architectural review with `claude` and `minimax`, operator selected "方案 1：彻底删掉回滚队列（Claude 推荐） (Recommended)" on interactive card — delete the deferred rollback queue and cross-layer `scheduleRollback`/`runWorktreeCleanup` plumbing; keep two-phase Team dissolve, `AbortSignal` + `SupervisedChild` cancellation for hanging setup / `git worktree add`, and Git native `dreamux-preparing:<uuid>` lock ownership, accepting bounded inline completion for cancelled creation rollbacks and already-started ordinary `teammate.close` cleanups.

## Development approval

- Status: Approved on 2026-12-22 via solution-approval interactive card ("请确认是否批准上述最终需求与技术方案，并授权进入 implementation 阶段？" -> "批准方案并开始开发 (Recommended)"), extended for Workflow worktrees on 2026-12-22, and simplified to Option 1 inline rollback on 2026-12-23.
- Approved requirement: [Current requirement](/.agents/tasks/workspace/team-member-isolated-worktree/requirement.md)
- Approved solution: [Final technical solution](/.agents/tasks/workspace/team-member-isolated-worktree/technical-design/final.md)
- Approved implementation boundary: `packages/dreamux-utils/src/{windows-job.ts,supervised-child.ts}`, `packages/dreamux/src/service/worktree/{git.ts,rollback-claim.ts,setup.ts,manager.ts,workspaces.ts,repo-request.ts}`, `packages/dreamux/src/service/agent/{index.ts,service.ts,service-types.ts,runtime-generation.ts,factory.ts,mcp.ts,types.ts,worktree-cleanup.ts}`, `packages/dreamux/src/service/team/{service.ts,errors.ts,leader.ts,leader-mcp.ts,mcp.ts,worktree-cleanup.ts}`, `packages/dreamux/src/service/workflow-service/{protocol.ts,run.ts}`, `packages/dreamux/skills/team-leader/teamwork/SKILL.md`, `packages/dreamux/skills/shared/dynamic-workflow/{SKILL.md,references/ultracode.md}`, `packages/dreamux/skills/dispatcher/dreamux-maintenance/references/service-lifecycle.md`, tests under `packages/dreamux/tests/`, ordinary Rush change files for `@excitedjs/dreamux` and `@excitedjs/dreamux-utils`, and KB closeout (`.agents/product/README.md`, `.agents/domains/dispatcher-orchestration.md`, `.agents/domains/service-topology.md`, `packages/dreamux/src/service/CLAUDE.md`).

## Delivery

- Pull request: https://github.com/excitedjs/dreamux/pull/523
- Knowledge closeout: Complete.
