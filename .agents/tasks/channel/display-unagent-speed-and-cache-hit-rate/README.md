# Display unAgent speed and cache hit rate in COT usage summary

## Current state

- Goal: Carry cumulative generation speed and prompt-cache hit counters from unAgent through neutral token.usage activity into the Feishu COT usage summary line
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/channel/display-unagent-speed-and-cache-hit-rate/requirement.md)
- Final solution: [Final technical solution](/.agents/tasks/channel/display-unagent-speed-and-cache-hit-rate/technical-design/final.md)
- Solution review Issue: Omitted (small additive cross-repo feature with direct operator card approval).
- Blockers: None.
- Next action: None.
- Verification: [Commands, coverage, and residual risk](/.agents/tasks/channel/display-unagent-speed-and-cache-hit-rate/verification.md).
- Related tasks: Builds on [Display turn usage summaries](/.agents/tasks/channel/display-turn-usage-summary/README.md) and [Feishu conversation-of-thought cards](/.agents/tasks/channel/feishu-cot-conversation-cards/README.md).

## Development approval

- Status: Granted against the linked requirement and final solution.
- Source: Operator selected "批准并开始实现 (Recommended)" on the renewed development-authorization card on 2026-12-22T13:28:51+08:00 (after earlier selecting compact format "紧凑风格" on 2026-12-22T13:18:57+08:00 and confirming session-cumulative speed average "会话累计平均" on 2026-12-22T13:15:28+08:00).
- Approved implementation boundary: Optional `cache` and `speed` fields on `RuntimeActivity['token.usage']`, paired live and replay accumulation in `@excitedjs/agent-runtime-unagent`, compact-style formatting in `@excitedjs/feishu-channel`, unit tests, Rush change files, independent review, `.agents/` knowledge closeout, and PR submission targeting `next` (excluding merge).

## Delivery

- Pull request: [#520](https://github.com/excitedjs/dreamux/pull/520).
- Independent review: Round 1 `REQUEST_CHANGES` (half-up rounding arithmetic order in `card.ts` + multi-turn persistence assertion in `rpc-and-runtime.test.ts`); both findings accepted and resolved; Round 2 holistic re-review `APPROVE` with no remaining findings.
- Knowledge closeout: Complete. Updated [Observing agents](/.agents/product/README.md#observing-agents), [Native Turn Usage Activity](/.agents/domains/provider-runtime.md#native-turn-usage-activity), and [unAgent External Provider](/.agents/domains/provider-runtime.md#unagent-external-provider).
- Unchanged owners: `.agents/domains/channel.md`, config/state/maintenance references, directory `CLAUDE.md`, `.agents/glossary.md`, and `.agents/root.md` are N/A because no channel routing/redaction invariant, persisted config/state format, glossary term, or root routing changed.
- Release notes: Generated additive `minor` Rush change files for `@excitedjs/dreamux-types`, `@excitedjs/agent-runtime-unagent`, and `@excitedjs/feishu-channel` (no `BREAKING:` or `Rebuild:` impact).
- Coverage limit: Live verification against an updated `unagent-daemon` binary emitting `timing.generationMs` awaits release of companion PR [unagent-dev/unagent#25](https://github.com/unagent-dev/unagent/pull/25); live Feishu UI rendering and live model-gated Codex suites were not exercised locally.
