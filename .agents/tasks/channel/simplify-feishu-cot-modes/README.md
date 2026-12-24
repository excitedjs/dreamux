# Simplify Feishu COT modes to off/on/verbose and support Dispatcher /cot

## Current state

- Goal: Unify Feishu COT display modes around off/on/verbose, default trust_group and require_mention=false Teams to off, support /cot for both Teams and the Dispatcher, and simplify the COT policy plumbing
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/channel/simplify-feishu-cot-modes/requirement.md)
- Final solution: [Final technical design](/.agents/tasks/channel/simplify-feishu-cot-modes/technical-design/final.md)
- Verification: [Verification and review adjudication](/.agents/tasks/channel/simplify-feishu-cot-modes/verification.md)
- Solution review Issue: Not created.
- Blockers: None.
- Next action: Open pull request targeting `next`, wait for CI and external review, and obtain operator merge authorization on an interactive card.
- Related tasks:
  - `builds-on` [Add Feishu bind_channel group access controls and Team-scoped /cot toggle](/.agents/tasks/channel/add-feishu-bind-access-and-cot-controls/README.md)

## Development approval

- Status: Granted (2026-12-24).
- Approval record: Operator explicitly approved the final requirement and simplified technical design on the interactive confirmation card in the bound conversation (after clarifying that both `trust_group: true` and `require_mention: false` default to `off` and confirming explicit `/cot` overrides always take precedence).
- Approved implementation boundary: `@excitedjs/feishu-channel` source and tests, user docs (`docs/usage.md`), `dreamux-maintenance` Feishu reference, KB updates, and Rush change files; no Core/CLI/`dreamux-types`/`feishu-transport` changes.

## Delivery

- Pull request: https://github.com/excitedjs/dreamux/pull/526
- Knowledge closeout: Completed (2026-12-24) — updated `.agents/product/README.md`, `.agents/domains/channel.md`, `packages/channel/feishu-channel/CLAUDE.md`, `packages/channel/feishu-channel/README.md`, `docs/usage.md`, and `packages/dreamux/skills/dispatcher/dreamux-maintenance/references/builtin-feishu.md`.
