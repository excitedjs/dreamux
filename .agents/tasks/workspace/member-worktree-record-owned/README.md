# Record-owned managed worktrees for Team members and Workflow agents

## Current state

- Goal: Let Team members (and Workflow `agent()` calls in both scopes) opt into isolated managed worktrees, and make the owning entity record the single owner of every managed checkout: record first, one materialize path, one settle path, cancellable checkout creation.
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/workspace/member-worktree-record-owned/requirement.md)
- Final solution: [Final technical solution](/.agents/tasks/workspace/member-worktree-record-owned/technical-design/final.md)
- Verification: [Verification record](/.agents/tasks/workspace/member-worktree-record-owned/verification.md)
- Supersedes: PR #523 (`team-member-isolated-worktree`), re-implemented from `next`.
- Pull request: https://github.com/excitedjs/dreamux/pull/524
- Lineage: this revision restarts from the first record-owned commit of PR #524 and drops its later hardening commit (operator decision below); the solution addresses the findings of independent review of both commits.
- Blockers: None.
- Implementation boundary: the approved final solution (linked above), on top of the first record-owned commit of PR #524.
- Knowledge closeout: done — `service/CLAUDE.md`, `.agents/domains` (dispatcher-orchestration, state-config-and-files, service-topology), `.agents/product/README.md`, the `teamwork`, `dynamic-workflow` and `dreamux-maintenance` skills, and change files for `@excitedjs/dreamux`, `@excitedjs/dreamux-utils` and `@excitedjs/dreamux-types`.
- Next action: Push the reviewed revision to PR #524, confirm required CI (including `windows-latest`), and obtain operator merge authorization.

## Operator decisions

- 2026-12-21 (carried over from #523) — Team-scoped `teammate.spawn` reuses the `repo` request: "复用 repo 参数 (Recommended)".
- 2026-12-22 (carried over from #523) — `team.dissolve` assesses and cleans every residual member worktree: "联合检查并清理全部残留".
- 2026-12-22 (carried over from #523) — TeamLeader close notice: "不过这里需要告知 teamleader，teammate 的 close 会清理他的 worktree，仅在确保不再需要该 teammate 时才调用 close 清理 teammate".
- 2026-12-22 (carried over from #523) — Workflow worktrees: "对了，workflow 也可以一起支持指定 worktree"; "选方案 2 吧" (`isolation` shorthand).
- 2026-12-23 (carried over from #523) — ignored files inside a removed `delete-on-close` checkout are disposable; documented, not guarded.
- 2026-12-23 — Redo from `next` instead of revising #523: "不用了，直接从 next 开一个新 pr，重做这个需求。搞完了把新 pr 发给我".
- 2026-12-23 — Failed creation keeps its record. Operator asked: "team 现在已经是这样了，是说创建失败之后会留一条 team 记录？如果创建失败全都不留这条记录，只记日志，是会更简单还是更复杂？" Answer given: more complex, because the record is the only claimant when discarding a checkout fails and a crash mid-creation leaves no time to delete it. Outcome: keep the existing closed record; setup failure takes the same path.
- 2026-12-23 — Worktree state may be redesigned: "状态可以重新设计，这部分只有 core 自己会消费。重构不会有什么影响".
- 2026-12-23 — No crash hardening for stale setup processes: "ok 先不加固。目前都没发生过崩溃问题。"
- 2026-12-23 — Cancellation scope: "setup 是指 worktree 脚本嘛？其实不止 worktree 脚本，如果我从 Chromium 仓库创建 worktree，也会跑很久很久，我理解这里还是尽量做到不等那么久。" Outcome: dissolve, close, `workflow_stop`, and shutdown terminate the process tree of both `git worktree add` and the `.dreamux-worktree.json` setup script, then reclaim normally.
- The 2026-12-23 #523 "Option 1" rollback-queue ruling is superseded by the record-owned design above.
- 2026-12-23 (interactive card) — Process-tree cancellation mechanism: "复用 SupervisedChild+Job (Recommended)".
- 2026-12-24 (interactive card) — Interrupted `starting` Team recovery: "随 submitInput 惰性补建 (Recommended)".
- 2026-12-24 (interactive card) — `team.create` vs `team.dissolve`: "保持现状" (keep the existing `constructing` semantics).
- 2026-12-24 — Take over PR #524 from its first record-owned commit: "你可以接手。不过我还是推荐你从 d803 那个 commit 开始。丢掉后面的包袱，直接强推覆盖上去。" Review-fix approvals given for the dropped hardening commit are re-adjudicated in the final solution.
- 2026-12-24 (interactive card) — Crash window: "采用 preparing，团队和成员同构 (Recommended)" — a persisted `preparing` worktree state shared by Team records and Agent identities; no startup scan of closed Teams' members.
- 2026-12-24 (interactive card) — Final solution approval and development authorization: the operator answered the approval card with "开发换成 gpt-astra", approving the recorded solution and assigning development to a `gpt-astra` TeamMate.
- 2026-12-24 (interactive card, review finding) — Unproven setup termination followed by an immediate close that reclaims `preparing`: "接受现状，只改文档 (Recommended)".
- 2026-12-24 (interactive card, PR #524 review & Windows CI) — `@excitedjs/dreamux-utils` is a cross-platform process manager ("你应该把他看作是进程管理器的概念，类似 cross-spawn 这样的包，内部去做不同 os 的兼容，而不是让上层使用者去考虑兼容性"); encapsulate cross-platform `SupervisedChild.detach()` internally and delete `killOnClose`: "utils 内部封装跨平台 detach (Recommended)".
- 2026-12-24 (interactive card, PR #524 review) — Non-forced `team.dissolve` member precheck keeps `rosterList()` (`AgentIdentityStore.read()` already throws real I/O errors and `LegacyStateError`), while `closeAll` and `reclaimWorktrees` likewise skip `null` inert directories without `identity.json`: "保持 assessWorktrees，仅对齐空目录跳过 (Recommended)".
