# Improve Feishu reply depth and quality

## Current state

- Goal: Eliminate the reply-quality gap between Dreamux Feishu turns and direct TUI/Desktop turns caused by MCP-only reply routing and group-chat framing
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/channel/improve-feishu-reply-quality/requirement.md)
- Final solution: [Final technical solution](/.agents/tasks/channel/improve-feishu-reply-quality/technical-design/final.md)
- Verification: [Verification record](/.agents/tasks/channel/improve-feishu-reply-quality/verification.md)
- Solution review Issue: Not created.
- Blockers: None.
- Next action: None.
- Related tasks: [Refine the model-facing surfaces of the TeamLeader](/.agents/tasks/mcp/refine-model-facing-surfaces/README.md), [Refine the ask_user_question card](/.agents/tasks/channel/refine-ask-user-question-card/README.md).

## Operator decisions

- 2026-12-15 (interactive card — overall fix direction): Operator selected `"保持仅 reply 工具，只优化提示与措辞"` (keep MCP `reply`-only outbound delivery; optimize prompts and tool-description wording only).
- 2026-12-15 (interactive card — wording confirmation and development authorization): Operator selected `"确认，按此修改并进入开发 (Recommended)"`, approving the exact wording of `CHANNEL_REMINDER`, `replyDef`, and `askUserQuestionDef` (including narrowing PR #380 R5's group-audience wording) and authorizing `implementation`.
- 2026-12-15 (interactive card — PR #509 review adjudication): Operator selected `"保持当前文案，仅修 2 处小 nit (Recommended)"`, confirming the current wording stands without restoring group-chat `other sources` / `machine-local paths` restrictions (as the observed compression occurred in `chat_type="group"` topics) and authorizing only the `README.md` `Next action` and Rush change-file trailing-newline fixes.

## Development approval

- Status: Granted on 2026-12-15 via interactive confirmation card (`"确认，按此修改并进入开发 (Recommended)"`).
- Approved implementation boundary: Update `CHANNEL_REMINDER` (`packages/channel/feishu-channel/src/feishu-submit.ts`), `replyDef` (`packages/channel/feishu-channel/src/tools/messaging-tools.ts`), `askUserQuestionDef` (`packages/channel/feishu-channel/src/tools/ask-user-question.ts`), focused contract tests in `packages/channel/feishu-channel/tests/`, Rush change file for `@excitedjs/feishu-channel`, and affected KB records (`.agents/domains/channel.md`). No Core, runtime, schema, routing, or outbound delivery logic changes.

## Delivery

- Pull request: https://github.com/excitedjs/dreamux/pull/509
- Knowledge closeout: Complete ([channel domain](/.agents/domains/channel.md), [verification](/.agents/tasks/channel/improve-feishu-reply-quality/verification.md)).
