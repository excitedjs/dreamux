# Verification: Per-Binding Unmentioned Cooldown Override and COT-Off Mention Reaction Fallback

## Automated Verification

- Verification:
  - `@excitedjs/feishu-transport`: `removeReaction` transport unit test verifies `client.im.messageReaction.delete` with `message_id` and `reaction_id`.
  - `@excitedjs/feishu-channel`:
    - `tests/feishu-inbound-reactions.test.ts`: verifies `Get` → `OnIt` add-then-cancel order, failed/empty `OnIt` keeping `Get`, reply-wins races during `Get` and `Get` → `OnIt` replacement, `abortMessage` retry revival during async removal, `clearTeamChatInProgress` top-level chat reply clearing without disturbing pre-admission `Get` or other chats, live-`OnIt` overflow eviction cleanup, double-failure zero-leak release, and fail-open behavior without `removeReaction`.
    - `tests/feishu-unmentioned-batcher.test.ts`: verifies per-target cooldown shorter/longer than global default, non-zero per-target cooldown when global cooldown is `0`, `0` override when global cooldown is `60_000`, `pruneExpiredFlushes` preserving longer per-target records past global expiry, and `drain` + `restore` honoring `previousFlushAt` cooldown deadlines without turning failed drains into new flushes.
    - `tests/feishu-routing-tools.test.ts`: verifies Dispatcher and TeamLeader `bind_channel` forwarding `unmentioned_cooldown_ms` (integer and `null`), summary formatting, topic-bind rejection, bounds validation (`0..2_147_483_647`), and TeamLeader `forbidOtherTeamTopicsInChat`.
    - `tests/feishu-bind-access-ingress.test.ts`: verifies end-to-end per-group cooldown cadence, same-Team preserve with snapshot echo, `null` reset, cross-Team takeover reset with snapshot echo, same-Team exact-topic inheritance vs cross-Team exact-topic isolation, reload persistence, corrupt-file fail-loud, pipeline `restore` cooldown preservation, and COT-off `@`-mention `Get` → `OnIt` clearing on direct reply, top-level Team reply, fast reply before submit ack, non-admitted submission, duplicate preservation, retry recovery, zero reactions on unmentioned batches and COT-on turns, and unchanged standing reminders.
  - Independent read-only review conducted across multiple rounds by a separate `gpt-astra` reviewer TeamMate using real Core `AgentService`, `TurnManager`, `AdmissionLedger`, and `FakeCodexRpcClient` replays; all blocking findings resolved and verified.
  - Full workspace gates run locally on `next` after #512 merged: `rush build`, `rush typecheck`, `rush typecheck:tests`, `rush lint`, `rush test`, `rush change --verify --target-branch origin/next --no-fetch`, `node .agents/scripts/check.mjs`, `git diff --check`, and mandatory pre-commit gitleaks / internal-content hooks.

## Coverage Limits

- Coverage limit: Live Feishu Open Platform `im.v1.messageReaction.delete` and visual emoji rendering were verified against fake SDK clients and transport stubs rather than against a live production Feishu tenant; no live host access policies, configs, or running services were modified.
- Coverage limit: Because Core's locked 4-kind `ChannelCoreEvent` catalog carries no per-submission settlement identity, `OnIt` is cleared by outbound reply (direct `message_id` or top-level Team reply in the same chat), non-admitted submission, `/cot on`, Team close, or session close (matching the pre-#347 design). If a runtime finishes an explicit `@`-mention completely silently with zero reply, `OnIt` clears on the Team's next reply in that chat, `/cot on`, Team close, or session close.
