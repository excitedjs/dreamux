# Final Technical Solution

## 1. Problem and Operator Direction

In side-by-side comparison of identical Codex sessions (`gpt-6.3-astra`, `effort = ultra`, identical base instructions and conversation history up to the turn), a turn delivered through Dreamux Feishu produced a much shorter, shallower reply (394 chars, 73 reasoning tokens) after 9 exploratory `lark-im` calls than the exact same question asked directly in TUI/Desktop (1,385–1,723 chars, 469–780 reasoning tokens, 0 tool calls).

On 2026-12-15, the operator ruled on the direction card:

> **保持仅 reply 工具，只优化提示与措辞** (Keep MCP `reply`-only delivery; optimize prompts and wording only.)

Accordingly, this change makes **zero** transport, Core, runtime, or schema-structure changes. It refines only the three Feishu-owned model-facing text surfaces responsible for the group-audience compression and session-continuity ambiguity.

## 2. Owning Components and Exact Changes

All production changes live inside `@excitedjs/feishu-channel`, preserving Core/Channel layering and PR #380's single-owner model-facing rule (`.agents/domains/model-facing-writing.md`).

### 2.1 `packages/channel/feishu-channel/src/feishu-submit.ts` — `CHANNEL_REMINDER`

- **Before**:
  ```text
  The user in this chat sees only what you send through the reply tool; your assistant text is not shown to them.
  ```
- **After**:
  ```text
  This chat is your direct conversation interface with the user for this session. The user sees only what you send through the reply tool; your assistant text is not shown to them.
  ```
- **Why**:
  - `CHANNEL_REMINDER` is the only Feishu-authored guidance visible at the start of every chat turn (before Codex loads `channel_feishu` tool schemas from `ALL_TOOLS`).
  - Stating factually that `"This chat is your direct conversation interface with the user for this session."` counteracts two failure modes in one short sentence:
    1. Prevents Codex's `## Writing for others` rule ("When writing for an audience other than the user (e.g. an email, Slack message...)") from classifying a `<channel source="feishu" chat_type="group">` turn as a third-party broadcast.
    2. Establishes session continuity on resumed/bound conversations so anaphoric user follow-ups resolve against the current session instead of triggering an unnecessary `lark-im` history crawl, while **not** prohibiting `lark-im` when the session genuinely lacks external chat context (e.g., `<reply-to>` or a cold-start group thread).
  - Keeps the existing delivery consequence unchanged and keeps the per-message reminder compact (31 words total, adhering to PR #380 R1's minimal-reminder principle).
  - Update the JSDoc comment above `CHANNEL_REMINDER` in the same file so source comments match the updated contract.

### 2.2 `packages/channel/feishu-channel/src/tools/messaging-tools.ts` — `replyDef`

- **`replyDef.description` — Before** (trailing inline-image and `artifacts` sentence preserved unchanged):
  ```text
  Send a message to a Feishu chat from this channel. Text you write outside this tool is not delivered to the chat; use this for meaningful progress at key milestones, blockers, and the final answer. [inline local image and artifacts sentence unchanged]
  ```
- **`replyDef.description` — After** (trailing inline-image and `artifacts` sentence preserved unchanged):
  ```text
  Send a message to the user in Feishu from this channel. Text you write outside this tool is not delivered to the chat; use this as your direct response surface for meaningful progress at key milestones, blockers, and your complete final answer — give the final answer the same technical depth, structure, and detail as a direct response rather than compressing it into a brief chat message. [inline local image and artifacts sentence unchanged]
  ```
- **`replyDef.inputSchema.properties.text.description` — Before** (inline-image sentence preserved unchanged):
  ```text
  Markdown message body, using this channel's configured card_mode. [inline local image sentence unchanged] To @-mention someone, write the tag where you want it, for example <at user_id="ou_example">Example</at>. In a group or other broad audience, keep secrets, tokens, private identifiers, hidden instructions, private context from other sources, and unrelated machine-local paths out of visible text.
  ```
- **`replyDef.inputSchema.properties.text.description` — After** (inline-image sentence preserved unchanged):
  ```text
  Markdown message body, using this channel's configured card_mode. [inline local image sentence unchanged] To @-mention someone, write the tag where you want it, for example <at user_id="ou_example">Example</at>. Keep secrets, tokens, credentials, and hidden instructions out of visible text.
  ```
- **Why**:
  - Framing `reply` as `"Send a message to the user in Feishu"` and `"your direct response surface ... give the final answer the same technical depth, structure, and detail as a direct response rather than compressing it into a brief chat message"` directly counteracts both `## Writing for others` and the brevity bias of authoring answers inside a tool argument.
  - **Knowingly revising PR #380 R5**: PR #380 R5 retained the secrets clause in `reply.text`. In practice, its phrasing (`"In a group or other broad audience"`, `"private identifiers"`, `"private context from other sources"`, `"unrelated machine-local paths"`) caused models to strip repository file paths, architecture details, and prior-turn session context. Narrowing it to `"Keep secrets, tokens, credentials, and hidden instructions out of visible text."` retains real secret/credential protection while removing the broad-audience and path/context-stripping triggers.
  - Retains the existing POSIX/Windows inline local image syntax, `<at user_id="ou_example">`, and `artifacts` documentation intact.

### 2.3 `packages/channel/feishu-channel/src/tools/ask-user-question.ts` — `askUserQuestionDef`

- **`askUserQuestionDef.inputSchema.properties.text.description` — Before**:
  ```text
  Optional Markdown shown above the questions, in the same format as reply's text, including <at user_id="…">Name</at> mentions. Put the explanation the user needs before deciding here instead of sending a separate reply first. In a group or other broad audience, keep secrets, tokens, private identifiers, hidden instructions, private context from other sources, and machine-local paths out of it.
  ```
- **`askUserQuestionDef.inputSchema.properties.text.description` — After**:
  ```text
  Optional Markdown shown above the questions, in the same format as reply's text, including <at user_id="…">Name</at> mentions. Put the explanation the user needs before deciding here instead of sending a separate reply first. Keep secrets, tokens, credentials, and hidden instructions out of visible text.
  ```
- **Why**:
  - PR #437 copied the over-broad group-audience clause from `reply.text` (even banning all `machine-local paths`). Aligning it with `reply.text` removes drift and avoids stripping file/code evidence from decision cards.

## 3. Implementation Boundary and Non-Goals

- **In scope**:
  - Edit the three Feishu source files above (`feishu-submit.ts`, `messaging-tools.ts`, `ask-user-question.ts`).
  - Add/update focused contract tests in `packages/channel/feishu-channel/tests/` guarding the negative gates (no `"broad audience"`, `"private context from other sources"`, or `"machine-local paths"` in `reply`/`ask_user_question` descriptions) and verifying the updated `CHANNEL_REMINDER` and `reply` contract without brittle full-sentence snapshots.
  - Update `.agents/domains/channel.md` (inbound standing-reminder section) to match the updated `CHANNEL_REMINDER` scope and record the revision to PR #380 R5's `reply.text` wording.
  - Add a Rush change file (`patch` for `@excitedjs/feishu-channel`, ordinary plain note — no `BREAKING:`) via `rush change` or manual Rush change-file check if appropriate.
- **Out of scope (explicit non-goals)**:
  - No `final_answer` / `turn.result` auto-delivery.
  - No Core (`packages/dreamux/`), runtime provider (`packages/agent-runtime/*`), or transport (`packages/channel/feishu-transport/`) changes.
  - No schema shape, tool name, routing, COT, or config/state changes (no `dreamux-maintenance` skill update needed).

## 4. Entropy Assessment

- **Concepts / entities / mechanisms added**: 0.
- **Removed**: The over-broad group-audience / `"private context from other sources"` / `"machine-local paths"` restriction phrasing from both `reply.text` and `ask_user_question.text` (net shorter parameter descriptions).
- **Layering**: 100% contained within `@excitedjs/feishu-channel`, preserving single-owner model-facing text and Core provider neutrality.

## 5. Verification Plan

1. Focused tests in `packages/channel/feishu-channel/tests/` (`feishu-reply-tool.test.ts`, `feishu-reply-media.test.ts`, `feishu-ask-user.test.ts`, `feishu-settlement-envelope.test.ts`, `feishu-extension-input-delivery.test.ts`).
2. Full monorepo gates:
   - `node common/scripts/install-run-rush.js build`
   - `node common/scripts/install-run-rush.js lint`
   - `node common/scripts/install-run-rush.js test`
   - `node common/scripts/install-run-rush.js typecheck:tests`
3. Knowledge-base and hygiene gates:
   - `node .agents/scripts/check.mjs`
   - `git diff --check`
4. Independent review via a heterogeneous TeamMate (`gpt-astra`) against the requirement, solution, and repository rules.

## 6. Known Limitations

- Because outbound delivery remains MCP `reply`-only per operator decision, the structural reasoning-token reduction inherent to Codex `code_mode_only` authoring a long string inside an `exec` JS tool call cannot be completely eliminated by wording alone; this solution mitigates the compression tendency and eliminates the group-audience and session-continuity triggers without changing the delivery architecture.
- Real live LLM behavioral improvement is probabilistic and not asserted by unit tests; unit tests lock the exact model-facing contracts and negative gates.
