# Final Technical Design: Per-Binding Unmentioned Cooldown Override and COT-Off Mention Reaction Fallback

## Part 1: Per-Binding `unmentioned_cooldown_ms`

Keep ownership boundaries intact without leaking channel-config batching concepts into `FeishuAccess` (`access.json`):

1. **Tool contract (`packages/channel/feishu-channel/src/tools/routing-tools.ts`, `packages/channel/feishu-channel/src/tools/schema.ts`)**:
   - Add optional `unmentioned_cooldown_ms` (`type: ['integer', 'null']`, `minimum: 0`, `maximum: 2_147_483_647`) to `groupAccessProperties`, exposed on both `bindChannelDef` (Dispatcher) and `leaderBindChannelDef` (TeamLeader).
   - Add `optionalNullableNonNegativeInt(obj, key, max)` in `packages/channel/feishu-channel/src/tools/schema.ts` raising `PublicInvokeFailure` on non-integer, negative, or `> MAX_UNMENTIONED_COOLDOWN_MS` (`2_147_483_647`, Node's 32-bit `setTimeout` ceiling).
   - Reject `unmentioned_cooldown_ms` when `thread_id` is supplied; apply `forbidOtherTeamTopicsInChat: true` for TeamLeader binds whenever any whole-group option (`trust_group`, `require_mention`, or `unmentioned_cooldown_ms`) is passed.
   - Surface `unmentioned_cooldown_ms` (`number | 'inherit'`) and `effective_unmentioned_cooldown_ms` (`number`) in the `bind_channel` result and summary text whenever whole-group options are passed, a cooldown override is active, or a cooldown override changed (including cross-Team reset to inherit).

2. **Durable routing record & store (`packages/channel/feishu-channel/src/routing/document.ts`, `packages/channel/feishu-channel/src/routing/store.ts`, `packages/channel/feishu-channel/src/routing/bindings.ts`, `packages/channel/feishu-channel/src/routing/index.ts`)**:
   - Add optional `unmentioned_cooldown_ms?: number` to `FeishuBindingRecord` (v1-compatible; omitted when inheriting channel default).
   - Validate in `validatedBinding`: absent is valid; present must be a non-negative integer `<= MAX_UNMENTIONED_COOLDOWN_MS` on a `group` row, otherwise fail loud.
   - Share `wholeGroupBindingForTarget(bindings, target)` inside `packages/channel/feishu-channel/src/routing/bindings.ts` so both `groupAccessForTarget(target)` and `unmentionedCooldownMsForTarget(target): number | undefined` apply identical same-Team topic inheritance and cross-Team exact-topic isolation.
   - Extend `FeishuRouting.bind` with optional `unmentionedCooldownMs?: number | null` (same-Team preserve/set/clear, cross-Team reset to inherit, no-op equality check, no unnecessary COT anchor churn when only cooldown changes).

3. **Operations, session & batcher (`packages/channel/feishu-channel/src/routing/operations.ts`, `packages/channel/feishu-channel/src/session/session.ts`, `packages/channel/feishu-channel/src/inbound/pipeline.ts`, `packages/channel/feishu-channel/src/inbound/unmentioned-batcher.ts`)**:
   - Pass `defaultUnmentionedCooldownMs` into `FeishuBindingOperations` to compute `effective_unmentioned_cooldown_ms` without coupling `FeishuAccess` to batching timers.
   - Call `onRouteChanged` (`clearChat`) only when ownership or group access changed; on same-Team cooldown-only rebinds call `onCooldownChanged` (`updateChatCooldown`) to preserve pending buffered entries and reschedule them under the new cooldown without touching another Team's exact-topic buckets; leave no-op same-Team rebinds undisturbed.
   - Pass `unmentionedCooldownMsForTarget(target)` from `FeishuInboundHandle` into `unmentionedBatcher.enqueue(target, expectedTeamName, event, cooldownMs)`.
   - Store per-bucket `cooldownMs` (propagated through `DrainedUnmentionedMessages` for `restore`), monotonic `drainId` per drain so `restore()` only rolls back its own flush record even within the same millisecond, and per-record `expiresAt` on `LastFlushRecord` in `FeishuUnmentionedGroupBatcher`, updating `recordFlush` and `pruneExpiredFlushes` so per-group overrides work accurately even when global `unmentioned_cooldown_ms` is `0` or shorter than a group override.

## Part 2: COT-Off `@`-Mention Inbound Reaction Receipt

1. **Transport & bot reaction removal (`packages/channel/feishu-transport/src/transport/feishu.ts`, `packages/channel/feishu-channel/src/bot.ts`)**:
   - Restore optional `removeReaction?(messageId: string, reactionId: string): Promise<void>` on `FeishuTransport` and `FeishuBot`, implemented in `createFeishuTransport` via `client.im.messageReaction.delete({ path: { message_id: messageId, reaction_id: reactionId } })`. Keeping it optional preserves compatibility with custom transports; callers degrade fail-open if absent.

2. **Inbound reaction tracker (`packages/channel/feishu-channel/src/inbound/reactions.ts`)**:
   - Export `RECEIVED_REACTION_EMOJI = 'Get'` and `IN_PROGRESS_REACTION_EMOJI = 'OnIt'`.
   - Encapsulate the COT-off reaction state machine in one bounded, fail-open `FeishuInboundReactions` collaborator owned by `FeishuChannelSession` (matching the original pre-#347 reply-cleared design without heuristics over display-only `turn.ended` events or widening Core's 4-kind event catalog):
     - `markReceived(messageId, teamName, chatId)`: schedules `addReaction(messageId, 'Get')` asynchronously on a per-message serialized queue (bounded 2s timeout, never awaits on the Core submission critical path). Returns `boolean` indicating whether this call claimed tracking; revives an in-flight `abortMessage` cleanup track on retry while returning `false` for active duplicates.
     - `markInProgress(messageId)`: upgrades `Get` → `OnIt` via add-then-cancel (add `OnIt`, store it, then remove `Get`; if `OnIt` add fails or returns empty id, keep `Get`).
     - `clearMessage(messageId)`: records the message in a bounded reply-wins set (`MAX_PENDING_REACTION_CLEARS = 1024`), removes any stored reaction, and removes any in-flight `addReaction` result immediately upon resolution.
     - `clearTeamChatInProgress(teamName, chatId)`: clears admitted `in_progress` reactions for that Team in that chat when the Team sends a top-level reply without naming `message_id`, leaving pre-admission `received` receipts intact.
     - `abortMessage(messageId)`: cancels/removes `Get` on non-admitted submissions without latching `clearedMessages` so valid retries still show `Get` → `OnIt`.
     - `clearTeam(teamName)` / `close()`: clean up on Team close, `/cot on`, or session teardown; `tracks` is bounded (`MAX_ACTIVE_REACTION_TRACKS = 1024`), releases double-failed tracks immediately, and actively removes reactions on overflow eviction.

3. **Submission signal & session wiring (`packages/channel/feishu-channel/src/feishu-submit.ts`, `packages/channel/feishu-channel/src/inbound/submission.ts`, `packages/channel/feishu-channel/src/session/submitter.ts`, `packages/channel/feishu-channel/src/session/session.ts`, `packages/channel/feishu-channel/src/outbound/index.ts`)**:
   - Add an optional `mentioned?: boolean` boolean on the `kind: 'chat'` branch of `FeishuSubmission` (set to `true` only for `@`-mentioned group submissions, omitted/false for unmentioned batches and DMs). Standing reminders (`CHANNEL_REMINDER`, `UNMENTIONED_GROUP_CHANNEL_REMINDER`) remain untouched.
   - `FeishuTeamSubmitter.submit`: for `submission.kind === 'chat'`, check `isCotOff(teamName, anchor.chatId)`:
     - When mode !== `'off'`: existing COT card path (`cot.beginInboundSubmission`), zero reactions.
     - When mode === `'off'` and `teamName !== null` and `submission.mentioned === true`: skip COT anchor, claim `reactions.markReceived(anchor.messageId, teamName, anchor.chatId)` before `teamSubmit`; if claimed, call `reactions.markInProgress(anchor.messageId)` on `outcome.status === 'submitted'`, `reactions.abortMessage(anchor.messageId)` only on proven non-turn outcomes (`rejected`, `failed`, `stopped`, `duplicate`, `appended`, or shutdown), and `reactions.markUncertain(anchor.messageId)` on `ambiguous`, non-shutdown `error`, or thrown exceptions (keeping `Get` visible until cleared by reply, `/cot on`, Team close, or session close, matching COT's optimistic anchor semantics).
     - When mode === `'off'` and `submission.mentioned !== true`: skip COT anchor and add no reaction.
   - `FeishuOutbound`: after `sendText` (including partial sends with delivered messages) or non-background `sendCard` lands, notify `onReplySent({ chatId, replyToMessageId, explicitReply, teamName })` wired to `clearMessage` (when `replyToMessageId` is present) and `clearTeamChatInProgress` (when `!explicitReply && teamName !== null`, covering both ordinary top-level replies and Collaboration Space replies whose `replyToMessageId` was derived to `root_message_id`).
   - `FeishuChannelSession` Core event listener: clear Team reactions on `team.state` `closed` (and on `/cot on`). Core's 4-kind `ChannelCoreEvent` catalog stays unchanged.

## Verification Plan

- Transport tests (`packages/channel/feishu-transport/tests/transport.test.ts`): `removeReaction` calls `client.im.messageReaction.delete` with `message_id` and `reaction_id`.
- Reaction unit tests (`packages/channel/feishu-channel/tests/feishu-inbound-reactions.test.ts`): `Get` → `OnIt` add-then-cancel order, failed `OnIt` (throw & empty id) keeps `Get`, reply-wins race during `Get` and during `Get` → `OnIt` replacement, `abortMessage` retry revival, `clearTeamChatInProgress` top-level reply clearing, overflow eviction cleanup, fail-open on missing `removeReaction` or API errors, non-blocking admission.
- Batcher, routing-tools, and end-to-end ingress tests (`feishu-unmentioned-batcher.test.ts`, `feishu-routing-tools.test.ts`, `feishu-bind-access-ingress.test.ts`): per-binding `unmentioned_cooldown_ms` override/clear/preserve/cross-Team reset/topic isolation/validation/persistence/restore cooldown preservation, plus COT-off `@`-mention `Get` → `OnIt` → clear on direct reply, top-level Team reply, non-admitted submission, Team close, or `/cot on`, zero reactions on unmentioned batches, zero reactions when COT is `on`, and unchanged reminders.
- Full repo gates: `rush build`, `rush lint`, `rush typecheck`, `rush typecheck:tests`, `rush test`, `rush change --verify --target-branch origin/next --no-fetch`, `node .agents/scripts/check.mjs`, `git diff --check`.
- Docs, KB & maintenance sync: update `packages/dreamux/skills/dispatcher/dreamux-maintenance/`, `docs/usage.md`, `packages/channel/feishu-channel/README.md`, `packages/channel/feishu-channel/CLAUDE.md`, `packages/channel/feishu-transport/README.md`, `.agents/domains/channel.md`, `.agents/product/README.md`, and Rush changefiles for both `@excitedjs/feishu-transport` and `@excitedjs/feishu-channel`.
