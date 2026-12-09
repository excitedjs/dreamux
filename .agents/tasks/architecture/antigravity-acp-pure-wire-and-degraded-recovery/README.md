# Remove transcript coupling from Antigravity ACP and recover degraded runtimes

## Current state

- Goal: Drive Antigravity ACP strictly from ACP wire events without transcript polling or write-order matching, and unify degraded runtime recovery in Core RuntimeGeneration by removing duplicate provider-internal self-restart paths
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/architecture/antigravity-acp-pure-wire-and-degraded-recovery/requirement.md)
- Final solution: [Pure-ACP wire settlement and unified Core degraded recovery](/.agents/tasks/architecture/antigravity-acp-pure-wire-and-degraded-recovery/technical-design/final.md)
- Verification: [Verification record](/.agents/tasks/architecture/antigravity-acp-pure-wire-and-degraded-recovery/verification.md)
- Solution review Issue: Not created.
- Blockers: None.
- Next action: Open pull request targeting `next` and await repository review and merge authorization.
- Related tasks: Builds on [Integrate Antigravity runtime](/.agents/tasks/architecture/integrate-antigravity-runtime/README.md).

## Stage decisions

- 2026-12-09 direction: After reviewing the root-cause analysis and live ACP probe findings, the operator questioned why ACP reads the native transcript at all ("这里的问题不应该是：为什么他需要去看 Transcript 里面的日志吗？") and requested independent solution review from `seed` and `gpt-astra`.
- 2026-12-09 solution review: `gpt-astra` (Request redesign) and `seed` (Approve with changes) reviewed the draft solution against source code and live ACP wire behavior. Their concrete findings were verified and incorporated into `technical-design/final.md`:
  - Layer 1: inactivity watchdog for silent/stalled ACP prompts; unwritten prompt isolation (`writeStarted`); immediate settlement of confirmed non-`end_turn` stop reasons without letting a later `end_turn` overwrite them; `RequestError` wave closure emitting `turn.ended('failed')` (no `turn.result`) and failing handed-off prompts when the successor fails; tool-narration boundary on first observation of any `toolCallId` regardless of `name`/initial status; accumulated `finalMessageText` across thought/message interleaving; no `hasRunningTools()` settlement gate.
  - Layer 2: synchronous `stopGeneration` check in `RuntimeGeneration` to prevent `stopRuntime()` deadlocking on a replacement `start()`; `AgentService.stopForHost()` still retrying unproven termination handles; synchronous degraded observation in `AgentRuntimeStateStore` plus re-checking runtime handle after async `intent` persistence; Option 2A (`wake: false` recovers an already-live-but-degraded entity without waking dormant entities); removing duplicate provider-internal self-restart from `ClaudeCodeRuntime` and `CodexRuntime` so Core `RuntimeGeneration` is the single owner of degraded recovery.
- 2026-12-10 solution and development approval: Through the interactive solution confirmation card in the Team's Feishu chat, the operator selected `"全量落地：纯ACP + Core彻底统一复活 (Recommended)"`, approving both layers and authorizing implementation in the Team's managed worktree (no `git push`, PR creation, npm publish, host config modification, or daemon restart without separate explicit approval).

- 2026-12-10 implementation review and PR authorization: Both `seed` (Approve with minor notes) and `gpt-astra` (Approve after verifying all reproduced edge-case fixes and regression tests) approved the implementation. The operator authorized pushing the branch and opening a pull request targeting `next` (without merging, publishing, or restarting local services).

## Development approval

- Status: Granted on 2026-12-10 through the solution confirmation card (`"全量落地：纯ACP + Core彻底统一复活 (Recommended)"`), followed by explicit operator authorization to push and open a PR targeting `next`.
- Approved implementation boundary: Layer 1 pure-ACP `AcpRuntime`/`AcpActivity` refactor + Layer 2 unified Core `RuntimeGeneration`/`AgentService`/`AgentRuntimeStateStore` degraded recovery + removal of duplicate internal self-restart in `ClaudeCodeRuntime` and `CodexRuntime` + unit tests + `.agents/` KB updates + Rush change files + PR targeting `next`. No merge, npm publish, host config edit, or local daemon restart.

## Delivery

- Pull request: Submitted to `next` after full monorepo gates pass.
- Knowledge closeout: Complete (`provider-runtime.md`, package READMEs, Rush change files, task record, and `node .agents/scripts/check.mjs` verified).
