# Verification

## Local gates run

- `node common/scripts/install-run-rush.js build`: PASS (all 12 workspace packages)
- `node common/scripts/install-run-rush.js lint`: PASS (ESLint including `no-restricted-syntax` and `n/no-sync`, plus Prettier check across all 12 packages)
- `node common/scripts/install-run-rush.js typecheck:tests`: PASS (all 12 workspace packages)
- `node common/scripts/install-run-rush.js test`: PASS (all workspace packages)
- `node common/scripts/install-run-rush.js change --verify --target-branch origin/next --no-fetch`: PASS
- `node .agents/scripts/check.mjs`: PASS
- `git diff --check`: PASS

## Coverage summary

- **Routing store & backward compatibility (`tests/feishu-routing-store.test.ts`)**: verified V1 docs without `cot_preferences`/`dispatcher_cot_mode`, legacy boolean `cot_preferences` (`true -> 'on'`, `false -> 'off'`), string round-trip for `off | on | verbose` and `dispatcher_cot_mode`, and fail-loud validation on malformed values.
- **Slash commands (`tests/feishu-slash-commands.test.ts`)**: verified `/cot [off|on|verbose]`, no-arg status formatting (`default`, `default_off`, `explicit`), Dispatcher conversations (`plan.kind === 'dispatcher'`), unprovisioned Collaboration Space refusal (`plan.kind === 'provision'`), unsupported flags/extra args rejection, and `/help` output.
- **COT adapter & reactions (`tests/feishu-cot.test.ts`, `tests/feishu-inbound-reactions.test.ts`)**: verified Team and Dispatcher `cotMode` quarantine with `RUN_ERROR`/`completeCot(error)`, detached in-flight presentation quarantine across `verbose -> on -> verbose` flips and route release (immune to `team.state(running)` and `onRouteClaimed` revival, without touching unrelated routes or no-op `/cot verbose` failure reasons), rejected submission anchor retirement after mid-submit `on -> verbose` switches, and recipient-scoped (`string | null`) reaction isolation and cleanup.
- **End-to-end session ingress (`tests/feishu-bind-access-ingress.test.ts`)**: verified default `off` for `trust_group: true` and `require_mention: false`, default `verbose` for ordinary Teams and Dispatcher, manual override `/cot on` and `/cot verbose` without lock-in (including mid-turn retained-anchor upgrade), cold-session whole-group and exact-topic `access.json` warming, warm exact-topic inherit-global-off live COT reconciliation, mixed multi-group Team-wide `default_off`, Dispatcher `/cot` in DM and unbound groups with `p2p` `Get` -> `OnIt` reaction receipts when `off`, restart persistence, and Team dissolution cleanup preserving `dispatcher_cot_mode`.

## Independent review adjudication (`gpt-astra`)

Full working tree reviewed across 3 rounds (`23` modified files and `6` added files, plus 96 mode/status combinations and 20 card lifecycle probes). Final verdict: **PASS**.

| Finding | Disposition | Evidence and reason | Operator ruling affected |
| --- | --- | --- | --- |
| Round 1 P1: Cold-session plain `bind_channel` with global `access.json` `group.require_mention: false` offered bind-card anchor before `access.json` loaded | Accept | Confirmed in `src/routing/operations.ts` and `src/access/index.ts`. Fixed by warming `access.groupRequireMention()` (fail-open) in `bindChannel` before reconciling COT or offering the bind card; added regression test. | None (enforces approved default-off rule) |
| Round 1 P1: Detached creating card bypassed quarantine across `verbose -> on -> verbose` or route release | Accept | Confirmed in `src/cot/adapter.ts`. Replaced with per-state `CotState.detached` tracking in Round 2 (removing `policyEpoch`/`isPresentationFenced`) so matching detached cards are permanently marked `quarantined` and cleared on mode mismatch or released visible/serving route; added regression tests. | None (enforces approved mid-turn quarantine) |
| Round 1 P2: `on -> verbose` mode switch bumped `state.generation` while retaining anchor, preventing `retire()` on rejected submission | Accept | Confirmed in `src/cot/adapter.ts`. Fixed `retire()` to check object identity `state.anchor !== anchor` instead of `state.generation`; added regression test for both Team and Dispatcher. | None (preserves rejected-admission retirement contract) |
| Round 1 Non-blocking: Dead `GroupAccessTransition.previous`, stale `inbound/reactions.ts` header, `builtin-feishu.md` `cot.reasoning`/`/cot` clarifications, mixed-group & retained-anchor test coverage | Accept | Cleaned up dead `GroupAccessTransition.previous` (`groupAccessChanged` boolean), updated comments/docs, and tightened test assertions. | None |
| Round 2 P1: Exact-topic cold rebind and warm exact-topic inherit-global-off bind did not warm `access.json` or reconcile live COT | Accept | Confirmed in `src/routing/operations.ts`. Extended `access.groupRequireMention()` warming and `cot.onCotModeChanged` reconciliation to all bindable targets (`group` and `topic`) on both bind and unbind; updated `technical-design/final.md` and added cold/warm topic regression tests. | None (enforces Team-wide default-off rule) |
| Round 2 P1 & P2: `policyEpoch`/`isPresentationFenced` allowed `team.state(running)`/`onRouteClaimed` revival and dropped failure reasons on no-op `/cot verbose` or unrelated route release | Accept | Confirmed in `src/cot/recipients.ts` and `src/cot/adapter.ts`. Deleted `policyEpoch` and `isPresentationFenced`, replacing them with `CotState.detached` direct per-card quarantine; added regression tests for revival prevention, unrelated route preservation, and no-op `/cot verbose` failure reason preservation. | None |

## Knowledge closeout

- `.agents/product/README.md`: Updated (`/cot [off|on|verbose]` behavior, Team/Dispatcher defaults, `Get` -> `OnIt` reaction receipts on `off`).
- `.agents/domains/channel.md`: Updated (`FeishuCotMode = 'off' | 'on' | 'verbose'`, persistence, legacy boolean read compatibility, reaction fallback).
- `packages/channel/feishu-channel/CLAUDE.md` & `README.md`: Updated (package invariants and user summary).
- `docs/usage.md`: Updated (user-facing `/cot [off|on|verbose]` table and group-binding behavior).
- `packages/dreamux/skills/dispatcher/dreamux-maintenance/references/builtin-feishu.md`: Updated (current-state-only `cot_preferences` string map, `dispatcher_cot_mode`, `cot.reasoning` verbose-mode scope, `/cot` mutation surface).
- `.agents/glossary.md` & `.agents/root.md`: N/A (no new overloaded glossary term or KB routing path introduced).

## Coverage limits & residual risks

- Live Feishu Open Platform card rendering and reaction API calls are covered by in-process fake transport/COT clients rather than live network calls; no Feishu transport wire payload shape changed in this task.
