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

3. **Codex Runtime Provider (`packages/agent-runtime/codex/src/types.ts`, `packages/agent-runtime/codex/src/turn-manager.ts`)**
   - Declare optional `cachedInputTokens?: number` on `ThreadTokenUsage['total']`.
   - In `tokenUsageActivity()`, when `isTokenCount(usage.total.cachedInputTokens)` and `input > 0`, emit `cache: { cachedTokens: cachedInput, cacheBaseTokens: input }` (`total.inputTokens` already includes `cachedInputTokens`). Omit `cache` when `cachedInputTokens` is absent or `input === 0`. Omit `speed` (not reported by Codex app-server).

4. **Claude Code Runtime Provider (`packages/agent-runtime/claude-code/src/types.ts`, `packages/agent-runtime/claude-code/src/stream.ts`, `packages/agent-runtime/claude-code/src/runtime-activity.ts`)**
   - Extend `ResultEnvelope['tokenUsage']` and `TurnOutcome['tokenUsage']` with optional `cache?: { readonly cachedTokens: number; readonly cacheBaseTokens: number }`.
   - In `parseModelUsage()`, for each model entry that supplies a valid finite non-negative `cacheReadInputTokens`, accumulate `cachedTokens += cacheRead` and `cacheBaseTokens += input` (where `input = inputTokens + cacheReadInputTokens + cacheCreationInputTokens`). Include `cache` when `cacheBaseTokens > 0`.
   - In `handleProtocolEvent()`, forward `usage.cache` onto the emitted `token.usage` activity when present. Omit `speed` (no native decode timing).

5. **Pi Runtime Provider (`packages/agent-runtime/pi/src/rpc.ts`, `packages/agent-runtime/pi/src/activity-live.ts`)**
   - **Cache**: Move `get_session_stats` usage parsing into `PiLiveActivity.seedFromSessionStats()` (eliminating the redundant `PiUsageSeed` intermediate DTO and keeping usage-schema ownership in `activity-live.ts`), invoked synchronously inside `PiRpcClient.seedUsageFromStats()`'s `enqueueCommand()` response callback so trailing same-chunk `entry_appended` events are never overwritten. In `PiLiveActivity`, reuse `totalInputTokens` as the cache base and track `totalCachedTokens` plus `sawCacheTelemetry` across startup seed, live `message_end` (`assistant` / `toolResult`), `compaction_end`, and standalone `entry_appended` entries (`usage`, `branch_summary`, and `compaction`, with `compaction` sharing `applyCompaction` to clear stale context and emit `context.compacted`, without marking `sawUsageInRun`). Emit `cache: { cachedTokens, cacheBaseTokens: totalInputTokens }` in `emitRunSettled()` when `sawCacheTelemetry && totalInputTokens > 0` (matching Pi's own footer rule so providers that never report cache telemetry omit `Cache`).
   - **Speed**: In `handleMessageEnd()`, when `message.role === 'assistant'` carries a finite positive native `message.durationMs` (monotonic request-to-response duration set by `@earendil-works/pi-ai` `AssistantMessageEventStream`; never read `ToolResultMessage.durationMs`), pair `totalSpeedOutputTokens += output` with `totalGenerationMs += durationMs`. Emit `speed: { outputTokens: totalSpeedOutputTokens, generationMs: totalGenerationMs }` in `emitRunSettled()` when `totalGenerationMs > 0`. Historical `get_session_stats` outputs lack `durationMs` and stay excluded from `totalSpeedOutputTokens`.

6. **Core Broadcast Sealing (`packages/dreamux/src/platform/json-value.ts`)**
   - Update `deepFreeze()` to track visited objects via a `WeakSet<object>` rather than short-circuiting on `Object.isFrozen(value)`, so a shallow-frozen provider activity (`Object.freeze(activity)` from Codex, Claude Code, or Pi) never leaves nested `context`, `cache`, or `speed` objects mutable across broadcast listeners.

7. **Feishu COT Display Layer (`packages/channel/feishu-channel/src/cot/card.ts`)**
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
  - `packages/dreamux-types/src/activity.ts`
  - `packages/agent-runtime/unagent/src/activity-live.ts` and `packages/agent-runtime/unagent/tests/rpc-and-runtime.test.ts`
  - `packages/agent-runtime/codex/src/{types,turn-manager}.ts` and `packages/agent-runtime/codex/tests/codex-runtime.test.ts`
  - `packages/agent-runtime/claude-code/src/{types,stream,runtime-activity}.ts` and `packages/agent-runtime/claude-code/tests/{stream,runtime-activity}.test.ts`
  - `packages/agent-runtime/pi/src/{rpc,activity-live}.ts` and `packages/agent-runtime/pi/tests/rpc-and-runtime.test.ts`
  - `packages/channel/feishu-channel/src/cot/card.ts` and `packages/channel/feishu-channel/tests/feishu-cot-token-usage.test.ts`
  - Rush change files (`minor`/`patch` additive changes; no `major`, no `BREAKING:`)
  - `.agents/` knowledge closeout (`product/README.md`, `domains/provider-runtime.md`, and this task record)
- **Out of scope**:
  - `unagent` upstream repository changes (handled in companion PR [unagent-dev/unagent#25](https://github.com/unagent-dev/unagent/pull/25))
  - Antigravity (`@excitedjs/agent-runtime-antigravity`), whose ACP protocol has no cumulative `token.usage`, cache, or timing telemetry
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

- None unresolved; all requirements, display format, and multi-runtime scope decisions are operator-approved.
- End-to-end live verification with the updated `unagent-daemon` binary depends on release of companion PR [unagent-dev/unagent#25](https://github.com/unagent-dev/unagent/pull/25); Dreamux unit tests verify the agreed JSON-RPC wire payload directly.
- Pi's `get_session_stats` does not retain historical `durationMs` across restarts, so Pi's `speed` reflects live timed assistant responses in the current process while `cache` includes resumed history.
- In Pi 1.11.0, `navigateTree({ summarize: true })` persists `branch_summary` usage into `get_session_stats` without emitting an RPC `entry_appended` event; those totals are restored on startup/resume via `get_session_stats` (and `PiLiveActivity` also handles `branch_summary` if delivered via `entry_appended`).
