# Feishu bind_channel Unmentioned Cooldown Override and COT-Off Mention Reaction Fallback

## Current state

- Goal: Allow Dispatcher and TeamLeader whole-group `bind_channel` calls to override per-conversation unmentioned aggregation cooldown (`unmentioned_cooldown_ms`), and restore the `Get` → `OnIt` inbound reaction receipt on `@`-mentioned messages when a Team's COT display is `off`.
- State: `done`
- Requirement: [requirement.md](/.agents/tasks/channel/add-feishu-bind-unmentioned-cooldown/requirement.md)
- Final solution: [technical-design/final.md](/.agents/tasks/channel/add-feishu-bind-unmentioned-cooldown/technical-design/final.md)
- Verification: [verification.md](/.agents/tasks/channel/add-feishu-bind-unmentioned-cooldown/verification.md)
- Related tasks:
  - [Add Feishu bind_channel group access controls and Team-scoped /cot toggle](/.agents/tasks/channel/add-feishu-bind-access-and-cot-controls/README.md)
  - [Feishu conversation-of-thought cards](/.agents/tasks/channel/feishu-cot-conversation-cards/README.md)

## Operator Decisions And Gates

- 2026-12-18 (request 1): Operator requested allowing `bind_channel` to override the unmentioned aggregation window so models (Dispatcher and TeamLeader) can pass it directly when binding a group.
- 2026-12-18 (request 2): Operator added restoring the pre-COT inbound reaction receipt when a Team's COT is `off` so users can tell whether the model received their message.
- 2026-12-18 (scope refinement): Operator ruled verbatim (translated): do not add the extra acknowledge-first reminder; keep only the `Get` → `OnIt` reaction transition on `@`-mentioned messages when COT is `off`.
- 2026-12-18 (final solution / development authorization): Approved via interactive card ("批准方案并开始开发") for per-binding `unmentioned_cooldown_ms` on whole-group `bind_channel` and COT-off `@`-mention `Get` → `OnIt` inbound reactions without changing standing reminders.

## Knowledge Closeout

- Updated `packages/dreamux/skills/dispatcher/dreamux-maintenance/references/builtin-feishu.md`, `docs/usage.md`, `.agents/product/README.md`, `.agents/domains/channel.md`, `packages/channel/feishu-channel/README.md`, `packages/channel/feishu-channel/CLAUDE.md`, `packages/channel/feishu-transport/README.md`, and Rush changefiles for `@excitedjs/feishu-transport`, `@excitedjs/feishu-channel`, and `@excitedjs/dreamux`.
