# Fix Feishu COT error termination and provider failure parity

## Current state

- Goal: Ensure Feishu COT cards reliably terminate as failed and display error reasons in chronological order across all runtime providers and error paths.
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/channel/fix-feishu-cot-error-termination/requirement.md), revision 2026-12-22.
- Final solution: [Monotonic COT timestamps, explicit error completion, and uniform provider failure parity](/.agents/tasks/channel/fix-feishu-cot-error-termination/technical-design/final.md).
- Solution workflow: Live four-card Feishu wire probe + full provider audit + single-pass final solution approved by operator on 2026-12-22.
- Blockers: None.
- Next action: Wait for required CI checks and operator merge authorization on PR #522.
- Verification: [Live probe evidence, Rush gates, and 3-round independent review adjudication](/.agents/tasks/channel/fix-feishu-cot-error-termination/verification.md).
- Related tasks: Builds on [Feishu conversation-of-thought cards](/.agents/tasks/channel/feishu-cot-conversation-cards/README.md), [Display turn usage summaries](/.agents/tasks/channel/display-turn-usage-summary/README.md), and [Display unAgent speed and cache hit rate in COT usage summary](/.agents/tasks/channel/display-unagent-speed-and-cache-hit-rate/README.md).

## Development approval

- Status: Granted 2026-12-22.
- Card: Solution-approval interactive question card sent 2026-12-22 in the task's Feishu topic, presenting the four-card live probe results (A/B/C/D), full five-provider audit findings, non-goals, and implementation boundary.
- Approving response, 2026-12-22: "批准并开始开发 (Recommended)".
- Approved requirement: [requirement.md](/.agents/tasks/channel/fix-feishu-cot-error-termination/requirement.md)
- Approved solution: [final.md](/.agents/tasks/channel/fix-feishu-cot-error-termination/technical-design/final.md)
- Approved implementation boundary: `@excitedjs/dreamux-types`, `@excitedjs/feishu-transport`, `@excitedjs/feishu-channel`, `@excitedjs/agent-runtime-unagent`, `@excitedjs/agent-runtime-pi`, `@excitedjs/agent-runtime-codex`, `@excitedjs/agent-runtime-antigravity`, `@excitedjs/agent-runtime-claude-code`, `.agents/` KB updates, and Rush change files.

## Delivery

- Implementation review: Independent 3-round read-only review (`gpt-astra`) returned `APPROVE` with zero remaining findings; full adjudication recorded in [verification.md](/.agents/tasks/channel/fix-feishu-cot-error-termination/verification.md).
- Pull request: [#522](https://github.com/excitedjs/dreamux/pull/522)
- Knowledge closeout: Updated `.agents/domains/channel.md` (monotonic COT timestamps + `RUN_ERROR` followed by `completeCot({ reason: 'error' })`), `.agents/domains/provider-runtime.md` (uniform `turn.ended` failure/interruption/startup-rollback contract across all five providers plus Claude `command_failed` and Codex null-error failure handling), and `.agents/product/README.md` (runtime crash/timeout vs deliberate stop vs startup failure display semantics). Config/state maintenance skill: N/A (no config or persisted state format changed).
- Release notes: Patch Rush change files generated for the 8 modified published packages.
