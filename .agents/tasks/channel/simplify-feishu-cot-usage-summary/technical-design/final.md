# Final Technical Solution

## Owning component and intended behavior

- **Owner:** `packages/channel/feishu-channel/src/cot/card.ts` (`tokenUsageSummary`).
- Formatting of `RuntimeActivity['token.usage']` remains exclusively in this Feishu display module.
- Update `tokenUsageSummary(event: CotTokenUsage): string` so its segments are:
  1. `ctx ${contextUsage}` where `contextUsage` keeps its existing computation (`<percent>%`, `formatTokenCount(context.usedTokens)`, or `'n/a'`).
  2. `total=${formatTokenCount(total)} in=${formatTokenCount(event.inputTokens)} out=${formatTokenCount(event.outputTokens)}`.
  3. Optional `${rate} tok/s` when `event.speed !== undefined && event.speed.generationMs > 0` (unchanged).
  4. Optional `cache ${hitPercent}%` when `event.cache !== undefined && event.cache.cacheBaseTokens > 0`.
- Join all present segments with `' | '`.

## Implementation boundary and non-goals

- **In scope:**
  - `packages/channel/feishu-channel/src/cot/card.ts`: update the three literal label templates in `tokenUsageSummary`.
  - `packages/channel/feishu-channel/tests/feishu-cot-token-usage.test.ts`: update expected formatted strings across all cases.
  - `packages/channel/feishu-channel/tests/feishu-cot-delivery.test.ts`: update expected rendered usage lines in COT delivery assertions.
  - `packages/channel/feishu-channel/tests/feishu-bind-access-ingress.test.ts`: update the public-progress allowlist assertion from `'Token usage:'` to the rendered summary string `'ctx 15% | total=1.5k in=1.2k out=300'`.
  - `.agents/product/README.md`: update the user-visible COT usage line description in "Observing agents".
  - Rush change file (`patch`) for `@excitedjs/feishu-channel`.
- **Out of scope:**
  - No changes to `@excitedjs/dreamux-types`, `@excitedjs/dreamux`, or any `@excitedjs/agent-runtime-*` package.
  - No changes to calculation, rounding, count compaction, or omission rules.
  - No changes to persisted state, configuration files, or maintenance skills.

## Contracts, compatibility, and upgrade impact

- **Display-only change:** `token.usage` is a live-only display activity; no persisted file, config schema, or cross-process contract changes.
- **Upgrade impact:** None (`patch` change note only; no `BREAKING:` or `Rebuild:`).

## Verification plan

1. Update and run `@excitedjs/feishu-channel` unit/integration tests covering:
   - Percentage, windowless, and `n/a` context modes (`ctx ...`).
   - Compact token count formatting (`total=... in=... out=...`).
   - Speed-only, cache-only, both-present, tie-rounding, and zero-denominator omission (`| ... tok/s`, `| cache ...%`).
   - End-to-end Feishu COT card delivery and public-progress allowlist projection.
2. Run full monorepo gates:
   - `node common/scripts/install-run-rush.js build`
   - `node common/scripts/install-run-rush.js lint`
   - `node common/scripts/install-run-rush.js test`
   - `node common/scripts/install-run-rush.js typecheck:tests`
3. Independent review of the complete diff against the requirement and repository rules.
4. Knowledge closeout validation:
   - `node .agents/scripts/check.mjs`
   - `git diff --check`

## Unresolved decisions and known limitations

- **Unresolved decisions:** None.
- **Known limitations:** Live Feishu client visual rendering is not exercised in automated unit tests; unit tests verify the exact AG-UI text delta payload appended to the COT card.
