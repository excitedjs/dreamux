# Record-owned managed worktrees for Team members and Workflow agents

## Current state

- Goal: Let Team members (and Workflow `agent()` calls in both scopes) opt into isolated managed worktrees, and make the owning entity record the single owner of every managed checkout: record first, one materialize path, one settle path, cancellable checkout creation.
- State: `blocked`
- Requirement: [Current requirement](/.agents/tasks/workspace/member-worktree-record-owned/requirement.md)
- Final solution: [Final technical solution](/.agents/tasks/workspace/member-worktree-record-owned/technical-design/final.md)
- Verification: [Verification record](/.agents/tasks/workspace/member-worktree-record-owned/verification.md)
- Supersedes: PR #523 (`team-member-isolated-worktree`), re-implemented from `next`.
- Blockers: Independent review reported blocking findings in checkout rollback, process-tree exit proof, and dissolve ordering; see the verification record.
- Next action: Resolve the review findings on the open PR, then rerun the gates.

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
