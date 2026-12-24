# Remove per-turn inactivity timeouts from Antigravity ACP and Claude Code

## Current state

- Goal: Remove host-enforced per-turn wire/stream inactivity timeouts and child reaping from Antigravity ACP and Claude Code runtimes so all agent runtimes align with Codex, unAgent, and Pi.
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/architecture/remove-runtime-turn-inactivity-timeouts/requirement.md)
- Final solution: [Final technical solution](/.agents/tasks/architecture/remove-runtime-turn-inactivity-timeouts/technical-design/final.md)
- Verification: [Verification record](/.agents/tasks/architecture/remove-runtime-turn-inactivity-timeouts/verification.md)
- Solution review Issue: Not created.
- Blockers: None.
- Next action: Wait for PR #527 required CI, external review sign-off, and operator merge authorization.
- Related tasks:
  - Supersedes the inactivity-watchdog aspect of [Remove transcript coupling from Antigravity ACP and recover degraded runtimes](/.agents/tasks/architecture/antigravity-acp-pure-wire-and-degraded-recovery/README.md) (PR #508).
  - Builds on [Align agent-runtime provider config options](/.agents/tasks/architecture/align-provider-config-options/README.md).

## Development approval

- Status: Granted.
- Gate card: Solution confirmation and development authorization card sent on 2026-12-25 (re-sent after answering why Codex, unAgent, and Pi have no per-turn inactivity timeout).
- Operator response: Approved on 2026-12-25 (`批准方案并开始开发`) against [requirement.md](/.agents/tasks/architecture/remove-runtime-turn-inactivity-timeouts/requirement.md) and [technical-design/final.md](/.agents/tasks/architecture/remove-runtime-turn-inactivity-timeouts/technical-design/final.md).
- Approved implementation boundary: `packages/agent-runtime/antigravity` (ACP runtime and tests), `packages/agent-runtime/claude-code` (runtime, supervisor including stdout EOF transport-loss handling per B1 ruling and standard `stdin` error consumption, rpc, types, README, and tests), `packages/dreamux/tests/member-native-order.test.ts` (direct `ClaudeCodeStreamRpc` test fixture), `.agents/` knowledge base and task records, and Rush change files under `common/changes/`.
- Review finding rulings:
  - 2026-12-25: Interactive review-adjudication card for finding B1 (`Claude Code supervisor.ts stdout EOF transport-loss detection`); operator approved `修复 Claude stdout EOF 断链检测`.
  - 2026-12-25: Interactive review-adjudication card for Devbox PR #527 blocking finding (Windows `SupervisedChild` Job-assignment wrapper holds fd 1 open until target exit, so live-child closed-`stdout` EOF detection is POSIX-only); operator approved `接受并记录 Windows 限制` (do not modify `@excitedjs/dreamux-utils/src/windows-child.ts`; document the Windows limitation).

## Delivery

- Pull request: https://github.com/excitedjs/dreamux/pull/527
- Knowledge closeout: Complete ([provider-runtime.md](/.agents/domains/provider-runtime.md), [product/README.md](/.agents/product/README.md), [claude-code/README.md](/packages/agent-runtime/claude-code/README.md), [verification.md](/.agents/tasks/architecture/remove-runtime-turn-inactivity-timeouts/verification.md)).
