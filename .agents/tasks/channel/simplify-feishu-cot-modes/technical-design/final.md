# Technical Design: Simplify Feishu COT Modes (`off` / `on` / `verbose`) & Support Dispatcher `/cot`

Status: **Final — ready for operator solution confirmation and development authorization.**

---

## 1. Architecture & Entropy-Reduction Summary

The previous PR #512 COT policy split one concept across mismatched vocabularies (`on`/`off` in `/cot`, `boolean` in `cot_preferences`, `'off' | 'public_progress' | 'standard'` in `FeishuCotAdapter`), added a chat-level `trust_group` hard floor that threaded `chatId` through 5 components, special-cased `modeChangedOnly`, and excluded the Dispatcher from COT mode control.

This design collapses the entire mechanism onto **one uniform 3-state recipient model**:

```ts
export type FeishuCotMode = 'off' | 'on' | 'verbose';
export type CotPresentationMode = Exclude<FeishuCotMode, 'off'>; // 'on' | 'verbose'
```

Where every recipient is addressed by the channel's existing identity `teamName: string | null` (`string` = TeamLeader, `null` = Dispatcher).

### What is removed
1. `'public_progress' | 'standard'` mode names (replaced everywhere by `'on' | 'verbose'`).
2. Hardcoded `explicit === true -> 'public_progress'` lock-in.
3. Chat-level `trust_group` hard floor (`groupAccessForChat(chatId).trustGroup` check in `session.ts`, asymmetric `public_progress` delivery guard in `adapter.ts`, and `retireAnchor` heuristics in `operations.ts`).
4. `chatId` parameter threading across `teamCotMode`, `FeishuCotAdapterOptions`, `FeishuCotControl`, `FeishuTeamSubmitter`, and `onCotPolicyChanged`.
5. `modeChangedOnly` return field and branch in `FeishuCotControl` / `feishu-slash-commands.ts`.
6. Unused `CotPresentation.generation` field and `resolvedOpenMode()` helper in `cot/adapter.ts`.
7. Unused `groupRequireMentionIfLoaded` dependency on `FeishuBindingOperations`.
8. Asymmetric `teamName !== null` / `identity.kind !== 'leader'` exclusions in `FeishuCotAdapter`, `FeishuTeamSubmitter`, and `FeishuInboundReactions`.

---

## 2. Owning Components & Intended Behavior

### 2.1 Shared COT Mode Type & Durable Storage (`routing/document.ts`, `routing/store.ts`, `routing/index.ts`)

1. Define `FeishuCotMode = 'off' | 'on' | 'verbose'` and type guard `isFeishuCotMode(value: unknown): value is FeishuCotMode` in `routing/document.ts` (re-exported from `cot/adapter.ts` as needed).
2. Update `FeishuRoutingDocument` (still V1, zero migration required):
   ```ts
   /** Optional explicit per-Team COT mode overrides. Omitted on disk when empty. */
   cot_preferences?: Record<string, FeishuCotMode>;
   /** Optional explicit Dispatcher COT mode override. Omitted on disk when unset. */
   dispatcher_cot_mode?: FeishuCotMode;
   ```
3. **Backward-compatible loading (`routing/store.ts`)**:
   - `validatedCotPreferences`: accepts `'off' | 'on' | 'verbose'` directly, and maps legacy boolean values (`true` → `'on'`, `false` → `'off'`). Empty keys or any other value type fail loud with `INCOMPATIBLE`.
   - `validatedDispatcherCotMode`: accepts `undefined` (unset) or `'off' | 'on' | 'verbose'`; any other value fails loud with `INCOMPATIBLE`.
4. **Unified `FeishuRouting` API (`routing/index.ts`)**:
   - `cotPreference(teamName: string | null): FeishuCotMode | undefined` — reads `dispatcher_cot_mode` when `teamName === null`, else `cot_preferences[teamName]`.
   - `async setCotPreference(teamName: string | null, mode: FeishuCotMode): Promise<{ mode: FeishuCotMode; changed: boolean }>` — serialized atomic update via `updateRoutingDocument`, skipping disk writes on idempotent repeat.
   - `forgetTeam(teamName)` continues to delete `cot_preferences[teamName]` (omitting `cot_preferences` when empty) and never touches `dispatcher_cot_mode`.

### 2.2 Mode Resolution & Session Wiring (`session/session.ts`)

Replace `teamCotMode(teamName, chatId?)` with one pure recipient resolver:

```ts
private cotMode(teamName: string | null): FeishuCotMode {
  const explicit = this.routing.cotPreference(teamName);
  if (explicit !== undefined) return explicit;
  if (teamName === null) return 'verbose';
  const globalMention = this.access.groupRequireMentionIfLoaded();
  if (
    this.routing.hasNoMentionBindingForTeam(teamName, globalMention) ||
    this.routing.hasTrustedGroupBindingForTeam(teamName)
  ) {
    return 'off';
  }
  return 'verbose';
}
```

And `buildCotControl()` exposes two uniform methods:
- `getCotStatus(teamName: string | null): Promise<FeishuCotStatus>` where:
  ```ts
  export interface FeishuCotStatus {
    readonly mode: FeishuCotMode;
    readonly source: 'explicit' | 'default' | 'default_off';
  }
  ```
- `setCotMode(teamName: string | null, mode: FeishuCotMode): Promise<{ mode: FeishuCotMode; changed: boolean }>`:
  1. Reads `before = await getCotStatus(teamName)`.
  2. Persists `await this.routing.setCotPreference(teamName, mode)`.
  3. If `mode !== 'off'`, clears any active inbound reactions for that recipient (`this.inboundReactions.clearRecipient(teamName)`).
  4. Calls `this.cot.onCotModeChanged(teamName)`.
  5. Returns `{ mode, changed: before.mode !== mode }`.

### 2.3 COT Adapter & Writer (`cot/adapter.ts`, `cot/recipients.ts`, `cot/writer.ts`)

1. Replace `FeishuCotAdapterOptions.teamCotMode?: (teamName: string, chatId?: string) => FeishuTeamCotMode` with:
   `readonly cotMode?: (teamName: string | null) => FeishuCotMode;` (defaults to `() => 'verbose'`).
2. `recipientTeamName(identity)` maps `{ kind: 'leader', teamName } -> teamName` and `{ kind: 'dispatcher' } -> null`.
3. `canDeliverPresentation(state, presentation)` simplifies to:
   ```ts
   if (presentation.quarantined || presentation.closed) return false;
   return this.cotMode(recipientTeamName(state.identity)) === presentation.mode;
   ```
   (Covers both Team and Dispatcher; immediately quarantines any presentation whose mode no longer matches live policy, including switching to `'off'`.)
4. `onCotModeChanged(teamName: string | null)` does an O(1) lookup on `this.states` for that recipient:
   - If `liveMode === 'off'`: `quarantineState(key, state, 'completed', true)` (closes open card cleanly, clears outbox, retires anchor).
   - Else if `state.active !== null && state.active.mode !== liveMode`: `quarantineState(key, state, 'completed', false)` (closes open card cleanly, clears outbox, retains anchor so subsequent activity opens a fresh card in `liveMode`).
5. `stateFor(event)` resolves `liveMode = this.cotMode(recipientTeamName(identity))`, returns `null` if `'off'`, quarantines any open card whose `mode !== liveMode`, and returns `{ key, state, mode: liveMode }` (typed `'on' | 'verbose'`).
6. Projection branches in `adapter.ts` compare `mode === 'on'` (brief/public progress allowlist) vs `'verbose'` (full detail):
   - `'on'`: `publicInputDisplayContent`, `publicToolCallStartEvents`, `publicToolCallResultEvents`, skips `assistant.message`, `assistant.reasoning`, and `turn.ended.reason`.
   - `'verbose'`: `inputDisplayContent`, `toolCallStartEvents`, `toolCallResultEvents`, renders `assistant.message`, `turn.ended.reason`, and `assistant.reasoning` when `cotReasoning` is true.
7. `beginInboundSubmission` checks `this.cotMode(input.teamName)` uniformly for both Team (`string`) and Dispatcher (`null`) and returns `null` when `'off'`.
8. Remove unused `CotPresentation.generation` and `resolvedOpenMode()`.

### 2.4 Binding Operations (`routing/operations.ts`)

1. Replace `groupRequireMentionIfLoaded` on `FeishuBindingOperationsOptions.access` with `groupRequireMention` so cold-session binds warm `access.json` (fail-open) before reconciling COT or offering a bind-card anchor.
2. In `bindChannel`: for all bindable targets (both whole-group and exact-topic, since exact topics inherit global `access.json` `group.require_mention`), warm `access` and call `this.opts.cot.onCotModeChanged(input.teamName)` and, if displacing another Team (`previousTeamName !== null && previousTeamName !== input.teamName`), `this.opts.cot.onCotModeChanged(binding.previousTeamName)`.
3. In `unbindChannel`: call `this.opts.cot.onCotModeChanged(teamName)` for all bindable targets.

### 2.5 Slash Command `/cot` (`feishu-slash-commands.ts`)

- `usage: '/cot [off|on|verbose]'`
- `summary: 'Show or set COT progress card mode (off, on, or verbose) for this Team or Dispatcher.'`
- Recipient resolution (identical to `/stop`):
  - `plan.kind === 'provision'` → `'This conversation has no bound Team.'`
  - `plan.kind === 'bound'` → `teamName = plan.teamName`, label = `Team "${teamName}"`
  - `plan.kind === 'dispatcher'` → `teamName = null`, label = `Dispatcher`
- No args: queries `getCotStatus(teamName)` and formats the current mode + source:
  - `explicit`: `COT mode for ${label} is currently ${status.mode}.`
  - `default_off`: `COT mode for ${label} is currently off (default when trust_group is true or require_mention is false; use /cot on or /cot verbose to enable).`
  - `default`: `COT mode for ${label} is currently ${status.mode} (default).`
- One arg (`off` | `on` | `verbose`, case-insensitive): calls `setCotMode(teamName, desired)` and replies:
  `COT mode for ${label} is ${result.changed ? 'now' : 'already'} ${desired}.`
- Unsupported flags or invalid/extra args: usage reply with zero state mutation.

### 2.6 Submitter & Inbound Reactions (`session/submitter.ts`, `inbound/reactions.ts`)

1. Widen `FeishuTeamSubmitterOptions.isCotOff` to `(teamName: string | null) => boolean` and evaluate `cotOff` uniformly for both Teams and Dispatcher (`submission.kind === 'chat' && (this.opts.isCotOff?.(teamName) ?? false)`).
2. Widen `FeishuInboundReactions` recipient tracking from `teamName: string` to `recipient: string | null` (renaming `clearTeam` → `clearRecipient` and `clearTeamChatInProgress` → `clearRecipientChatInProgress`).
3. Trigger `Get` → `OnIt` reaction receipt when `cotOff` and `(submission.mentioned === true || submission.anchor.target.kind === 'p2p')` — keeping unmentioned group batches reaction-free while giving DM users feedback when Dispatcher COT is `off`.
4. Clear reactions in `onReplySent` for both Team and Dispatcher top-level replies (`!notice.explicitReply`), and in `setCotMode` whenever `mode !== 'off'`.

---

## 3. Implementation Boundary & File Scope

- **Production code (`packages/channel/feishu-channel/src/` only)**:
  - `routing/document.ts`, `routing/store.ts`, `routing/index.ts`, `routing/operations.ts`
  - `cot/adapter.ts`, `cot/recipients.ts`
  - `feishu-slash-commands.ts`
  - `inbound/reactions.ts`
  - `session/submitter.ts`, `session/session.ts`
- **Zero changes** to `@excitedjs/dreamux` Core runtime/CLI/commands, `@excitedjs/dreamux-types`, or `@excitedjs/feishu-transport`.
- **Tests (`packages/channel/feishu-channel/tests/`)**:
  - Update existing tests for the new `off`/`on`/`verbose` contract and add targeted tests for:
    - Team default modes (`verbose` for new/ordinary Teams, `off` for `trust_group: true` or `require_mention: false`).
    - Manual override `/cot on` and `/cot verbose` on a `trust_group: true` or `require_mention: false` Team (verifying brief/full COT details render and no permanent lock-in).
    - Dispatcher `/cot` in DM and unbound group (`off` / `on` / `verbose`, status display, persistence across restart, Team isolation, `provision` topic refusal, reaction receipts when `off`).
    - Legacy V1 `cot_preferences` boolean compatibility (`true` → `'on'`, `false` → `'off'`), malformed value fail-loud, and `dispatcher_cot_mode` persistence/validation.
    - Mid-turn mode transitions (`verbose` → `on`, `on` → `verbose`, `*` → `off`) for both Team and Dispatcher, plus `bind_channel`/`unbind_channel` reconciliation.
- **Docs, maintenance reference, KB & Rush change files**:
  - `docs/usage.md`
  - `packages/dreamux/skills/dispatcher/dreamux-maintenance/references/builtin-feishu.md`
  - `.agents/product/README.md`, `.agents/domains/channel.md`, `packages/channel/feishu-channel/CLAUDE.md`
  - Rush `minor` change file for `@excitedjs/feishu-channel` (ordinary note, no `BREAKING:`/`Rebuild:`/`Review:`).

---

## 4. Verification Plan

1. Unit & integration tests in `@excitedjs/feishu-channel`:
   - `feishu-routing-store.test.ts` (legacy boolean `cot_preferences`, string modes, `dispatcher_cot_mode`, malformed fail-loud, `forgetTeam` isolation).
   - `feishu-slash-commands.test.ts` (`/cot`, `/cot off|on|verbose`, Dispatcher vs Team vs `provision`, invalid args/flags, `/help`).
   - `feishu-cot.test.ts` & `feishu-cot-reasoning.test.ts` (Team & Dispatcher `off`/`on`/`verbose` projections, mid-turn mode switches, outbox quarantine).
   - `feishu-bind-access-ingress.test.ts` & `feishu-mention-reactions.test.ts` (end-to-end `trust_group` / `require_mention: false` default-to-`off` + manual `/cot on|verbose` + reaction receipts when `off`, Dispatcher `/cot` in DM & unbound group + reactions on `off`, restart persistence).
2. Full monorepo gates:
   - `node common/scripts/install-run-rush.js build`
   - `node common/scripts/install-run-rush.js lint`
   - `node common/scripts/install-run-rush.js test`
   - `node common/scripts/install-run-rush.js typecheck:tests`
   - `node .agents/scripts/check.mjs`
   - `git diff --check`
3. Independent review before knowledge closeout and PR submission targeting `next`.

---

## 5. Non-Goals & Known Limitations

- **Non-goals**: No Core CLI (`dreamux`) subcommand; no per-chat COT preference; no `/cot default` reset command; no changes to global `cot.reasoning` opt-in semantics.
- **Known limitation**: Because Team COT preferences are Team-scoped, a Team bound simultaneously to a `trust_group: true` (or `require_mention: false`) group and a private group shares one effective COT mode (default `off`, manually switchable to `on` or `verbose` via `/cot`). This matches the operator's explicit Team-scoped preference ruling.
