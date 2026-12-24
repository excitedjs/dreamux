# Simplify Feishu COT token usage summary format

## Current state

- Goal: Shorten the Feishu COT token usage summary line labels to ctx, total/in/out, and lowercase cache while preserving all counters and omission semantics
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/channel/simplify-feishu-cot-usage-summary/requirement.md)
- Final solution: [Final technical solution](/.agents/tasks/channel/simplify-feishu-cot-usage-summary/technical-design/final.md)
- Solution review Issue: Omitted (small display-only formatting change with direct operator card approval).
- Blockers: None.
- Next action: Open pull request targeting `next`, wait for required CI, and request operator merge authorization via interactive card.
- Verification: [Commands, coverage, and residual risk](/.agents/tasks/channel/simplify-feishu-cot-usage-summary/verification.md).
- Related tasks: Builds on [Display turn usage summaries](/.agents/tasks/channel/display-turn-usage-summary/README.md) and [Display unAgent speed and cache hit rate in COT usage summary](/.agents/tasks/channel/display-unagent-speed-and-cache-hit-rate/README.md).

## Development approval

- Status: Granted against the linked requirement and final solution.
- Source: Operator selected "批准并开始实现 (Recommended)" on the solution-approval interactive card on 2026-12-24T14:37:45+08:00.
- Approved implementation boundary: Update `tokenUsageSummary()` in `packages/channel/feishu-channel/src/cot/card.ts` to render `ctx <value> | total=<count> in=<count> out=<count>` with optional `| <rate> tok/s` and `| cache <percent>%`; update affected unit/integration tests in `@excitedjs/feishu-channel`; update `.agents/product/README.md`; add a Rush `patch` change file for `@excitedjs/feishu-channel`; run local verification, independent review, and `.agents/` knowledge closeout; and open a PR targeting `next` (excluding merge). No changes to `RuntimeActivity['token.usage']`, runtime providers, Core projection, or persisted config/state.

## Delivery

- Pull request: Pending creation targeting `next`.
- Independent review: Approved (`APPROVE`) by `gpt-astra` (`tm-reviewer-cot-usage-p8mv0`) with zero unresolved blocking findings after full diff review, 3,300-case differential check, `.agents/product/README.md` update, and clean full-monorepo `rush test`.
- Knowledge closeout: Complete. Updated [Observing agents](/.agents/product/README.md#observing-agents).
- Unchanged owners: `.agents/domains/`, directory `CLAUDE.md`, `.agents/glossary.md`, `.agents/root.md`, and config/state maintenance references are N/A because only Feishu COT display-layer label formatting changed (no routing/redaction invariant, runtime contract, persisted config/state, glossary term, or root routing changed).
- Release notes: Generated Rush `patch` change file for `@excitedjs/feishu-channel` (no `BREAKING:` or `Rebuild:`).
