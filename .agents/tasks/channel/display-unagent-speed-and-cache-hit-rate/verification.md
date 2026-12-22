# Verification

## Local gates

| Command | Result | Notes |
| --- | --- | --- |
| `node common/scripts/install-run-rush.js build` | PASS (12/12 packages) | Clean build across `@excitedjs/dreamux-types`, `@excitedjs/agent-runtime-unagent`, `@excitedjs/feishu-channel`, `@excitedjs/dreamux`, and all sibling packages (re-run cleanly after review fixes). |
| `node common/scripts/install-run-rush.js lint` | PASS (12/12 packages) | ESLint (including no-sync-IO, provider import boundary, and max-lines) and Prettier clean across all packages after review fixes. |
| `node common/scripts/install-run-rush.js typecheck:tests` | PASS (11/11 test packages) | All package test suites typecheck cleanly against the updated `@excitedjs/dreamux-types` contract after review fixes. |
| `node common/scripts/install-run-rush.js test` | PASS | Full suite passed across `@excitedjs/dreamux-types`, `@excitedjs/agent-runtime-unagent`, `@excitedjs/feishu-channel`, `@excitedjs/dreamux` (standard live-model exclusion notice), and siblings; `@excitedjs/agent-runtime-antigravity` hit a transient tmux race under 64-way concurrency and passed cleanly on `rush test --only @excitedjs/agent-runtime-antigravity`. Re-ran `rush test --only @excitedjs/dreamux-types --only @excitedjs/agent-runtime-unagent --only @excitedjs/feishu-channel` cleanly after review fixes. |
| `node .agents/scripts/check.mjs` | PASS | Validates task records, KB links, and trunk-readiness rules. |
| `git diff --check` | PASS | Confirms clean whitespace and patch formatting. |

## Independent review and adjudication

- Reviewer: Independent read-only TeamMate (`gpt-astra`, `tm-reviewer-unagent-usage-6sqos3`).
- Review target and coverage: Full working-tree diff across `packages/dreamux-types/src/activity.ts`, `packages/agent-runtime/unagent/src/activity-live.ts`, `packages/agent-runtime/unagent/tests/rpc-and-runtime.test.ts`, `packages/channel/feishu-channel/src/cot/card.ts`, `packages/channel/feishu-channel/tests/feishu-cot-token-usage.test.ts`, plus surrounding provider/Core/Feishu paths (`rpc.ts`, `runtime.ts`, `conversation-projection.ts`, `seal.ts`, `cot/adapter.ts`, sibling runtime providers, and task/KB docs).
- Round 1 verdict: `REQUEST_CHANGES` (1 blocking arithmetic finding, 1 non-blocking test coverage finding).
- Round 2 holistic re-review verdict: `APPROVE` (0 blocking, 0 non-blocking findings; cross-checked 28,804 exact integer tie/rounding pairs plus live/replay/Core/Feishu paths).

| Finding | Accept, reject, or defer | Evidence and reason | Operator ruling affected |
| --- | --- | --- | --- |
| Blocking: `card.ts` divided before scaling (`outputTokens / (generationMs / 1_000) * 10` and `(cachedTokens / cacheBaseTokens) * 100`), causing IEEE-754 half-up ties (`31.25` -> `31.2`, `57.5%` -> `57%`) to round down. | Accept | Reproduced with `{ input: 25600, output: 34, cached: 14720 }` + `{ generationMs: 1088 }`. Fixed by scaling numerator before dividing (`Math.round((outputTokens * 10_000) / generationMs) / 10` and `Math.round((cachedTokens * 100) / cacheBaseTokens)`), added regression test, and updated `technical-design/final.md`. | None (pure arithmetic bug within approved rounding rule). |
| Non-blocking: `UnagentLiveActivity` test only called `flushTurnUsage` once, so a regression resetting cumulative counters after the first flush would not be caught. | Accept | Added a second untimed/uncached turn and second `flushTurnUsage` assertion in `rpc-and-runtime.test.ts` verifying totals advance while prior `cache` and `speed` counters persist. | None (in-scope test coverage). |

## Coverage limits and residual risks

- End-to-end live testing against an updated `unagent-daemon` binary emitting `timing.generationMs` awaits release of companion PR [unagent-dev/unagent#25](https://github.com/unagent-dev/unagent/pull/25); Dreamux unit tests directly verify the agreed JSON-RPC `model/usage` payload (both live and `session.resume` replay) and Feishu COT summary formatting.
- Live Feishu UI rendering and live model-gated Codex suites (`DREAMUX_RUN_LIVE_MODEL_GATE=1`) were not exercised locally.
