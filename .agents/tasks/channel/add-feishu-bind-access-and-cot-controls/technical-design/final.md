# Technical Design: Feishu `bind_channel` Group Access Controls & Team-Scoped `/cot`

Status: **Final — ready for operator solution confirmation and development authorization.**

---

## 1. Path Map (Verified Against Current Source)

### 1.1 Binding Path
1. **MCP catalog & schema**: `packages/channel/feishu-channel/src/tools/registry.ts` registers two disjoint definitions named `bind_channel` from `src/tools/routing-tools.ts`:
   - `bindChannelDef` (`callers: ['dispatcher']`): requires `chat_id`, `team_name`; optional `thread_id`, `display`.
   - `leaderBindChannelDef` (`callers: ['team_leader']`): requires `chat_id`; optional `thread_id`, `display`; no `team_name`.
2. **MCP invocation**: `packages/dreamux/src/service/channel-service/mcp-delegate.ts` → `packages/channel/feishu-channel/src/tools/session-mcp.ts` (`resolveTool` selects by `(name, caller.kind)`, runs `def.parse(call.arguments)`, then `def.handle(ctx, parsed)`).
3. **Slash `/bind` & other callers**:
   - `src/feishu-slash-commands.ts` (`/bind <team_name>`) calls `bindingOperations.bindChannel({ target: containingChat(target), teamName, display: null, announceIn, announceMessageId })`.
   - `src/feishu-extensions.ts` (`bindTeam`) calls `bindings.bindChannel({ target, teamName, display })`.
   - `src/feishu-provisioning.ts` calls `routing.bind(...)` + `bindings.presentCommittedBind(...)` directly.
4. **Orchestration**: `src/routing/operations.ts` (`FeishuBindingOperations.bindChannel`) validates `isBindableTarget`, queries Core `commands.teamStatus(teamName)`, commits `routing.bind(...)`, calls `presentCommittedBind(...)`.

### 1.2 Persistence Path
1. **Routing document**: `src/routing/document.ts`, `store.ts`, `index.ts` (`FeishuRouting`) owns `~/.dreamux/state/<dispatcher-id>/feishu-routing.<channel-slug>.<digest>.json` via `TransactionalStore<FeishuRoutingDocument>`, initialized in `session.initialize()` and drained in `session.teardown()`.
2. **Access document**: `src/access/state.ts`, `index.ts` (`FeishuAccess`) owns `~/.dreamux/state/<dispatcher-id>/access.json` via `TransactionalStore<DispatcherAccessState>` (`dirMode: 0o700`, atomic `0600` sibling rename). Loaded lazily; will also drain in `FeishuChannelSession.teardown()`.

### 1.3 Inbound Mention, Access & Slash-Command Ingress Path
1. **Transport (`packages/channel/feishu-transport/src/transport/feishu.ts`)**: `EventDispatcher` registers `im.message.receive_v1` directly to `FeishuChannelSession`'s `onMessage` handler with **no mention filtering** in transport. (Operational prerequisite on Feishu Open Platform: receiving unmentioned group messages requires `im:message.group_msg`; documented in user docs.)
2. **Session ingress (`packages/channel/feishu-channel/src/inbound/pipeline.ts`)**:
   - `classifyInbound(event)` rejects unknown chat/sender shapes.
   - `h.access.inboundPolicy(...)` computes `observeBots` (`allow_chats.includes(chatId)`) and `introduceDenyReason` (requires `allow_users`, never widened by `allow_chats`).
   - `botMentioned = isBotMentioned(event.mentions, h.bot.botOpenId)` and `h.access.gate(inbound)`.
   - On `deliver`, `detectFeishuSlashCommand` requires human sender and (`chatType === 'p2p' || botMentioned`), then `FeishuInboundRouter.command` projects `routing.plan(target, canProvision)` and dispatches into `feishu-slash-commands.ts`.
   - Ordinary messages go to `FeishuInboundRouter.deliver` → `FeishuTeamSubmitter.submit` → `cot.beginInboundSubmission` + `team.submit` / `dispatcher.submit`.
3. **Card clicks (`src/session/card-actions.ts`)**: ask-user/extension clicks run `access.decide` (`bot_mentioned: true`); pairing approvals check App Owner via `resolveAppOwner()` exclusively.

---

## 2. Design for Features 1 & 2 (`bind_channel` Group Trust & Per-Group `require_mention`)

### 2.1 Owning State Shape (`FeishuBindingRecord` in `feishu-routing.<slug>.<digest>.json`, Backward-Compatible V1)

Files: `packages/channel/feishu-channel/src/routing/document.ts`, `store.ts`, `index.ts`

Store binding-time whole-group access controls directly on the whole-group binding row (never mutating or clobbering operator-maintained `access.json`):

```ts
export interface FeishuBindingRecord {
  target: FeishuTargetRecord;
  display: string | null;
  team_name: string;
  space_id: string | null;
  root_message_id: string | null;
  /** Optional whole-group trust opt-in set at `bind_channel` time (`true` only; omitted when off). */
  trust_group?: boolean;
  /** Optional whole-group `@mention` override set at `bind_channel` time (`true` | `false`; omitted when inheriting `access.json`). */
  require_mention?: boolean;
  created_at: number;
  updated_at: number;
}
```

- **Why binding-owned (entropy reduction + operator handover ruling)**:
  1. **Single atomic commit** in `FeishuRouting`: zero two-file split-brain partial-failure window between `feishu-routing.*.json` and `access.json`.
  2. **Automatic handover non-inheritance**: when Team B binds a group previously bound to Team A (via Dispatcher or TeamLeader `bind_channel`, or `/bind`) without passing `trust_group` / `require_mention`, the replaced binding row resets both fields to omitted (defaults) — Team B never inherits Team A's loosened trust or `require_mention: false`.
  3. **Automatic unbind/dissolve cleanup**: `unbind_channel` and `forgetTeam` delete the binding row, immediately ending Team A's binding-level trust and `require_mention: false` so casual messages never flood the Dispatcher Agent after a Team closes, and a later Team B binding the group starts clean.
  4. **Operator `access.json` stays untouched**: manually maintained `access.json` (`group.policy`, `group.allow_chats`, `group.require_mention`, `allow_users`, `pending`) is never overwritten or erased by Team bind/unbind/dissolution, keeping V3 `access.json` byte-identical on disk.
- **Backward compatibility**: existing V1 routing documents without `trust_group` or `require_mention` load cleanly (both `undefined`). In `routing/store.ts` (`validated`), a present `trust_group` or `require_mention` must be a boolean and may only appear on `target.kind === 'group'`; invalid shapes fail loud with `INCOMPATIBLE`.

### 2.2 Gate Evaluation (`packages/channel/feishu-channel/src/access/gate.ts`)

Add an optional pure 4th parameter to `dreamuxFeishuGate` (keeping `GateInbound` ABI 100% unchanged):

```ts
export interface GroupGateOverrides {
  /** Whole-group trust granted by the active binding (`true` opts ordinary humans in). */
  readonly trustGroup?: boolean;
  /** Whole-group `@mention` override from the active binding (`undefined` inherits `access.json`). */
  readonly requireMention?: boolean;
}
```

In `dreamuxFeishuGate(state, input, now = Date.now(), overrides?: GroupGateOverrides)`:
- **P2P branch**: untouched; completely ignores `overrides` and `group.*`.
- **Group branch**:
  1. **Bot senders first (unchanged)**: requires `trusted_bot && bot_mentioned`. `overrides` never relax peer-bot rules.
  2. **Effective human mention gate**:
     ```ts
     const effectiveRequireMention =
       overrides?.requireMention ?? working.group.require_mention;
     if (effectiveRequireMention && !input.bot_mentioned) {
       return finish({ action: 'drop', reason: 'group_bot_not_mentioned' });
     }
     ```
  3. **`group.policy === 'block'` (unchanged)**: drops `group_policy_block` unconditionally (`overrides` never bypass `block`).
  4. **Unknown `group.policy` (unchanged)**: fails closed with `internal`.
  5. **Effective group trust**:
     ```ts
     const chatTrusted =
       working.group.allow_chats.includes(input.chat_id) ||
       overrides?.trustGroup === true;
     ```
     Under `allowlist` / `follow-user`, a trusted chat delivers immediately for ordinary human members; untrusted chats follow the existing `dm_policy` / `allow_users` / pairing path.
- `FeishuAccess` passes optional `overrides` through `inboundPolicy` (widening passive `observeBots` and `allowlist` chat membership for `/introduce`, while `/introduce` STILL requires `allow_users`), `decide` (card clicks in `session/card-actions.ts`), and `gate` (`inbound/pipeline.ts`).

### 2.3 Owning Store APIs (`src/routing/index.ts` & `src/access/index.ts`)

1. On `FeishuAccess` (`src/access/index.ts`):
   - `assertGroupAccessPatchAllowed(patch)`: loads `access.json` (fail loud if corrupt before committing routing) and refuses loosening patches (`trustGroup === true` or `requireMention === false`) when `group.policy === 'block'` or unrecognized (`!== 'allowlist' && !== 'follow-user'`).
   - `groupAccessSnapshot(chatId, overrides)` / `groupRequireMention()` (async) / `groupRequireMentionIfLoaded()` (sync): resolves effective `trusted_group`, `require_mention`, and `effective_require_mention` against `access.json` + binding overrides.
   - `close()`: drains `this.store.drain()`, called in `FeishuChannelSession.teardown()`.
2. On `FeishuRouting` (`src/routing/index.ts`):
   - `groupAccessForChat(chatId: string): GroupGateOverrides`: synchronous lookup of the whole-group binding (`chatTarget(chatId, 'group')`), returning `{ ...(row.trust_group === true ? { trustGroup: true } : {}), ...(row.require_mention !== undefined ? { requireMention: row.require_mention } : {}) }`.
   - `bind(...)` accepts optional `groupAccess?: FeishuGroupAccessPatch`:
     - **Different Team or new bind** (`existing === undefined || existing.team_name !== input.teamName`):
       - `nextTrustGroup = groupAccess?.trustGroup === true ? true : undefined` (omitted resets to off — never inherits previous Team!).
       - `nextRequireMention = typeof groupAccess?.requireMention === 'boolean' ? groupAccess.requireMention : undefined` (omitted or `null` resets to inherit `access.json` — never inherits previous Team!).
     - **Same Team rebind** (`existing !== undefined && existing.team_name === input.teamName`):
       - `nextTrustGroup = groupAccess?.trustGroup === undefined ? existing.trust_group : groupAccess.trustGroup ? true : undefined`.
       - `nextRequireMention = groupAccess?.requireMention === undefined ? existing.require_mention : groupAccess.requireMention === null ? undefined : groupAccess.requireMention`.
     - Compares `nextTrustGroup` and `nextRequireMention` in the no-op check so repeated identical calls write nothing.

### 2.4 `bind_channel` MCP API & Permission Boundaries (Dispatcher + TeamLeader)

Per the operator's 2026-12-16 rulings:

- **Both Dispatcher `bindChannelDef` and TeamLeader `leaderBindChannelDef` (`src/tools/routing-tools.ts`)** add optional:
  - `trust_group: { type: 'boolean', ... }`
  - `require_mention: { type: ['boolean', 'null'], ... }` (`null` clears binding-level override to inherit global `group.require_mention`; omitted preserves on same-Team rebind and resets to defaults on new/different-Team bind).
- **TeamLeader rebind & safety boundaries**:
  - `leaderBindChannelDef` still has **no `team_name` argument** (it can only bind its own lease Team `leaseTeamName(ctx)`).
  - `leaderBindChannelDef` no longer passes `requireOwner` on `bind_channel`, allowing a TeamLeader to bind itself onto a group even if another Team was previously bound there (reporting `previous_team_name`, releasing the previous Team's COT fence, and announcing the rebind card). Because omitted `trust_group` / `require_mention` reset to defaults on Team handover, taking over a group never inherits the previous Team's trust or `require_mention: false`.
  - `leaderUnbindChannelDef` (`unbind_channel`) **keeps** `requireOwner: leaseTeamName(ctx)` so a TeamLeader can still only release its own routes.
  - Collaboration Space containers remain refused for whole-group `bind_channel` (both Dispatcher and TeamLeader).
- **Topic-only binds (`thread_id` supplied)**: rejected loudly (`PublicInvokeFailure`) in `parseGroupAccess` and defensively in `FeishuBindingOperations.bindChannel` for both Dispatcher and TeamLeader whenever `groupAccess` is set.
- **Non-MCP / other callers**: `/bind <team_name>`, `bind_collaboration_space`, `FeishuProvisioning`, and extension `bindTeam` do not accept `trust_group` / `require_mention` (and `/bind` switching a group to another Team resets binding-level overrides to defaults automatically).
- **Execution order in `FeishuBindingOperations.bindChannel`**:
  1. `isBindableTarget(target)`
  2. If `groupAccess` present: verify `target.kind === 'group'` and `await access.assertGroupAccessPatchAllowed(groupAccess)`
  3. `await commands.teamStatus(teamName)`
  4. `await routing.bind({ ..., groupAccess })` (single atomic commit!)
  5. If effective `require_mention` for `target.chatId` is `false` and `routing.cotPreference(teamName) === undefined`, call `cot.onTeamCotDisabled(teamName)`
  6. `presentCommittedBind(...)`
- **Result & `successText`**: byte-identical when neither option is passed; includes `group_access` summary (`{ trusted_group, require_mention, effective_require_mention }`) and a concise factual sentence when options are provided.

### 2.4.1 Unmentioned Group Delivery, Aggregation/Throttling & Reminder (`feishu-submit.ts`, `inbound/unmentioned-batcher.ts`, `inbound/pipeline.ts`)

Per the operator's 2026-12-16 rulings (OpenClaw style delivery with unmentioned `<reminder>`, plus aggregation and throttling to prevent context explosion in busy groups):

1. **Dedicated reminder (`packages/channel/feishu-channel/src/feishu-submit.ts`)**:
   ```ts
   export const UNMENTIONED_GROUP_CHANNEL_REMINDER =
     'This group message did not @-mention you (and may be addressed to someone else or general group chatter). ' +
     'Decide for yourself whether a reply in the group is genuinely needed — stay silent for casual chat, ' +
     'acknowledgements, messages directed at other people or bots, or topics outside your current work. ' +
     'If no response is warranted, end your turn without calling the reply tool. ' +
     'When you do respond, the group sees only what you send through the reply tool; your assistant text is not shown to them.';
   ```
   - Extend `chatSubmission(...)` with optional `reminder?: string` (defaulting to `CHANNEL_REMINDER`).

2. **Per-conversation aggregation & throttling (`packages/channel/feishu-channel/src/inbound/unmentioned-batcher.ts`)**:
   - Applies **only** to accepted unmentioned ordinary human group messages (`chatType === 'group' && !botMentioned`). DMs, `@-mentioned` group messages, slash commands, `/introduce`, and card clicks bypass immediately with zero delay.
   - Keyed by `targetKey(target)` (each group or topic thread is isolated; no cross-chat or cross-topic mixing).
   - **Defaults & global config override** (fixed sensible channel defaults, with `cooldownMs` overridable globally per Feishu channel via optional `unmentioned_cooldown_ms` in `dispatchers[].channels[].config`; all timings injectable in constructor for deterministic fake-timer tests):
     - `debounceMs = 5_000` (5s quiet-window debounce merging rapid bursts).
     - `maxWaitMs = 15_000` (15s ceiling from first buffered message so steady chatter does not starve).
     - `cooldownMs = 60_000` (1 minute default minimum interval between consecutive unmentioned flushes for the same conversation; arrivals during cooldown accumulate into the next flush). Overridable via channel config `unmentioned_cooldown_ms` (non-negative integer in ms; `0` disables cooldown; invalid values fail config loading with `RuleViolation`; no per-group override).
     - `maxMessages = 20` and `maxChars = 24_000` per batch (bounded memory & bounded model context). When overflow occurs, drop the oldest buffered message(s), increment `omittedCount`, and render `<omitted count="N" />` ahead of the kept messages.
   - **Flush & formatting**:
     - Enrichment (sender name lookup, message reread, attachments) runs **at flush time** on surviving messages only — dropped overflow messages cost zero Feishu API calls or attachment downloads.
     - Single surviving message with `omittedCount === 0`: formatted identically to an ordinary single message, using `UNMENTIONED_GROUP_CHANNEL_REMINDER`.
     - Multiple surviving messages (or `omittedCount > 0`): combined into one submission (`sourceId` and `anchor` from the latest message, `attrs` carrying latest message metadata plus `batched_messages="<count>"`, body listing optional `<omitted count="N" />` and each message wrapped in `<message message_id="..." sender_id="..." sender_name="..." create_time="...">...</message>`), using `UNMENTIONED_GROUP_CHANNEL_REMINDER`. One `team.submit` / `dispatcher.submit` call per batch.
   - **Interaction with `@-mentioned` messages in the same conversation**:
     - When an `@-mentioned` human message arrives for the same `targetKey`, `drain(targetKey)` synchronously cancels any pending unmentioned timer and returns any buffered unmentioned messages (+ `omittedCount`).
     - If non-empty, they are enriched and prepended as a `<recent-group-messages>` block ahead of the `@-mentioned` message inside that single turn (preserving exact chronological order and `CHANNEL_REMINDER`, with zero racing turn and no stale delayed flush).
   - **Teardown (`close()`)**:
     - `FeishuChannelSession.teardown()` calls `unmentionedBatcher.close()`, clearing all pending timers and dropping unsent buffers immediately (volatile in-memory state; never blocks shutdown).

### 2.4.2 Topic-Group Safety Guard — Option A (`inbound/pipeline.ts`)

Per the operator's 2026-12-16 Option A ruling (`"先 A 吧。简单一些？"`):

- `bind_channel` remains whole-group-only for `trust_group` / `require_mention`; `bind_collaboration_space` and topic-only `bind_channel` (`thread_id` present) do not mutate `access.json`.
- In `inbound/pipeline.ts`, after `access.gate(inbound)` returns `deliver` and slash commands / `/introduce` have been checked, when `chatType === 'group' && !botMentioned && target.kind === 'topic'`:
  - Check committed routing via `h.routing.plan(target, false)`.
  - If `plan.kind !== 'bound'` (an unbound topic that would otherwise trigger Collaboration Space auto-provisioning or fall through to the Dispatcher Agent): drop the message silently (`reason: 'group_unbound_topic_not_mentioned'`) and log it at `debug` level. Unbound topics always require `@-mention` to create a Team or address the Dispatcher.
  - If `plan.kind === 'bound'` (either an exact topic binding or a whole-group binding inherited by every topic in that group): proceed to the per-`targetKey` (`${chatId}:${threadId}`) `FeishuUnmentionedGroupBatcher` so each topic buffers, throttles, and drains independently and delivers to its bound Team with `UNMENTIONED_GROUP_CHANNEL_REMINDER`.
- Note: a regular (non-topic) group (`target.kind === 'group'`) with effective `require_mention === false` continues to deliver unmentioned messages through the batcher to its resolved route (bound Team or Dispatcher).

### 2.5 Predictable Lifecycle Matrix (Features 1 & 2)

| Scenario | Routing (`feishu-routing.*.json`) | Access (`access.json`) | Outcome |
| --- | --- | --- | --- |
| Plain `bind_channel` (options omitted, new/different Team) | Updated (overrides omitted) | Untouched | Binding alone never implies trust; inherits `access.json`; never inherits previous Team's settings. |
| Topic bind + `trust_group`/`require_mention` | Untouched | Untouched | Refused (`PublicInvokeFailure`). |
| Unmentioned message in unbound topic (`require_mention: false` group) | Untouched | Untouched | Dropped silently (`group_unbound_topic_not_mentioned`); never auto-provisions or floods Dispatcher. |
| Unmentioned message in bound topic (`require_mention: false` group) | Used (`bound`) | Used | Batched per `(chat_id, thread_id)` and delivered to bound Team with `UNMENTIONED_GROUP_CHANNEL_REMINDER`. |
| TeamLeader `bind_channel` on free, own, or another Team's group + options | Updated (to own Team) | Untouched | Allowed for own lease Team; obeys `block`, topic-only, and Space guards; omitted options do not inherit previous Team. |
| `/bind <team_name>` | Updated (resets overrides on Team change) | Untouched | Routing-only; no access escalation. |
| Failed bind (missing/closed Team, Space conflict, `block`, corrupt `access.json`) | Untouched | Untouched | Fails loudly; single atomic commit means zero split-store partial failure. |
| Repeated identical `bind_channel` (same Team) | No-op commit | Untouched | Idempotent; zero extra disk writes. |
| Same-Team rebind with options omitted | Route updated (own overrides kept) | Untouched | Existing binding trust & mention override preserved for that Team. |
| Same-Team rebind with `trust_group: false` / `require_mention: null` | Overrides cleared | Untouched | Explicitly clears binding trust / restores `access.json` inheritance. |
| Different-Team handover with options omitted | Replaced (overrides cleared) | Untouched | Previous Team's `trust_group` / `require_mention` are NOT inherited; defaults apply. |
| `unbind_channel` / Team dissolve | Binding row deleted | Untouched | Binding-level trust & mention override end immediately; manual `access.json` preserved. |
| Legacy V1 routing / V3 `access.json` | Loads cleanly | Loads cleanly | No rebuild or migration needed. |
| Restart | Reloaded | Reloaded | Binding trust and per-group mention overrides survive restart. |

---

## 3. Design for Feature 3 (Team-Scoped `/cot` Command)

Confirmed by operator rulings (2026-12-16): `/cot on` / `/cot off` toggles the addressed Team's entire Feishu COT progress card on or off; `/cot` reports current status; and when a Team has no explicit `/cot` preference yet, its default is **off** if its bound group has effective `require_mention === false`, and **on** otherwise.

### 3.1 Durable State Ownership (`FeishuRoutingDocument`, Backward-Compatible V1)

Files: `packages/channel/feishu-channel/src/routing/document.ts`, `store.ts`, `index.ts`

Add one optional backward-compatible map section to `FeishuRoutingDocument` (mirroring how `subscriptions` was added to V1):

```ts
export interface FeishuRoutingDocument {
  version: typeof FEISHU_ROUTING_DOCUMENT_VERSION; // stays 1
  dispatcher_id: string;
  channel_id: string;
  bindings: FeishuBindingRecord[];
  spaces: FeishuSpaceRecord[];
  subscriptions: FeishuDocSubscriptionRecord[];
  /** Explicit per-Team COT card overrides (`true` = on, `false` = off). Absent means default. */
  cot_preferences: Record<string, boolean>;
  updated_at: number;
}
```

- **Backward compatibility**: in `routing/store.ts` (`validated`), an absent `cot_preferences` reads as `{}` (no rebuild/migration; `version` stays `1`). A present-but-malformed value (not a plain non-array object, empty key, or non-boolean value) fails loud with `INCOMPATIBLE`. Reconstructed with `Object.fromEntries(...)`.
- **Bounded lifecycle**: `FeishuRouting.forgetTeam(teamName)` deletes `teamName` from `cot_preferences` in the same atomic commit that removes its `bindings` and `subscriptions` (never grows unbounded across Team lifecycles).
- **Read/write methods on `FeishuRouting`**:
  - `cotPreference(teamName: string): boolean | undefined` — synchronous read (`Object.hasOwn` on `cot_preferences`): `true`, `false`, or `undefined` (unset → use default).
  - `boundChatIdsForTeam(teamName: string): readonly string[]` — synchronous read of unique `chat_id`s bound to `teamName`.
  - `async setCotPreference(teamName: string, enabled: boolean): Promise<{ enabled: boolean; changed: boolean }>` — serialized atomic update via `updateRoutingDocument`; idempotent repeat returns `changed: false` with zero disk write.

### 3.2 Effective Default & `FeishuCotAdapter` Integration (`packages/channel/feishu-channel/src/cot/adapter.ts`)

- **Effective Team COT state** (resolved in one helper wired by `FeishuChannelSession`):
  1. Read `explicit = routing.cotPreference(teamName)`.
  2. If `explicit !== undefined`: return `{ enabled: explicit, source: 'explicit' }`.
  3. Otherwise (default): check `routing.groupAccessForChat(chatId).requireMention ?? access.groupRequireMentionIfLoaded()` across the chat(s) bound to `teamName` (or the given `chatId` when checking an inbound anchor / `/cot` status). If any bound group has effective `require_mention === false`, default is **off** (`{ enabled: false, source: 'default_no_mention' }`); otherwise default is **on** (`{ enabled: true, source: 'default' }`).
  4. Note: `FeishuAccess` also exposes `groupRequireMention()` (async, loads if needed — used by `/cot` status) and `groupRequireMentionIfLoaded()` (sync — returns the loaded value when loaded, else `true`, so `FeishuCotAdapter`'s synchronous Core event listener stays 100% non-blocking).
- Add optional callback on `FeishuCotAdapterOptions`:
  `readonly isTeamCotEnabled?: (teamName: string, chatId?: string) => boolean;` (defaults to `() => true` when omitted so existing direct adapter tests stay unchanged).
- When `teamName !== null && !this.isTeamCotEnabled(teamName, chatId)`:
  - `beginInboundSubmission`: returns `null` immediately (no anchor taken, no receipt card created, no inbound correlation needed).
  - `setFallbackAnchorIfAbsent`: returns immediately (binding card does not seed a COT anchor).
  - `stateFor(event)`: for `identity.kind === 'leader'`, returns `null` when disabled (ignores `teammate.input` and `teammate.activity` for that Team; Dispatcher and all other Teams continue unaffected).
- Add `onTeamCotDisabled(teamName: string): void` on `FeishuCotAdapter` (guarded by `guardLive`):
  - If `this.states` currently holds a live entry for `leader\0${teamName}`, cleanly detaches any active COT card (`completed`), clears `anchor` and `openCalls`, and reaps idle state.
  - Called both when `/cot off` commits AND when `bind_channel` switches a group to `require_mention: false` while the bound Team has no explicit `/cot on` override!
- When re-enabled (`/cot on`), `isTeamCotEnabled(teamName)` returns `true` immediately; future inbound messages open standard Feishu COT cards using existing Core redaction and channel-level `config.cot.reasoning` (never bypassing `cot.reasoning: false`).
- Final `reply` messages (`FeishuOutbound.sendText`), `ask_user_question`, `react`, and binding cards bypass `FeishuCotAdapter` completely and are never affected.

### 3.3 Slash Command Surface (`packages/channel/feishu-channel/src/feishu-slash-commands.ts` & `inbound/router.ts`)

Add `cot` to `FeishuSlashCommandName` and `COMMANDS` table (automatically included in `/help`):
- `usage`: `'/cot [on|off]'`
- `summary`: `'Show or toggle COT progress cards for this Team.'`
- **Authorization**:
  - Follows the established Feishu slash-command contract: human sender only (`senderKind === 'human'`), `@mention` required in groups/topics (`chatType === 'group' && !botMentioned => null`), and must pass the inbound access gate (`dreamuxFeishuGate`). Peer bots and unauthorized senders cannot invoke `/cot`.
- **Behavior**:
  1. If `context.plan.kind !== 'bound'` (DM, unbound group, or unprovisioned Collaboration Space topic): reply `'This conversation has no bound Team.'` without mutating state.
  2. Parse `context.args`:
     - `args.length === 0`: resolve effective state via `context.cotControl.getTeamCotStatus(teamName, context.target.chatId)` and reply:
       - If explicit: `COT cards for Team "${teamName}" are currently ${enabled ? 'on' : 'off'}.`
       - If default off due to `require_mention=false`: `COT cards for Team "${teamName}" are currently off (default when require_mention is false; use /cot on to enable).`
       - If default on: `COT cards for Team "${teamName}" are currently on.`
     - `args.length === 1` and lowercased arg is `'on'` or `'off'`:
       - Compute previous effective state, commit `await context.cotControl.setTeamCotEnabled(teamName, desired)` (persisting explicit preference in `FeishuRouting` and calling `cot.onTeamCotDisabled(teamName)` when turning off).
       - Reply:
         - If effective state changed: `COT cards for Team "${teamName}" are now ${desired ? 'on' : 'off'}.`
         - If already effectively in that state: `COT cards for Team "${teamName}" are already ${desired ? 'on' : 'off'}.`
     - Any other arguments: reply `Usage: ${COMMANDS.cot.usage}` without mutating state.
- **Team isolation**:
  - In a group/topic bound to Team A, `/cot on|off` records only Team A. Team B and the Dispatcher are completely unaffected.

---

## 4. Implementation Boundary & File Scope

- **Production code (`packages/channel/feishu-channel/src/` only)**:
  - `access/gate.ts`, `access/index.ts`
  - `routing/document.ts`, `routing/store.ts`, `routing/index.ts`, `routing/operations.ts`
  - `tools/routing-tools.ts`, `tools/schema.ts`, `tools/types.ts`
  - `cot/adapter.ts`
  - `feishu-submit.ts`, `inbound/unmentioned-batcher.ts`, `inbound/pipeline.ts`
  - `feishu-slash-commands.ts`, `inbound/router.ts`, `session/card-actions.ts`, `session/session.ts`, `provider.ts`
- **Zero changes** to `@excitedjs/dreamux` Core runtime/commands, `@excitedjs/dreamux-types`, or `@excitedjs/feishu-transport`.
- **Tests (`packages/channel/feishu-channel/tests/`)**:
  - Update/extend `feishu-gate.test.ts`, `feishu-access-io.test.ts`, `feishu-routing-tools.test.ts`, `feishu-session-bindings.test.ts`, `feishu-slash-commands.test.ts`, `feishu-routing-store.test.ts`, `feishu-cot.test.ts`, and add end-to-end session ingress & `/cot` isolation tests.
- **Docs, maintenance skill, KB & change files**:
  - `docs/usage.md`, `docs/configuration.md`
  - `packages/dreamux/skills/dispatcher/dreamux-maintenance/references/feishu-access-v3.md`, `builtin-feishu.md`
  - `.agents/product/README.md`, `.agents/domains/channel.md`, `.agents/domains/feishu-pairing-access.md`, `packages/channel/feishu-channel/CLAUDE.md`, `packages/channel/feishu-channel/README.md`
  - Rush `minor` change files for `@excitedjs/feishu-channel` and `@excitedjs/dreamux` (ordinary notes, no `BREAKING:`/`Rebuild:`/`Review:`).

---

## 5. Verification Plan

1. **Features 1 & 2 test matrix**:
   - Pure gate (`feishu-gate.test.ts`): `GroupGateOverrides` (`trustGroup`, `requireMention` `undefined`/`true`/`false`) vs global `group.require_mention` & `allow_chats`, other groups & DMs unaffected, `group.policy: 'block'` overrides everything, peer bot mention invariant, untrusted `follow-user` + `pairing` stranger-not-mentioned drop.
   - Routing store & access store IO (`feishu-routing-store.test.ts`, `feishu-access-io.test.ts`): legacy V1 routing load without `trust_group`/`require_mention`/`cot_preferences`, malformed fields fail loud, non-group `trust_group`/`require_mention` fail loud, `access.json` untouched on disk, `block`/unknown policy loosening refusal, `access.close()` drain.
   - MCP tools (`feishu-routing-tools.test.ts`): Dispatcher and TeamLeader schemas & parsing for `trust_group` and `require_mention`, TeamLeader `bind_channel` has no `team_name` and omits `requireOwner` (while `unbind_channel` retains `requireOwner`), topic-only refusal for both callers, `successText` unchanged when omitted & factual when set.
   - Binding ops (`feishu-session-bindings.test.ts`): failure ordering (no routing leak), same-Team rebind preserves own overrides and allows explicit `trust_group: false` / `require_mention: null`, different-Team handover (by TeamLeader or Dispatcher or `/bind`) resets omitted `trust_group` and `require_mention` to defaults instead of inheriting previous Team, `unbind_channel` and Team dissolution clear binding overrides while preserving manual `access.json` `allow_chats`.
   - Unmentioned aggregation & throttling (`feishu-unmentioned-batcher.test.ts` + `feishu-provider-config.test.ts` + session tests): debounce merging (5s), max-wait ceiling (15s), per-conversation cooldown throttling (60s default & `unmentioned_cooldown_ms` global channel config override + invalid config fail-loud), overflow capping (20 msgs / 24k chars + `<omitted count="N" />`), separate conversations/topics isolated, `@-mentioned` message draining buffered unmentioned messages into one combined turn immediately, zero-delay bypass for DMs and `@-mentioned` messages, clean timer/buffer drop on session close.
   - Real session ingress: `FeishuChannelSession` + MCP `bind_channel` + `bot.emitMessage` covering trust activation, per-group no-mention delivery, unmentioned group batching & `<reminder>` selection (`UNMENTIONED_GROUP_CHANNEL_REMINDER` vs `CHANNEL_REMINDER`), topic-group Option A guard (unbound topic unmentioned message dropped without provisioning or Dispatcher flood; bound topic & whole-group-inherited topic unmentioned messages batched per `(chat_id, thread_id)` and delivered to bound Team; `@-mentioned` unbound topic still provisions/reaches Dispatcher), other group/DM isolation, unmentioned group slash-command non-execution, `/introduce` `allow_users` enforcement, peer-bot mention enforcement, and session restart persistence.
2. **Feature 3 test matrix**:
   - Slash command recognition & dispatch (`feishu-slash-commands.test.ts`): `/cot`, `/cot on`, `/cot off` (case-insensitive), bad args usage, `/help` listing, group `@mention` requirement even with `require_mention: false`, bot sender non-execution, unauthorized sender dropped before command, unbound DM/group/provision refusal.
   - Default COT & Team isolation (`feishu-cot.test.ts` + session test): Team bound to a `require_mention: false` group defaults to COT off and `/cot` reports default-off; explicit `/cot on` overrides default and persists across restart; Team bound to a `require_mention: true` group defaults to COT on; Team A `/cot off` suppresses new COT cards and cleanly closes an active card for Team A while Team B and Dispatcher continue emitting COT cards; `/cot on` restores Team A COT cards without bypassing `config.cot.reasoning: false`; final `reply` calls remain unaffected in both states; missing `cotClient` degrades cleanly.
   - Persistence & cleanup (`feishu-routing-store.test.ts` + session restart test): legacy V1 routing doc without `cot_preferences` loads as `{}`, malformed fails loud, explicit `/cot on` and `/cot off` survive session restart, Team dissolution (`forgetTeam`) cleans up `cot_preferences`.
3. **Full monorepo gates**:
   - `node common/scripts/install-run-rush.js build`
   - `node common/scripts/install-run-rush.js lint`
   - `node common/scripts/install-run-rush.js test`
   - `node common/scripts/install-run-rush.js typecheck:tests`
   - `node common/scripts/install-run-rush.js change --verify --target-branch origin/next --no-fetch`
   - `node .agents/scripts/check.mjs` & `git diff --check`
4. **Independent review**: open PR targeting `next` on feature branch, request Devbox review per workflow, adjudicate any findings, and report PR in bound group (no merge/release/restart/live host edits).
