# Verification

## Local gates

| Command | Result | Notes |
| --- | --- | --- |
| `node common/scripts/install-run-rush.js build` | PASS (12/12 packages) | Clean build across `@excitedjs/dreamux-types`, `@excitedjs/agent-runtime-unagent`, `@excitedjs/agent-runtime-codex`, `@excitedjs/agent-runtime-claude-code`, `@excitedjs/agent-runtime-pi`, `@excitedjs/feishu-channel`, `@excitedjs/dreamux`, and all sibling packages after final review fixes. |
| `node common/scripts/install-run-rush.js lint` | PASS (12/12 packages) | ESLint (including no-sync-IO, provider import boundary, and 700-line `max-lines`) and Prettier clean across all packages after final review fixes. |
| `node common/scripts/install-run-rush.js typecheck:tests` | PASS (11/11 test packages) | All package test suites typecheck cleanly against the updated `@excitedjs/dreamux-types` contract. |
| `node common/scripts/install-run-rush.js test` | PASS | Full monorepo test pass across all packages (initial run + targeted reruns across `@excitedjs/dreamux-types`, `@excitedjs/agent-runtime-unagent`, `@excitedjs/agent-runtime-codex`, `@excitedjs/agent-runtime-claude-code`, `@excitedjs/agent-runtime-pi`, `@excitedjs/feishu-channel`, `@excitedjs/agent-runtime-antigravity`, plus `packages/dreamux` `core-event-catalog.test.ts` and `cot-projection-privacy.test.ts` 43/43). |
| `node .agents/scripts/check.mjs` | PASS | Validates task records, KB links, and trunk-readiness rules. |
| `git diff --check` | PASS | Confirms clean whitespace and patch formatting across the full diff. |
| `node common/scripts/install-run-rush.js change --verify --no-fetch -b origin/next` | PASS | Confirms valid Rush change files for every modified publishable package. |

## Independent review and adjudication

- Reviewer: Independent read-only TeamMate (`gpt-astra`, `tm-reviewer-unagent-usage-6sqos3`).
- Review target and coverage: Complete diff against `origin/next` across all 30 changed files (`dreamux-types`, `dreamux` Core `json-value.ts` & `core-event-catalog.test.ts`, `agent-runtime-unagent`, `agent-runtime-codex`, `agent-runtime-claude-code`, `agent-runtime-pi`, `feishu-channel`, KB docs, and task record), plus upstream Pi 1.11.0 runtime/session/RPC/footer/pi-ai sources and cross-provider broadcast paths.
- Initial unAgent + Feishu slice: Round 1 `REQUEST_CHANGES` (2 findings) -> both accepted and fixed -> Round 2 holistic re-review `APPROVE`.
- Multi-runtime expansion (Codex, Claude Code, Pi): Round 3 `REQUEST_CHANGES` (B1, B2, N1, N2, N3) -> Round 4 `REQUEST_CHANGES` (B3) -> Round 5 `REQUEST_CHANGES` (B4) -> Round 6 final holistic re-review **`APPROVE`** (0 blocking findings; 1 non-blocking upstream visibility note N4 recorded below).

| Finding | Accept, reject, or defer | Evidence and reason | Operator ruling affected |
| --- | --- | --- | --- |
| Initial Blocking: `card.ts` divided before scaling, causing IEEE-754 half-up ties (`31.25 -> 31.2`, `57.5% -> 57%`) to round down. | Accept | Fixed by scaling numerators before dividing (`(outputTokens * 10_000) / generationMs` and `(cachedTokens * 100) / cacheBaseTokens`) and added regression test. | None (pure arithmetic bug within approved rounding rule). |
| Initial Non-blocking: `UnagentLiveActivity` test only called `flushTurnUsage` once. | Accept | Added a second untimed/uncached turn and second `flushTurnUsage` assertion in `packages/agent-runtime/unagent/tests/rpc-and-runtime.test.ts`. | None (in-scope test coverage). |
| B1 (Blocking): Pi live accumulation ignored `entry_appended` (`entry.type === 'usage'`), dropping Pi 1.11.0 idle cache-warmer usage until resume. | Accept | Handled `entry_appended` (`usage`) in `PiLiveActivity.onEvent()` via `recordUsage(entry['usage'], false, null, false)`, removed stale Pi README limitation, and added live-vs-resumed parity test. | None (in-scope parity with Pi `get_session_stats`). |
| B2 (Blocking): Core `deepFreeze()` short-circuited on shallow-frozen provider activities (`Object.freeze(activity)`), leaving nested `context`/`cache`/`speed` objects mutable across broadcast subscribers. | Accept | Updated `deepFreeze()` in `packages/dreamux/src/platform/json-value.ts` to track visited objects via a `WeakSet<object>` instead of stopping on `Object.isFrozen`, and added regression test in `packages/dreamux/tests/core-event-catalog.test.ts`. | None (preserves Core broadcast deep-freeze invariant). |
| B3 (Blocking): `PiRpcClient.seedUsageFromStats()` applied `get_session_stats` after `await sendCommand()`, letting a same-chunk trailing `entry_appended` usage event be overwritten by the earlier stats snapshot. | Accept | Moved stats parsing into `PiLiveActivity.seedFromSessionStats()` (removing redundant `PiUsageSeed` DTO and keeping `rpc.ts` under `max-lines`) and invoked it synchronously inside `enqueueCommand()`'s response callback; added real `PiRpcClient` same-chunk regression test in `rpc-edge-cases.test.ts`. | None (in-scope startup ordering fix). |
| B4 (Blocking): Pi extension-submitted `compaction` entries arrive via `entry_appended` without `compaction_end`, causing live vs resumed cache hit rate drift. | Accept | Handled `entry_appended` (`compaction` and `branch_summary`) in `PiLiveActivity.onEvent()`, sharing `applyCompaction()` with `handleCompactionEnd()` to record usage once, clear stale context, and emit `context.compacted` without touching speed; added live-vs-resumed regression test. | None (in-scope parity with Pi `get_session_stats`). |
| N1 (Non-blocking): Synthetic Codex fixture had `cachedInputTokens: 10_000` when `inputTokens: 500`. | Reject guard / fix fixture | No evidence real Codex emits `cachedInputTokens > inputTokens`; per `engineering-whitepaper` Section 1, omitted defensive guard and fixed synthetic `usage()` helper to `Math.min(10_000, inputTokens)`. | None. |
| N2 (Non-blocking): Codex test omitted explicit `inputTokens: 0` and `cachedInputTokens: 0` branches. | Accept | Expanded `codex-runtime.test.ts` to assert missing `cachedInputTokens`, zero-denominator (`inputTokens: 0`), and explicit zero hit (`cachedInputTokens: 0` with positive input). | None. |
| N3 (Non-blocking): Stale wording in `activity.ts` JSDoc and task docs after multi-runtime expansion. | Accept | Clarified `speed.generationMs` JSDoc for both decode-window (unAgent) and monotonic request-to-response `durationMs` (Pi), and updated task/KB docs. | None. |
| N4 (Non-blocking): Pi 1.11.0 `navigateTree({ summarize: true })` persists `branch_summary` usage to `get_session_stats` without pushing an RPC `entry_appended` event. | Accept (document limit) | Documented as an upstream Pi 1.11.0 live-visibility limitation (restored on startup/resume via `get_session_stats`); no polling or transcript scanning added, consistent with operator ruling ("拿不到的就算了"). | None. |

## Coverage limits and residual risks

- End-to-end live testing against an updated `unagent-daemon` binary emitting `timing.generationMs` awaits release of companion PR [unagent-dev/unagent#25](https://github.com/unagent-dev/unagent/pull/25); Dreamux unit tests directly verify the agreed JSON-RPC `model/usage` payload (both live and `session.resume` replay) and Feishu COT summary formatting.
- Pi's `get_session_stats` does not retain historical `durationMs` across restarts (so Pi `speed` reflects live timed assistant responses in the current process), and Pi 1.11.0 `navigateTree({ summarize: true })` `branch_summary` usage is reflected on startup/resume via `get_session_stats` rather than pushed over RPC.
- Live Feishu UI rendering and live model-gated Codex suites (`DREAMUX_RUN_LIVE_MODEL_GATE=1`) were not exercised locally.
