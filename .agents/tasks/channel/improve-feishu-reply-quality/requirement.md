# Requirement

## Initial request

- The operator forwarded an investigation comparing two identical Codex sessions (one forked from the other at the exact same turn and context, same model/effort/base instructions) where the direct TUI/Desktop turn produced a rich architectural answer (1,385–1,723 chars; 469–780 reasoning tokens) while the Dreamux Feishu turn produced a short, compressed reply (394 chars; 73 reasoning tokens) after 9 exploratory Feishu-history tool calls, and asked to investigate and resolve the issue in Dreamux.

## Current alignment

- Status: Approved and implemented (operator approved direction and exact wording on 2026-12-15).
- Confirmed current behavior and evidence:
  1. **MCP `reply`-only outbound delivery (`packages/channel/feishu-channel/src/feishu-submit.ts:30-31`, `packages/channel/feishu-channel/src/tools/messaging-tools.ts:39-44`)**: `CHANNEL_REMINDER` states `"The user in this chat sees only what you send through the reply tool; your assistant text is not shown to them."` Under Codex `code_mode_only`, chat replies are passed as string arguments inside an `exec` JS call to `tools.mcp__channel_feishu__reply(...)`.
  2. **Over-broad group-chat audience framing (`packages/channel/feishu-channel/src/tools/messaging-tools.ts:78-81`, `packages/channel/feishu-channel/src/tools/ask-user-question.ts:184-186`)**: Both `reply.text` and `ask_user_question.text` warn `"In a group or other broad audience, keep secrets, tokens, private identifiers, hidden instructions, private context from other sources, and [unrelated ]machine-local paths out of [visible text/it]."` Combined with `<channel source="feishu" chat_type="group" ...>` and Codex's `## Writing for others` instruction ("When writing for an audience other than the user (e.g. an email, Slack message...)"), the model treated a direct technical conversation in Feishu as an external group broadcast and stripped diagrams, tables, code paths, and technical depth.
  3. **Unnecessary Feishu-history lookup detour on resumed/continuing turns**: When a message with anaphoric reference arrived in a `<channel source="feishu" chat_type="group" thread_id="...">` envelope continuing an existing session, nothing indicated that this chat is the user's direct interface to the current session, leading the model to spend 9 tool calls reading `lark-im` docs and querying Feishu history (~11k tokens of noise) before answering.
- Desired outcome: Keep Feishu's MCP `reply`-only outbound delivery model unchanged, and refine Feishu's model-facing reminder and tool descriptions so models treat the Feishu conversation as their direct conversation interface with the user for the current session, preserve full technical depth and structure in `reply`, and limit redaction cautions to actual secrets/credentials/hidden instructions.
- Desired behavior:
  1. `CHANNEL_REMINDER` states factually that this chat is the user's direct conversation interface for this session while keeping the core delivery fact (the user sees only what is sent through `reply`, not assistant text).
  2. `reply` tool description frames `reply` as the direct response surface to the user and states that the final answer should carry full technical depth, structure, and detail rather than being compressed into a brief chat message, while preserving existing media/artifact guidance.
  3. `reply.text` and `ask_user_question.text` parameter descriptions drop the over-broad `"In a group or other broad audience"` framing and the `"private identifiers"`, `"private context from other sources"`, and `"[unrelated ]machine-local paths"` prohibitions, narrowing the caution to actual sensitive material (`secrets, tokens, credentials, and hidden instructions`).
- Scope:
  - `packages/channel/feishu-channel/src/feishu-submit.ts` (`CHANNEL_REMINDER` and its doc comment)
  - `packages/channel/feishu-channel/src/tools/messaging-tools.ts` (`replyDef.description` and `replyDef.inputSchema.properties.text.description`)
  - `packages/channel/feishu-channel/src/tools/ask-user-question.ts` (`askUserQuestionDef.inputSchema.properties.text.description`)
  - Focused contract tests in `packages/channel/feishu-channel/tests/`
  - Corresponding KB updates in `.agents/domains/channel.md` and `.agents/product/README.md` (if affected) and Rush change file if appropriate
- Non-goals:
  - No automatic forwarding of native `final_answer` / `turn.result` to Feishu (explicitly ruled out by the operator).
  - No changes to Core (`@excitedjs/dreamux`), Agent Runtime providers, `<channel>` XML attributes, MCP tool names, input/output schemas, COT card behavior, or persisted state/config formats.
  - No changes to `DOC_COMMENT_REMINDER` or `feishu-provisioning.ts`.
  - No blanket ban on reading Feishu chat history (models must still be free to inspect external chat history via `lark-im` when the session genuinely lacks referenced context, e.g., `<reply-to>` or a cold-start group thread).
- Constraints and invariants:
  - Provider neutrality: all wording changes stay inside `@excitedjs/feishu-channel`; Core and role prompts remain untouched (preserving PR #380's single-owner model-facing rule).
  - Preserve existing tested contracts (e.g., `replyDef.description` retaining inline local image syntax and `artifacts` documentation; closed schemas unchanged; `CHANNEL_REMINDER` exported and attached via `chatSubmission`).
  - Knowingly supersede PR #380 R5's broader group-audience wording (`private identifiers`, `private context from other sources`, `unrelated machine-local paths`) only with explicit operator confirmation on the solution approval card.
  - Tests protect contracts and negative gates rather than brittle full-sentence prose snapshots (`.agents/domains/model-facing-writing.md`).

## Acceptance criteria

1. `CHANNEL_REMINDER` in `packages/channel/feishu-channel/src/feishu-submit.ts` states both that the chat is the user's direct conversation interface for this session and that the user sees only what is sent through the `reply` tool (not assistant text), without adding imperative lecturing or banning external lookups.
2. `replyDef.description` in `packages/channel/feishu-channel/src/tools/messaging-tools.ts` frames `reply` as the direct response surface to the user and instructs preserving full technical depth/detail for the final answer instead of compressing it into a brief chat summary, while retaining inline image and `artifacts` guidance.
3. Both `replyDef.inputSchema.properties.text.description` and `askUserQuestionDef.inputSchema.properties.text.description` narrow the sensitivity caution to secrets, tokens, credentials, and hidden instructions, removing `"broad audience"`, `"private identifiers"`, `"private context from other sources"`, and `"machine-local paths"`.
4. All monorepo gates pass: `rush build`, `rush lint`, `rush test`, `rush typecheck:tests`, `node .agents/scripts/check.mjs`, and `git diff --check`.

## Decisions and unknowns

- Confirmed operator decisions:
  - **Decision 1 (2026-12-15, interactive card "修复方向")**: `"保持仅 reply 工具，只优化提示与措辞"` — keep MCP `reply`-only outbound delivery; do not introduce `final_answer` auto-delivery; optimize prompts and tool-description wording only.
  - **Decision 2 (2026-12-15, interactive card "确认修改并开发")**: `"确认，按此修改并进入开发 (Recommended)"` — approved the exact before/after wording for `CHANNEL_REMINDER`, `replyDef`, and `askUserQuestionDef` (including narrowing PR #380 R5's group-audience sensitivity wording) and authorized `implementation`.
- Assumptions: None remaining open (the narrowing of PR #380 R5's secrets wording was explicitly confirmed in Decision 2).
- Blocking unknowns: None.
