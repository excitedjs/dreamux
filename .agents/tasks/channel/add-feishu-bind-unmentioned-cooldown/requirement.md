# Requirement: Per-Binding Unmentioned Cooldown Override and COT-Off Mention Reaction Fallback

## Problem Statement

1. PR #512 introduced whole-group `require_mention: false` on Feishu `bind_channel` with per-conversation unmentioned aggregation (`FeishuUnmentionedGroupBatcher`: 5s debounce, 15s max wait, and a channel-global `unmentioned_cooldown_ms` default of 60,000 ms). Different groups bound to different Teams on one Feishu channel cannot currently override their own aggregation cooldown interval from `bind_channel`.
2. PR #512 also introduced Team-scoped `/cot off` and default-off COT for `require_mention: false` Teams. Because PR #347 removed the original inbound `Get` → `OnIt` reaction receipt when COT cards took over, disabling COT for a Team leaves users who `@`-mention the bot with no visible receipt that the model received their message.

## Requested Behavior

### Part 1: Per-binding `unmentioned_cooldown_ms` on `bind_channel`

1. Expose optional `unmentioned_cooldown_ms` (`integer | null`, `0 <= ms <= 2_147_483_647`) on both Dispatcher `bind_channel` and TeamLeader `bind_channel` for whole-group bindings (omit `thread_id`).
2. Follow the same tri-state and handover semantics as `require_mention`:
   - Non-negative integer: override this whole-group binding's unmentioned aggregation cooldown.
   - `null`: clear the binding-level override and inherit the channel-level `unmentioned_cooldown_ms` (default 60,000 ms).
   - Omitted (`undefined`): preserve the override on a same-Team rebind; reset to inherit channel default when binding a different Team.
3. Preserve topic/ownership invariants:
   - Reject `unmentioned_cooldown_ms` on topic binds (`thread_id` supplied).
   - Refuse TeamLeader whole-group options when another Team owns an exact topic in the chat.
   - Same-Team exact topics inherit the parent whole-group override; another Team's exact topics remain isolated.
   - Persist optionally on the `group` binding row in `feishu-routing.<channel>.json` (v1 backward-compatible, no migration).
   - Clear active batcher queues on ownership/access transitions; on same-Team cooldown-only rebinds, preserve buffered entries and reschedule pending timers under the new cooldown (and leave no-op same-Team rebinds undisturbed).
   - Echo both the configured override (`unmentioned_cooldown_ms`) and effective cooldown (`effective_unmentioned_cooldown_ms`) in the `bind_channel` result and summary text whenever whole-group options are passed, a cooldown override is active, or a cooldown override changed (including cross-Team reset to inherit).

### Part 2: COT-off `@`-mention inbound reaction receipt

1. When an `@`-mentioned chat message is submitted to a Team whose effective COT mode is `off` (either via explicit `/cot off` or default-off from `require_mention: false`), restore the `Get` → `OnIt` inbound reaction lifecycle on that message's `message_id`:
   - Add `Get` (`RECEIVED_REACTION_EMOJI`) when submission begins.
   - Once Core admits (`submitted`) the turn, switch `Get` → `OnIt` (`IN_PROGRESS_REACTION_EMOJI`) using add-then-cancel so there is no zero-reaction gap.
   - Clear the active reaction (`removeReaction`) when:
     - the bot sends a text reply or interactive card replying to that `message_id` (reply-wins guarantee, including racing clears), OR
     - the Team sends a top-level reply in the same chat without naming a `message_id` (clearing already-admitted `OnIt` receipts in that chat while leaving pre-admission `Get` receipts intact), OR
     - the submission is not admitted (`abortMessage` without latching reply-wins so retries still get `Get` → `OnIt`), OR
     - the Team closes, `/cot on` is enabled, or the session closes.
   - Keep all reaction I/O fail-open, deadline-bounded, and strictly non-blocking with respect to Core inbound admission (preserving the issue #63 non-blocking inbound gate).
2. Do **not** add inbound reactions on unmentioned group batches, document comments, or turns where COT is `on` (`standard` or `public_progress`).
3. Do **not** modify `CHANNEL_REMINDER` or `UNMENTIONED_GROUP_CHANNEL_REMINDER` (per explicit operator ruling).

## Out of Scope

- Changing `channels.json` global schema or removing `channels.json`'s `unmentioned_cooldown_ms`.
- Modifying standing channel reminders.
- Adding slash-command flags to `/bind`.
- Modifying live host configuration, releasing packages, or restarting running services.
