# Requirement

## Initial request

Assigned task (three features on a feature branch targeting `next`, with tests, user docs, and applicable Rush change files):

1. Expose an optional explicit trusted-group choice at Feishu `bind_channel` time so an authorized operator opting in for a whole group lets ordinary human members interact without individual `allow_users`/pairing; binding alone must not imply trust.
2. Allow an authorized binder to specify whether `@mention` is required for this group, distinguishing omitted/inherit, `true`, and `false`, leaving other groups and DMs unchanged, and verifying both the actual ingress path and the gate.
   - For both (1) and (2): use owning store APIs (not operational live-file edits), respect explicit `block`/owner boundaries, avoid privilege escalation through group members, peer bots, topic-only binds, or Teams' existing tool access; make failed, repeated, rebind/unbind, legacy, and restart cases predictable and documented.
3. Support `/cot on` and `/cot off` (and show current status) scoped to the addressed Team rather than every Team on the Feishu channel. Output/display preference only; final replies unaffected; test team isolation, authorization, and on/off behavior.

## Current alignment

- Status: Requirement converged across all three features; ready for final technical-solution confirmation and development authorization.
- Confirmed current behavior and evidence:
  - **Binding tools (`packages/channel/feishu-channel/src/tools/routing-tools.ts`, `registry.ts`)**: `bind_channel` is registered as two disjoint caller-scoped definitions: `bindChannelDef` (`callers: ['dispatcher']`, takes `team_name`) and `leaderBindChannelDef` (`callers: ['team_leader']`, derives `team_name` from lease and passes `requireOwner`). Neither currently mutates `access.json`.
  - **Binding operations (`packages/channel/feishu-channel/src/routing/operations.ts`, `routing/index.ts`)**: `FeishuBindingOperations.bindChannel` validates `isBindableTarget`, queries Core `team.status` (refusing missing, closed, or incomplete Teams), commits the route in `FeishuRouting` (refusing whole-group binds on Collaboration Space containers and enforcing `requireOwner`), updates COT route fences, and sends the binding card.
  - **Access store and gate (`packages/channel/feishu-channel/src/access/state.ts`, `gate.ts`, `index.ts`)**: `FeishuAccess` owns `access.json` V3 through one serialized `TransactionalStore<DispatcherAccessState>` (`version: 3`, `dm_policy`, `group.{policy, allow_chats, require_mention}`, `allow_users`, `pending`). `access.json` is loaded lazily; `FeishuChannelSession.teardown()` currently drains `routing` but does not drain `access`. `group.require_mention` is currently global across all groups with no per-chat override.
  - **Actual ingress path (`packages/channel/feishu-transport/src/transport/feishu.ts`, `packages/channel/feishu-channel/src/inbound/pipeline.ts`, `introduce.ts`, `feishu-slash-commands.ts`, `session/card-actions.ts`)**:
    - Transport forwards every `im.message.receive_v1` event to `FeishuChannelSession` without mention filtering.
    - `onMessage` classifies exact chat/sender types (`p2p | group`, `user | bot | app`), queries `access.inboundPolicy` (`observeBots` via `group.allow_chats`; `/introduce` via `allow_users`, never widened by `allow_chats`), checks `isBotMentioned`, and calls `access.gate(inbound)`.
    - In `dreamuxFeishuGate`, P2P ignores `group.*`; group evaluates peer bots first (`trusted_bot && bot_mentioned`, never relaxed by `require_mention`), then human mention gate, then `group.policy === 'block'`, then unknown policy fail-closed, then `group.allow_chats` trust under `allowlist`/`follow-user`, then the `dm_policy`/`allow_users`/pairing fallback.
    - After `deliver`, `detectFeishuSlashCommand` requires `@mention` in groups (`chatType === 'group' && !botMentioned => null`) and human senders only (`senderKind === 'human'`).
    - Card actions (`session/card-actions.ts`): ask-user/extension clicks run `access.decide` with `bot_mentioned: true`; pairing approvals check App Owner via `resolveAppOwner()` independently of `allow_chats`.
  - **COT display (`packages/channel/feishu-channel/src/cot/adapter.ts`, `provider.ts`)**: `FeishuCotAdapter` currently opens Feishu native COT cards (`im/v1/message_cot`) for every TeamLeader and Dispatcher with an anchor. `config.cot.reasoning` (default `false`) toggles native `assistant.reasoning` (`Thinking...`) blocks channel-wide. No `/cot` command or per-Team COT preference exists yet.

## Desired behavior

### Feature 1 — Explicit whole-group trust option on `bind_channel`

- Expose optional `trust_group?: boolean` on both Dispatcher `bind_channel` (`bindChannelDef`, `callers: ['dispatcher']`) and TeamLeader self-service `bind_channel` (`leaderBindChannelDef`, `callers: ['team_leader']`, per the operator's 2026-12-16 rulings).
- TeamLeader `bind_channel` still has no `team_name` parameter (it can only bind its own lease Team), and per the operator's 2026-12-16 ruling may bind itself onto a group even if another Team was previously bound there (reporting `previous_team_name`, releasing the previous Team's COT route fence, and announcing the rebind; Collaboration Space containers remain refused for whole-group bind, and TeamLeader `unbind_channel` remains restricted to its own routes).
- Store binding-time `trust_group` on the whole-group binding row in `FeishuRoutingDocument` (optional, backward-compatible V1, omitted when unset) and combine it with `access.json` inside `dreamuxFeishuGate` / `FeishuAccess`:
  - `trust_group: true` on a whole-group bind opts ordinary human members of that group into interaction without individual `allow_users` or pairing (subject to `group.policy !== 'block'` and effective mention rules), without mutating or clobbering operator-maintained `access.json` `group.allow_chats`.
  - `trust_group: false` clears binding-level group trust (falling back to `access.json`).
  - Omitting `trust_group`:
    - On a new bind or handover to a **different Team** (`previous_team_name !== team_name`): defaults to unset (does **not** inherit the previous Team's `trust_group`, and binding alone never implies trust).
    - On a same-Team rebind (`previous_team_name === team_name`): preserves that Team's current binding-level `trust_group` (idempotent repeat).
  - Unbinding or Team dissolution deletes the binding row, immediately ending any binding-level trust while leaving operator-maintained `access.json` `group.allow_chats` untouched.

### Feature 2 — Per-group `require_mention` override on `bind_channel`

- Expose optional `require_mention?: boolean | null` on both Dispatcher `bind_channel` (`bindChannelDef`, `callers: ['dispatcher']`) and TeamLeader self-service `bind_channel` (`leaderBindChannelDef`, `callers: ['team_leader']`).
- Store binding-time `require_mention` on the whole-group binding row in `FeishuRoutingDocument` (optional, backward-compatible V1, omitted when unset) and evaluate it inside `dreamuxFeishuGate` ahead of `access.json`'s global `group.require_mention`:
  - Omitted (`undefined`):
    - On a new bind or handover to a **different Team** (`previous_team_name !== team_name`): defaults to unset / inherit `access.json` `group.require_mention` (does **not** inherit the previous Team's `require_mention`).
    - On a same-Team rebind (`previous_team_name === team_name`): preserves that Team's current binding-level `require_mention`.
  - `null` (explicit inherit): clears the binding-level override so the group inherits `access.json`'s global `group.require_mention`.
  - `true`: sets the binding-level override to `true` (require `@mention` for ordinary human messages in this group, even if global `group.require_mention` is `false`).
  - `false`: sets the binding-level override to `false` (allow unmentioned ordinary human messages in this group, even if global `group.require_mention` is `true`).
- Persisted atomically in `FeishuRoutingDocument` (surviving restarts with zero migration/rebuild) and automatically removed when the group is unbound or the bound Team dissolves (so an unbound group never leaves `require_mention: false` active for the Dispatcher Agent).
- Leave other groups and all DMs (`p2p`) completely unaffected.
- **Unmentioned group delivery, aggregation/throttling, and reminder (operator rulings, 2026-12-16):**
  - When effective `require_mention` is `false`, authorized ordinary human group messages that do not `@-mention` the bot (`chatType === 'group' && !botMentioned`, including messages `@-mentioning` others, OpenClaw style) are delivered to the model rather than dropped at the gate.
  - To prevent busy groups from flooding turns or blowing up model context, unmentioned ordinary human group messages are **aggregated and throttled per conversation** (`targetKey`):
    - Quiet-window debounce (`5s`) with max-wait ceiling (`15s`) merges rapid bursts into one submission.
    - Per-conversation cooldown (`60s` / `60_000` ms default minimum interval between unmentioned flushes, configurable globally per Feishu channel via optional `unmentioned_cooldown_ms` in `dispatchers[].channels[].config`; no per-group cooldown config) accumulates messages during busy bursts instead of waking the model repeatedly.
    - Bounded per-batch cap (`20` messages and `24,000` chars) retains the most recent messages on overflow and prepends an explicit `<omitted count="N" />` notice.
    - If an `@-mentioned` human message arrives in the same conversation while unmentioned messages are buffered, the buffered messages are drained into that `@-mentioned` submission as preceding `<recent-group-messages>` context in one turn (zero delay, no racing turn, no stale late flush).
    - DMs, `@-mentioned` group messages, slash commands, `/introduce`, and card clicks bypass aggregation with zero delay.
  - Unmentioned group flushes replace `CHANNEL_REMINDER` with `UNMENTIONED_GROUP_CHANNEL_REMINDER`, explicitly stating that the message(s) did not `@-mention` the bot, listing concrete silence cues, instructing the model to end its turn without calling `reply` when no response is warranted, and preserving the reply-tool visibility fact. DMs, `@-mentioned` group messages, and card settlements keep `CHANNEL_REMINDER` unchanged.
  - **Topic-group safety guard — Option A (operator ruling, 2026-12-16, `"先 A 吧。简单一些？"`):**
    - Keep `bind_channel` whole-group-only for `trust_group` / `require_mention` (do not expand `bind_collaboration_space` or topic-only `bind_channel` to mutate access policy).
    - In a topic message (`target.kind === 'topic'`) without `@-mention`, if the topic has no committed Team binding (`routing.plan(target, false).kind !== 'bound'`), drop the message silently (`group_unbound_topic_not_mentioned`) rather than triggering Collaboration Space auto-provisioning (`provision`) or falling through to the `dispatcher`. Unbound topics always require `@-mention`.
    - Topics with a committed binding (`plan.kind === 'bound'`, whether from an exact topic binding or inherited from a whole-group binding) in a `require_mention: false` group deliver unmentioned messages through the per-`(chat_id, thread_id)` batcher to that bound Team.

### Feature 3 — Team-scoped `/cot` slash command

- Operator ruling (2026-12-16): selected `"开关该 Team 的整个 COT 卡片 (Recommended)"` — `/cot on` / `/cot off` toggles the addressed Team's entire Feishu COT progress card on or off; `/cot` reports current status.
- **Default COT state (operator ruling, 2026-12-16):** When a Team has no explicit `/cot` override recorded yet, its COT default is **off** if the bound group has effective `require_mention === false` (via per-group override or global `group.require_mention: false`), and **on** otherwise. Running `/cot on` or `/cot off` stores an explicit per-Team preference that overrides the default in either direction.
- Scoped strictly to the bound Team of the conversation where `/cot` is issued (`context.plan.kind === 'bound'`), never affecting other Teams on the Feishu channel or the Dispatcher.
- When off for a Team: `FeishuCotAdapter` stops creating or appending COT cards for that Team (and closes any currently open card cleanly); final `reply` messages, `ask_user_question`, `react`, and binding cards remain unaffected.
- When on for a Team: resumes standard Feishu COT cards for that Team, preserving existing Core redaction rules and respecting channel-level `config.cot.reasoning` (never bypassing `cot.reasoning: false` or exposing private reasoning when channel config disables it).
- Explicit Team preferences are persisted per Feishu channel in `FeishuRoutingDocument` (`cot_preferences`) so `/cot on` and `/cot off` survive restarts and are automatically cleaned up in the same commit when the Team closes (`forgetTeam`).
- If the conversation has no bound Team (DM, unbound group, or unprovisioned Collaboration Space topic), `/cot` replies in English that this conversation has no bound Team and changes nothing.
- Authorization: requires human sender, `@mention` in groups/topics (same as all other Feishu slash commands), and passing the inbound access gate.

## Scope and non-goals

- **In scope**: `@excitedjs/feishu-channel` implementation and tests, user docs (`docs/usage.md`, `docs/configuration.md`), maintenance skill references (`packages/dreamux/skills/dispatcher/dreamux-maintenance/references/feishu-access-v3.md`, `builtin-feishu.md`), KB closeout, and applicable Rush change files.
- **Non-goals**:
  - No Core (`@excitedjs/dreamux` runtime/command), `@excitedjs/dreamux-types`, or `@excitedjs/feishu-transport` contract changes.
  - No widening of `/bind`, topic-only binds, `bind_collaboration_space`, `FeishuProvisioning`, or extension `bindTeam` to mutate access policy.
  - No live host config/access edits, restarts, merges, or releases.

## Constraints and invariants

- **No privilege escalation**:
  - TeamLeader self-service `bind_channel` (`leaderBindChannelDef`) remains bound to its own lease Team (no `team_name` parameter); taking over a group previously bound to another Team without explicit `trust_group` / `require_mention` resets both to defaults rather than inheriting the previous Team's loosened policy. `leaderUnbindChannelDef` remains restricted to its own routes (`requireOwner`). Collaboration Space containers remain refused for whole-group binds.
  - `/bind <team_name>` MUST NOT accept or mutate group trust or `require_mention` (and rebinding a group via `/bind` to a different Team resets binding-level `trust_group` / `require_mention` to defaults).
  - Topic-only binds (`thread_id` supplied, whether from Dispatcher or TeamLeader) MUST fail loudly (`PublicInvokeFailure`) if `trust_group` or `require_mention` is provided, mutating neither routing nor access.
  - `group.policy === 'block'` (and any unrecognized `group.policy` string) remains a hard kill switch: the gate always drops, and `bind_channel` refuses loosening requests (`trust_group: true` or `require_mention: false`) before committing the route.
  - Peer bots MUST continue to require both `trusted_bot` and `bot_mentioned`, even when a group sets `require_mention: false` or `trust_group: true`; peer bots can never execute `/cot`.
  - `/introduce` MUST remain sender-scoped to `allow_users`; `trust_group: true` or `group.allow_chats` never grants `/introduce` authority to non-`allow_users` humans.
  - Slash commands in groups (including `/cot`) MUST continue to require `@mention` even when a group sets `require_mention: false`.
  - Unbound topics (`target.kind === 'topic'` with `plan.kind !== 'bound'`) MUST continue to require `@mention` even when the containing group sets `require_mention: false`, so casual topics never auto-provision Teams or flood the Dispatcher Agent.
  - Pairing approval MUST remain App Owner-only.
- **Store & failure predictability**:
  - All routing and binding-level access mutations run atomically through `FeishuRouting`'s serialized `TransactionalStore`, and `FeishuAccess` owns `access.json` (draining on `FeishuChannelSession.close()`). Operator-maintained `access.json` is never overwritten by `bind_channel` / `unbind_channel` / dissolution.
  - Failed binds mutate nothing.
  - Repeated identical calls for the same Team are idempotent and avoid spurious writes.
  - Switching a group to a different Team without passing `trust_group` / `require_mention` — or unbinding / dissolving the Team — removes the previous Team's binding-level trust and mention override cleanly while leaving operator-maintained `access.json` intact; Team dissolution also cleans up that Team's entry in `cot_preferences`.
  - Legacy V3 `access.json` and legacy V1 `feishu-routing.*.json` (without `trust_group`, `require_mention`, or `cot_preferences`) load without rebuild or migration; malformed fields fail loud.

## Acceptance criteria

1. Both Dispatcher `bind_channel` and TeamLeader self-service `bind_channel` expose optional `trust_group` and `require_mention` for whole-group binds; TeamLeader may bind itself onto a group previously bound to another Team (still without `team_name`, keeping `requireOwner` on `unbind_channel`), and rebinding to a different Team without those options resets both to defaults rather than inheriting the previous Team's settings.
2. Binding a whole group without `trust_group` does not trust it; `trust_group: true` records binding-level trust and immediately lets non-`allow_users` human members interact through the real inbound pipeline without pairing; `trust_group: false`, handover to another Team without `trust_group`, `unbind_channel`, and Team dissolution clear binding-level trust without clobbering operator-maintained `access.json` `allow_chats`.
3. Per-group `require_mention` distinguishes omitted (preserve on same-Team rebind; reset to inherit `access.json` on new/different-Team bind), `null` (explicitly inherit global default), `true` (override global `false`), and `false` (override global `true`), verified at both `dreamuxFeishuGate` and real `FeishuChannelSession` ingress, without affecting other groups or DMs; unmentioned group deliveries are aggregated/throttled per conversation (60s default cooldown overridable via `unmentioned_cooldown_ms`) with bounded batch size and use `UNMENTIONED_GROUP_CHANNEL_REMINDER` (and flush into an arriving `@-mentioned` message in the same conversation), unbound topics drop unmentioned messages without provisioning or flooding Dispatcher while bound topics batch per `(chat_id, thread_id)`, and DMs/`@-mentioned` group deliveries bypass throttling and retain `CHANNEL_REMINDER`.
4. All privilege-escalation boundaries (handover non-inheritance, `/bind`, topic-only bind, `bind_collaboration_space`, `group.policy: "block"`, peer bots, `/introduce`, group slash commands, App Owner pairing) and all lifecycle cases (failed, repeated, same-Team rebind, different-Team handover, unbind/dissolve, legacy load, restart persistence) are verified by unit and session-level tests.
5. `/cot`, `/cot on`, and `/cot off` work per addressed Team (defaulting to **off** when the bound group has effective `require_mention === false`, and **on** otherwise; explicit `/cot on|off` overrides the default), show status, suppress/restore COT cards strictly for that Team without affecting other Teams, Dispatcher, or final `reply` delivery, survive restart, clean up on Team close, require human `@mention` in groups and inbound authorization, and reject unbound conversations cleanly.
6. User docs, maintenance skill references, KB, and Rush change files are updated and all monorepo gates (`build`, `lint`, `test`, `typecheck:tests`, `node .agents/scripts/check.mjs`, `rush change --verify`) pass.

## Decisions and unknowns

- Confirmed operator decisions:
  - **2026-12-16 (Feature 3 `/cot` semantics card):** Operator selected `"开关该 Team 的整个 COT 卡片 (Recommended)"` — `/cot on` / `/cot off` toggles the entire Feishu COT progress card for the addressed Team (default on), keeping existing redaction and channel-level `cot.reasoning` rules; `/cot` shows current status.
  - **2026-12-16 (Unmentioned group `<reminder>` ruling):** Operator directed that when `require_mention` is `false` and a group message arrives without `@-mentioning` the bot, the `<reminder>` must explicitly inform the model that the message did not `@-mention` it and ask it to decide for itself whether to reply in the group, suppressing automatic replies to every message.
  - **2026-12-16 (Unmentioned group trigger strategy card):** Operator selected `"OpenClaw 风格：全部送入模型由 reminder 压制回复"` — under `require_mention: false`, all authorized human group messages (including messages `@-mentioning` others) are delivered to the model to keep full group context, relying on `UNMENTIONED_GROUP_CHANNEL_REMINDER` to suppress unneeded replies.
  - **2026-12-16 (Follow-up design refinements in chat):** Operator required two additions before approving development: (1) when a group has effective `require_mention: false`, the bound Team's COT defaults to **off** (still overridable per Team via `/cot on` / `/cot off`); (2) when `require_mention: false`, unmentioned group messages must be aggregated and throttled to avoid blowing up model context in busy groups.
  - **2026-12-16 (Topic-group handling under `require_mention: false`):** Operator selected Option A (`"先 A 吧。简单一些？"`) — keep `bind_channel` whole-group access controls without widening `bind_collaboration_space` or topic-only binds, and drop unmentioned messages in unbound topics (`plan.kind !== 'bound'`) so casual topics never auto-provision Teams or flood the Dispatcher Agent; already-bound topics in a `require_mention: false` group work without `@-mention` and batch per `(chat_id, thread_id)`.
  - **2026-12-16 (TeamLeader `bind_channel` access controls):** Operator ruled `"teamleader 自己的 bind 也开放。我有这个场景"` — expose optional `trust_group` and `require_mention` on TeamLeader's self-service `bind_channel` (`leaderBindChannelDef`) as well as Dispatcher's `bind_channel`, strictly scoped to whole-group binds on free or already-own chats with no other Team's bindings in that chat; keep `/bind`, topic-only binds, `bind_collaboration_space`, and `group.policy: "block"` protections unchanged.
  - **2026-12-16 (Unmentioned aggregation cooldown):** Operator ruled `"聚合冷却增加到 1min，并且可以通过配置覆盖。不需要每个群单独配置，目前有一个全局的就够了"` — set default unmentioned-group aggregation cooldown to `60_000` ms (1 minute) and allow overriding it globally per Feishu channel via optional `unmentioned_cooldown_ms` (non-negative integer, default `60000`) in `dispatchers[].channels[].config`, with no per-group cooldown setting.
  - **2026-12-16 (TeamLeader rebind takeover & non-inheritance):** Operator ruled `"Team leader  的 bind channel ，可以把自己换绑到另外一个群，就是比如说这个群之前有团队绑定过，然后他可以把自己继续绑上去。但是那几个参数不传的话，并不是继承上一个团队的选项，而是还是按照默认值的方式去做。简单来说就是上一个团队给这个群开了 trust，关了 required mention，下一个团队把自己绑定到这个群的时候，没有传这两个参数，并不继承上一个团队的设置"` — allow TeamLeader `bind_channel` to bind itself onto a chat even if another Team was previously bound there (keeping no `team_name` parameter and keeping `requireOwner` on `unbind_channel`), and scope `bind_channel`'s `trust_group` and `require_mention` to the binding itself so handover to a different Team without those options — or unbind/dissolution — resets cleanly to defaults rather than inheriting the previous Team's settings.
- Pending operator decision:
  - Solution confirmation & development authorization card (next step before any implementation write).
