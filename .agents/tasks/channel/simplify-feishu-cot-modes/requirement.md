# Requirement

## Initial request

Operator reported (2026-12-24) that Feishu COT currently has no switch between brief mode and detailed mode, and that once a Team has bound a trusted group or no-mention group and enters brief mode, it can never return to detailed mode.

After reviewing the verified root cause, the operator specified the desired behavior directly in the bound Feishu topic (2026-12-24):

- 2026-12-24: `"第一个不需要这么复杂，就一个 off、 on 和 verbose 就行，2 也不需要支持，默认开全群信任时降低成 on 可以手动调到 verbose。第三个还是按照 team。另外再加一个：可以给 Dispatcher 也通过命令行切换它的 COT 模式"`
  - Simplified 3-mode surface: `off`, `on`, and `verbose`.
  - No `trust_group` hard floor: enabling `trust_group` defaults COT down to `on`, and the operator can manually switch to `verbose`.
  - Team COT preference remains Team-scoped (not per-chat).
  - Additionally, allow switching the Dispatcher's COT mode via the `/cot` slash command.
- 2026-12-24: `"团队新创建的时候，如果没有开全群信任，就默认还是 verbose 模式"`
  - A newly created Team without `trust_group` defaults to `verbose`.
- 2026-12-24: `"这块设计我感觉太复杂了，你可以整体从代码上简化一下。毕竟需求本身是很明确的"`
  - Simplify the COT mode design and plumbing overall to match the clear requirement.
- 2026-12-24 (card ruling, refining default behavior): `"不管是开了全群信任，还是免艾特，都把它置成 off，不需要单独设置 on"`
  - Whenever a Team has either `trust_group: true` or effective `require_mention: false`, default COT mode directly to `off` (no separate default-to-`on` branch); operator can still manually switch to `on` or `verbose` via `/cot`.

## Confirmed current behavior and root cause

Verified against current source (`packages/channel/feishu-channel/src/`):

1. **Three internal modes with mismatched names and boolean persistence**:
   - `FeishuCotAdapter` (`src/cot/adapter.ts`) defines `FeishuTeamCotMode = 'off' | 'public_progress' | 'standard'`.
   - `FeishuRoutingDocument` (`src/routing/document.ts`) stores `cot_preferences?: Record<string, boolean>` (only `true`/`false`, Team-only, no Dispatcher entry).
   - `/cot` (`src/feishu-slash-commands.ts`) accepts only `/cot [on|off]` and rejects unbound/DM conversations (`plan.kind !== 'bound'`).
2. **One-way lock-in bug (`src/session/session.ts`, `teamCotMode`)**:
   - `if (explicit === true) return 'public_progress';` maps every explicit `/cot on` directly to brief mode (`public_progress`).
   - Because `bind`/`unbind` never clear `cot_preferences[teamName]` (only Team dissolution `forgetTeam` does) and `/cot` has no way to select `standard` or clear the preference, any Team that ever runs `/cot on` — including a Team in a `require_mention: false` group that defaulted to `off`, or even a Team in a private group — is permanently trapped in `public_progress` until dissolved.
3. **Over-engineered policy plumbing**:
   - `teamCotMode(teamName, chatId?)` threads `chatId` across `FeishuCotAdapter`, `FeishuCotControl`, `FeishuTeamSubmitter`, and `FeishuBindingOperations` only to enforce a chat-level `trust_group` floor and `modeChangedOnly` reply hack.
   - `FeishuCotStatus` reports `{ enabled, source }` without the actual mode (`on` vs `verbose`), hiding the lock-in from `/cot` status queries.
   - Dispatcher COT is hardcoded to `'standard'` and excluded from `/cot`, `onCotPolicyChanged`, `canDeliverPresentation`, and `FeishuInboundReactions`.

## Desired behavior

### 1. Unified 3-mode COT model: `off`, `on`, `verbose`

- **`off`**: Suppress COT progress cards completely. When COT is `off`, direct messages (`p2p`) and explicitly `@`-mentioned group messages receive the `Get` → `OnIt` reaction receipt (unmentioned group batches stay reaction-free). Final `reply`, `ask_user_question`, `react`, and binding cards remain unaffected.
- **`on`**: Brief/public progress COT card (the existing allowlisted `public_progress` projection: opening status label, automated notice labels, tool action/name + icon + `Completed`/`Failed` status word, compaction/interrupt/token-usage summaries; omits private reasoning even when channel `cot.reasoning: true`, raw assistant text, raw user input, raw tool summaries/invocations/arguments/items/results/errors, and raw turn-end reasons).
- **`verbose`**: Full COT card (the existing `standard` projection: full tool details, assistant text, input echo, turn-end failure reasons, and native reasoning when channel `cot.reasoning: true`).

### 2. Default mode resolution (when no explicit `/cot` preference is stored)

- **Team (`teamName: string`)**:
  1. If any binding owned by the Team has `trust_group === true` OR effective `require_mention === false` (binding override or global `access.json` `group.require_mention`): default is **`off`**.
  2. Otherwise (including newly created Teams without `trust_group` and with `require_mention: true`): default is **`verbose`**.
- **Dispatcher (`teamName: null`)**:
  - Default is **`verbose`**.

### 3. Explicit `/cot` override and slash command surface

- Command syntax: `/cot [off|on|verbose]` (case-insensitive mode argument; unsupported flags or extra positional arguments return usage without mutating state).
- **Recipient resolution** (matching `/stop`):
  - Bound conversation (`plan.kind === 'bound'`): targets that bound Team (`teamName: string`), Team-scoped across all routes owned by that Team.
  - Dispatcher conversation (`plan.kind === 'dispatcher'` — DM or unbound group): targets the Dispatcher (`teamName: null`), channel-scoped across Dispatcher conversations on that Feishu channel.
  - Unprovisioned Collaboration Space topic (`plan.kind === 'provision'`): replies `'This conversation has no bound Team.'` without mutating state.
- **Explicit override wins unconditionally**:
  - Running `/cot off`, `/cot on`, or `/cot verbose` persists that exact mode and overrides defaults in any direction (for example, a Team bound to a `trust_group: true` or `require_mention: false` group defaults to `off` and can be manually switched to `on` or `verbose` via `/cot`, or switched back to `off` at any time).
- **Status display (`/cot` with no arguments)**:
  - Reports the actual current mode (`off`, `on`, or `verbose`) and its source (explicit override vs default, including `trust_group: true` / `require_mention: false` default-off).
- **Mid-turn reconciliation**:
  - Changing mode via `/cot` or via whole-group `bind_channel`/`unbind_channel` cleanly closes any open COT card whose mode no longer matches (clearing queued outbox events so old-mode content does not flush after the switch). Switching to `off` retires the standing anchor; switching between `on` and `verbose` keeps the anchor so subsequent activity opens a fresh card in the new mode.

### 4. Backward compatibility and lifecycle

- Existing V1 `feishu-routing.<channel>.json` files containing legacy boolean `cot_preferences` values remain readable with zero manual migration or rebuild: `true` reads as `'on'` and `false` reads as `'off'`, and new writes store `'off' | 'on' | 'verbose'`.
- Dispatcher preference is stored in optional `dispatcher_cot_mode?: 'off' | 'on' | 'verbose'` on `FeishuRoutingDocument` (omitted when unset), surviving restarts.
- Team dissolution (`forgetTeam`) continues to clean up `cot_preferences[teamName]` atomically while leaving `dispatcher_cot_mode` untouched.
- Existing channel authorization rules stay unchanged: human sender only, `@-mention` required in groups/topics even under `require_mention: false`, and passing the inbound access gate.

## Scope and non-goals

- **In scope**:
  - `@excitedjs/feishu-channel` source and tests (COT adapter/recipients, routing document/store/operations, slash command, session, submitter, inbound reactions).
  - User documentation (`docs/usage.md`), maintenance reference (`packages/dreamux/skills/dispatcher/dreamux-maintenance/references/builtin-feishu.md`), KB updates (`.agents/product/README.md`, `.agents/domains/channel.md`, `packages/channel/feishu-channel/CLAUDE.md`), and applicable Rush change file(s).
- **Non-goals**:
  - No Core (`@excitedjs/dreamux` runtime/CLI/commands), `@excitedjs/dreamux-types`, or `@excitedjs/feishu-transport` contract changes.
  - No per-chat COT preference override (stays Team-scoped for Teams, channel-scoped for Dispatcher).
  - No `/cot default` or reset subcommand (operator explicitly chose only `off`, `on`, `verbose`).
  - No changes to channel-wide `cot.reasoning` config behavior (still opt-in for `verbose`, suppressed in `on` and `off`).

## Constraints and invariants

- **Entropy reduction**: Eliminate the `public_progress`/`standard` vs `on`/`off` naming split, `modeChangedOnly`, chat-level `trust_group` COT floor, `chatId` threading through COT policy, and asymmetric Team-vs-Dispatcher branches.
- **No breaking disk state**: V1 `feishu-routing.*.json` stays version `1` and reads legacy boolean `cot_preferences` without rebuild.
- **No privilege escalation**: Peer bots cannot run `/cot`; group slash commands still require `@-mention` and passing `access.gate`; `provision` topics do not mutate Dispatcher COT.
- **Fail-open COT seam**: COT mode resolution and card teardown remain inside `FeishuCotAdapter`'s fail-open boundary and never block `reply` or session close.

## Acceptance criteria

1. `/cot` accepts `off`, `on`, and `verbose` (plus no-arg status) and rejects invalid arguments/flags cleanly without mutation.
2. Newly created Teams without `trust_group` (and normal `require_mention: true`) default to `verbose`; Teams with `trust_group: true` or effective `require_mention: false` default to `off`.
3. A Team with `trust_group: true` or `require_mention: false` can switch freely between `off`, `on`, and `verbose` via `/cot`, including switching to `verbose` and back, with no permanent lock-in.
4. Dispatcher COT defaults to `verbose` and can be queried and switched between `off`, `on`, and `verbose` via `/cot` in DM or unbound group conversations (isolated from Teams); unprovisioned Collaboration Space topics still refuse `/cot` cleanly.
5. In `on` mode (for both Team and Dispatcher), COT cards emit only the allowlisted brief progress projection (no reasoning, raw assistant text, raw tool payloads/summaries/results, raw input text, or raw error reasons); in `verbose` mode they emit full COT details (respecting `cot.reasoning`); in `off` mode COT cards are suppressed and explicit `@-mentioned` group messages and `p2p` messages receive `Get` → `OnIt` reaction receipts while unmentioned group batches stay reaction-free.
6. Explicit Team and Dispatcher COT modes persist across session restarts; legacy boolean `cot_preferences` (`true` -> `'on'`, `false` -> `'off'`) load cleanly without rebuild; Team dissolution cleans up that Team's entry only.
7. Mid-turn mode changes cleanly quarantine/close active cards whose mode differs without leaking queued events, and whole-group `bind_channel` / `unbind_channel` changes reconcile affected Teams' live COT cards.
8. All monorepo gates (`build`, `lint`, `test`, `typecheck:tests`, `node .agents/scripts/check.mjs`, `git diff --check`) pass.

## Decisions and unknowns

- Confirmed operator decisions (2026-12-24):
  - Three modes only: `off`, `on`, `verbose`.
  - Whenever a Team has either `trust_group: true` or effective `require_mention: false`, default COT mode directly to `off` (no separate default-to-`on` branch); operator can manually switch to `on` or `verbose` via `/cot`.
  - Team COT preference remains Team-scoped.
  - Newly created Teams without `trust_group` (and normal `require_mention: true`) default to `verbose`.
  - Dispatcher COT mode can also be switched via `/cot` slash command.
  - Simplify the COT mode design and implementation overall.
- Non-blocking assumption played back in solution approval card:
  - "通过命令行切换它的 COT 模式" refers to the Feishu `/cot [off|on|verbose]` slash command in a Dispatcher conversation (DM or unbound group, matching `/stop`), not a new host `dreamux` CLI subcommand (Core CLI remains channel-agnostic).
  - When Dispatcher COT is `off`, DM (`p2p`) messages to the Dispatcher also receive `Get` → `OnIt` reaction receipts (cleared on reply or mode switch) so DM users still get acknowledgement feedback when COT is off.
