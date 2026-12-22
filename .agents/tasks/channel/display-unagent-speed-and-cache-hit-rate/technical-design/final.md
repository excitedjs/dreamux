# Final Technical Solution

## Owning components and intended behavior

1. **Neutral Activity Contract (`packages/dreamux-types/src/activity.ts`)**
   - Extend the `token.usage` arm of `RuntimeActivity` with two optional structured fields (single absent state: omitted/`undefined`, no redundant `| null`):
     ```ts
     readonly cache?: {
       readonly cachedTokens: number;
       readonly cacheBaseTokens: number;
     };
     readonly speed?: {
       readonly outputTokens: number;
       readonly generationMs: number;
     };
     ```
   - Both fields are session-cumulative structured counters over the subset of requests that reported the corresponding telemetry (`cacheBaseTokens` only counts requests reporting cache tokens; `speed.outputTokens` only counts requests with positive `generationMs`).
   - Because both fields are optional, existing runtime providers (`codex`, `claude-code`, `pi`, `antigravity`) require no code changes, and `conversation-projection.ts` continues passing `token.usage` through unchanged.

2. **unAgent Runtime Provider (`packages/agent-runtime/unagent/src/activity-live.ts`)**
   - Update `UnagentLiveActivity` to track four additional session-cumulative counters alongside `totalInputTokens` and `totalOutputTokens`:
     - `totalCachedTokens = 0`, `totalCacheBaseTokens = 0`
     - `totalSpeedOutputTokens = 0`, `totalGenerationMs = 0`
   - Update `accumulateUsage(event: Record<string, unknown>, markTurn: boolean)` so both `seedUsageFromEvents()` (resume replay) and `onSessionEvent()` (live `model/usage`) execute the exact same accumulation logic:
     - Read `usage = event['usage']` (must be a record):
       - `input = nonNegativeNumber(usage['input'])`
       - `output = nonNegativeNumber(usage['output'])`
       - Accumulate `totalInputTokens += input`, `totalOutputTokens += output`, and update `lastContextUsedTokens = input` when `input > 0` (unchanged; `usage.input` already includes `usage.cached`).
       - If `usage['cached']` is a finite number `>= 0`:
         - `totalCachedTokens += cached`
         - `totalCacheBaseTokens += input`
     - Read `timing = event['timing']`:
       - If `timing` is a record and `timing['generationMs']` is a finite number `> 0`:
         - `totalSpeedOutputTokens += output`
         - `totalGenerationMs += generationMs`
   - In `flushTurnUsage(turnId, occurredAt)`:
     - Include `cache: { cachedTokens: this.totalCachedTokens, cacheBaseTokens: this.totalCacheBaseTokens }` only when `this.totalCacheBaseTokens > 0`.
     - Include `speed: { outputTokens: this.totalSpeedOutputTokens, generationMs: this.totalGenerationMs }` only when `this.totalGenerationMs > 0`.

3. **Feishu COT Display Layer (`packages/channel/feishu-channel/src/cot/card.ts`)**
   - Update `tokenUsageSummary(event: CotTokenUsage)` to append optional speed and cache hit rate segments to the existing line:
     - Base line (unchanged):
       `Context usage ${contextUsage} | Token usage: total=${formatTokenCount(total)} input=${formatTokenCount(event.inputTokens)} output=${formatTokenCount(event.outputTokens)}`
     - Speed segment (only when `event.speed !== undefined && event.speed.generationMs > 0`):
       - Scaled before dividing (`Math.round((event.speed.outputTokens * 10_000) / event.speed.generationMs) / 10`) so exact half-up ties round cleanly without premature IEEE-754 division drift (up to 1 decimal, no trailing `.0`, matching `formatTokenCount`).
     - Cache segment (only when `event.cache !== undefined && event.cache.cacheBaseTokens > 0`):
       - Scaled before dividing (`Math.round((event.cache.cachedTokens * 100) / event.cache.cacheBaseTokens)`) so exact half-up percent ties round cleanly (matching `Context usage` rounding).
     - Confirmed label style (compact style):
       - Speed segment: `| ${Math.round(rate * 10) / 10} tok/s`
       - Cache segment: `| Cache ${hitPercent}%`
       - Combined example: `Context usage 8% | Token usage: total=2.1m input=2.1m output=24.4k | 42.3 tok/s | Cache 83%`

## Implementation boundary and non-goals

- **In scope**:
  - `packages/dreamux-types/src/activity.ts` (+ contract type test if applicable)
  - `packages/agent-runtime/unagent/src/activity-live.ts` and `packages/agent-runtime/unagent/tests/rpc-and-runtime.test.ts`
  - `packages/channel/feishu-channel/src/cot/card.ts` and `packages/channel/feishu-channel/tests/feishu-cot-token-usage.test.ts`
  - Rush change files (`patch`/`minor` additive changes; no `major`, no `BREAKING:`)
  - `.agents/` knowledge closeout (`product/README.md`, `domains/provider-runtime.md`, `domains/channel.md`, and this task record)
- **Out of scope**:
  - `unagent` upstream repository changes (handled in a parallel PR by the unAgent peer team)
  - Other Dreamux runtime providers (`codex`, `claude-code`, `pi`, `antigravity`)
  - Core redaction, state/config files, or cold activity readers

## Compatibility and upgrade impact

- Additive optional fields only; no persisted Dreamux config or state file changes.
- No `unagent` `protocolVersion` bump required. Older `unagent-daemon` builds omitting `timing` continue working without errors: cache hit rate displays whenever `usage.cached` is present, and speed is omitted cleanly.
- No `BREAKING:` or `Rebuild:` changelog entries needed.

## Verification plan

1. Unit tests in `packages/channel/feishu-channel/tests/feishu-cot-token-usage.test.ts`:
   - Existing cases remain green with no regressions when `cache` and `speed` are absent.
   - Cases with `speed` only, `cache` only, both `speed` and `cache`, decimal/integer `tok/s` rounding, and zero-denominator omission (`generationMs: 0`, `cacheBaseTokens: 0`).
2. Unit tests in `packages/agent-runtime/unagent/tests/rpc-and-runtime.test.ts`:
   - Live `model/usage` events with `usage.cached` and `timing.generationMs` emit paired cumulative `cache` and `speed` on `token.usage` without double-counting `cached` in `inputTokens`.
   - Mixed events (some lacking `usage.cached` or `timing.generationMs`, plus `session.resume` replayed events) preserve paired denominators so pre-timing events never inflate `speed.outputTokens` and non-cache events never dilute `cacheBaseTokens`.
   - Backward compatibility when neither `cached` nor `timing` is present (omits `cache` and `speed`).
3. Monorepo gates:
   - `node common/scripts/install-run-rush.js build`
   - `node common/scripts/install-run-rush.js lint`
   - `node common/scripts/install-run-rush.js test`
   - `node common/scripts/install-run-rush.js typecheck:tests`
   - `node .agents/scripts/check.mjs`
   - `git diff --check`
4. Independent read-only review via a Dreamux TeamMate before knowledge closeout and PR submission to `next`.

## Unresolved decisions and known limitations

- Awaiting explicit operator authorization on the development-approval card to enter `implementation`.
- End-to-end live verification with the updated `unagent-daemon` binary depends on the parallel `unagent` PR shipping `timing.generationMs`; Dreamux unit tests verify the agreed JSON-RPC wire payload directly.
