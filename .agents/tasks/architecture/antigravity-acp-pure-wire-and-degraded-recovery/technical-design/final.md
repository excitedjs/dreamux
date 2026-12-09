# Final Technical Solution

## Summary

Two layers address both root causes with net entropy reduction across `@excitedjs/agent-runtime-antigravity`, `@excitedjs/dreamux`, `@excitedjs/agent-runtime-claude-code`, and `@excitedjs/agent-runtime-codex`:

1. **Layer 1 (Pure-ACP `AcpRuntime` + `AcpActivity`):** Delete live `transcript_full.jsonl` tailing, 100ms polling, `USER_INPUT` write-order matching, `NativeGroup` reconstruction, and `hasRunningTools`/`hasFailedTools` settlement hacks. Drive settlement and `resultText` purely from ACP wire notifications and `PromptResponse`, protected by an inactivity watchdog (`ACP_TURN_IDLE_TIMEOUT_MS = 600_000`) for silent/stalled turns.
2. **Layer 2 (Unified Core `degraded` Recovery):** Make Core `RuntimeGeneration` + `AgentRuntimeStateStore` + `AgentService` the single owner of `degraded` runtime replacement and exact-resume across all providers, and remove duplicate internal self-restart loops from `ClaudeCodeRuntime` and `CodexRuntime`.

---

## Layer 1: Pure-ACP `AcpRuntime` & `AcpActivity`

### 1. `packages/agent-runtime/antigravity/src/acp/activity.ts`

- Remove `runningTools`, `failedTools`, `hasRunningTools()`, `hasFailedTools()`, `clearFailedTools()`.
- Add `private readonly seenTools = new Set<string>()`, `private currentWriteSeq = 0`, and `private finalMessageChunks: Array<{ writeSeq: number; text: string }> = []`.
- `notePromptWritten(writeSeq: number)`: records the monotonic write sequence of the newest written prompt; `messageChunk()` tags every streamed `agent_message_chunk` directly with `currentWriteSeq` (independent of live display block flushing, preserving full post-tool text even if interleaved with `agent_thought_chunk`).
- `discardTextBefore(minRemainingWriteSeq: number)`: filters `finalMessageChunks` to `chunk.writeSeq >= minRemainingWriteSeq`, shared by partial non-`end_turn` settlement (`finishPartialTurn()`) and partial `RequestError` settlement whenever a prompt is removed early while other written prompts (including handed-off predecessors) remain in the wave.
- `tool(update)`:
  - Immediately when `id` is non-empty and `!this.seenTools.has(id)` (independent of `name` presence or initial `status`, including first-observation `failed`/`completed` tools): add `id` to `this.seenTools`, call `this.closeReasoning()` and `this.flushCurrentMessage()`, and clear `this.finalMessageChunks.length = 0` so pre-tool narration never leaks into final `resultText`.
- `finishTurn(reason)`:
  - Calls `this.closeReasoning()` and `this.flushCurrentMessage()`.
  - Captures `const resultText = reason === 'end_turn' && this.finalMessageChunks.length > 0 ? this.finalMessageChunks.map(c => c.text).join('') : null`, clears `this.finalMessageChunks.length = 0` and `this.seenTools.clear()`.
  - On `cancelled`: emits `turn.ended('interrupted', null)` and returns `null`.
  - Otherwise creates frozen `RuntimeCompletion` (`completed` with `resultText`, or `failed` with `new Error('Antigravity ACP stopped: ' + reason)`), emits `turn.result` and `turn.ended`, and returns `completion`.
- `finishFailed(reason: string)`:
  - Calls `this.closeReasoning()`, `this.flushCurrentMessage()`, clears `this.finalMessageChunks.length = 0` and `this.seenTools.clear()`, and emits `turn.ended('failed', reason)` without emitting `turn.result` (closing live display cards on admitted `RequestError` failures).
- `reset()`: closes reasoning and clears `currentMessage`, `currentWriteSeq`, `finalMessageChunks`, `tools`, `startedTools`, `seenTools`.

### 2. `packages/agent-runtime/antigravity/src/acp/runtime.ts`

- Remove all `LiveTranscript` / `records.ts` / `paths.ts` imports and transcript polling/matching state (`transcript`, `transcriptTimer`, `readingTranscript`, `readTranscriptAgain`, `readTranscript()`, `observeRecord()`, `NativeGroup`, `groups`, `group`, `completeGroups()`, `Prompt.inputText`, `Prompt.group`).
- **Inactivity watchdog:**
  - `const ACP_TURN_IDLE_TIMEOUT_MS = 600_000;`
  - `private idleTimer: NodeJS.Timeout | null = null;`
  - Started on the first pending prompt (`ensureIdleTimer()` on `submit()`, never extending an already-running timer on periodic local submissions such as cron); reset only on genuine inbound wire progress (`onUpdate()`, `onTerminal()`, or wire `RequestError`); cleared when `this.prompts.size === 0` or on `stop()`, `transportLost()`, `terminateForFence()`.
  - On timeout while `this.ready && !this.stopped && this.prompts.size > 0`, invoke `this.transportLost(new Error('Antigravity ACP turn timed out without wire progress'))`.
- **Written-wave settlement:**
  - Only prompts with `prompt.writeStarted === true` participate in the active native wave; unwritten queued prompts (`writeStarted === false`) are never blocked on or folded into an earlier completed prompt.
  - **`onTerminal(prompt, response)`:**
    - Validates `stopReason`; invalid routes to `onRequestError`.
    - Calls `this.admit(prompt)`; if `!prompt.admitted`, returns.
    - Sets `prompt.response = reason; prompt.responseOrder = ++this.responseOrder;`.
    - If `reason !== 'end_turn'` (`cancelled`, `refusal`, `max_tokens`, `max_turn_requests`):
      - Check `writtenOpen = [...this.prompts.values()].filter(p => p.writeStarted && p.response === null)`.
      - If `remaining.some(p => p.response === null)`: compute `minRemainingWriteSeq` across all remaining written wave members (including handed-off `end_turn` predecessors as well as still-open prompts) and settle ONLY `[prompt]` immediately via `activity.finishPartialTurn(reason, minRemainingWriteSeq)` (preserving accumulated text belonging to remaining wave members while discarding any prefix produced before the earliest remaining member was written, so neither `cancelled` nor `refusal` corrupts the surviving wave and `interrupt()` returns `'interrupted'` immediately).
      - If `writtenOpen.length === 0`: settle all `writeStarted` prompts in the wave together with `finishNativeTerminal(written, reason)`.
    - If `reason === 'end_turn'`:
      - Call `this.maybeFinishWave()`: if all `writeStarted` prompts have `prompt.response !== null`, select the latest `responseOrder` reason and settle all `writeStarted` prompts together via `finishNativeTerminal(written, reason)`.
    - Update `idleTimer`.
  - **`onRequestError(prompt, error)`:**
    - If `prompt.finished`, returns.
    - If `error instanceof RequestError && prompt.writeStarted`, calls `this.admit(prompt)`.
    - Records `wasAdmitted = prompt.admitted`; if `!wasAdmitted`, admits as `ambiguous` (`writeStarted`) or `failed`.
    - Inspects `otherWritten = [...this.prompts.values()].filter(p => p !== prompt && p.writeStarted)` BEFORE deleting `prompt`:
      - If `otherWritten.some(p => p.response === null)`: another written prompt is still active (e.g. permission conflict on a second prompt, or an earlier prompt failing while a later prompt continues) -> call `this.activity.discardTextBefore(minRemainingWriteSeq)` across `otherWritten` and settle ONLY `prompt` as `{ kind: 'failed', error }` without emitting `turn.ended`.
      - Else if `otherWritten.length > 0`: earlier written prompt(s) had handed off (`response === 'end_turn'`) to this failed prompt -> emit ONE `this.activity.finishFailed(error.message)` (when `this.ready && !this.stopped`) and settle `[...otherWritten, prompt]` as `{ kind: 'failed', error }`.
      - Else (`otherWritten.length === 0`): if `wasAdmitted && this.ready && !this.stopped`, emit `this.activity.finishFailed(error.message)`; settle `prompt` as `{ kind: 'failed', error }`.
    - Update `idleTimer`.
  - **`transportLost(error)`:**
    - Sets `this.ready = false`, clears `idleTimer`, directly fails all prompts (without calling `finishFailed` or `maybeFinishWave`), calls `this.activity.reset()`, emits one `turn.ended('interrupted', error.message)`, closes connection, stops child, publishes `degraded`.

---

## Layer 2: Unified Core `degraded` Recovery & Provider Cleanup

### 1. `packages/dreamux/src/service/agent/runtime-state.ts`

- Track `private runtimeDegraded = false`:
  - Set to `true` **synchronously** inside `publish(lease, update)` when `lease === this.currentLease` and (`(update.kind === 'status' && update.status === 'degraded')` or `update.kind === 'session_lost'`), eliminating the async persistence lag window.
  - Sticky for the lifetime of the active lease and cleared only on `leaseRuntimeGeneration()` or `revokeRuntimeGeneration()` (so an earlier `ready` persistence callback completing after `degraded` cannot clear it); the async `.then()` callback also re-checks `lease === this.currentLease` before updating `lastRuntimeStatus`.
- Expose `isRuntimeDegraded(): boolean` (returns `this.runtimeDegraded || this.lastRuntimeStatus === 'degraded'`).

### 2. `packages/dreamux/src/service/agent/runtime-generation.ts`

- Add `private stopGeneration = 0`, incremented synchronously at the very start of `stopRuntime()` before any `await`.
- `ensureStarted()`:
  - If `this.starting !== null`, return `this.starting`.
  - If `this.live !== null && !this.state.isRuntimeDegraded()`, return.
  - Capture `const stopGen = this.stopGeneration` and run `this.ensureLive(stopGen)` as `this.starting`.
- `ensureLive(stopGen)`:
  - If `this.live !== null`: call `await this.retireDegradedRuntime()`.
  - If `stopGen !== this.stopGeneration`, return without constructing a replacement runtime (prevents `stopRuntime()` deadlock!).
  - Call `await this.startFromRecord(stopGen)` — inside `startFromRecord(stopGen)`, check `stopGen !== this.stopGeneration` right after `createRuntime()` (rolling back and stopping immediately instead of entering `runtime.start()` if `stopRuntime()` started concurrently).
- `retireDegradedRuntime()`:
  - Stops ONLY the currently held degraded `this.live` runtime via `stopOwnedRuntime` (never calling `stopRuntime()`, avoiding self-deadlock on `await this.starting`), clears `this.continuity`, revokes generation lease, releases MCP leases.
  - If `runtime.stop()` fails, retains `this.live` (preserving termination authority for later retry) and throws `RuntimeTerminationUnproven`.

### 3. `packages/dreamux/src/service/agent/service.ts`

- Add `private closeInFlight = false` set around `transitionToClosed()` so `stopForHost()` can distinguish an active `close()` from `phase === 'closing'` left by `RuntimeTerminationUnproven`:
  - `stopForHost()`: returns immediately when `this.phase === 'closed' || this.closeInFlight || (this.phase === 'closing' && this.runtimeGeneration.hasNoRuntimeAuthority())`; otherwise runs `convergeRuntimeWork()` so unproven handles are retried during host shutdown.
- `ensureRuntimeStarted()`:
  - If `this.state.isRuntimeDegraded()` before calling `ensureStarted()`, drains prior admissions (`await this.drainAdmissions()`) after `ensureStarted()` succeeds so old generation continuations have settled cleanly before new submissions attach.
- `admitToRuntime(input, text, wake)`:
  - `wake: true`: calls `ensureRuntimeStarted()`.
  - `wake: false` (Option 2A): calls `existingRuntimeAfterStart()`; if `null` (dormant), returns `{ status: 'stopped' }`; if non-null and `this.state.isRuntimeDegraded()`, calls `ensureRuntimeStarted()` to recover the already-live-but-degraded entity.
  - After optional `await this.state.update({ intent: input.intent })`: re-checks `this.phase !== 'active' || this.hostStop !== null`, and if the runtime degraded or began recovering during the async intent write, re-runs `ensureRuntimeStarted()` (for `wake: true`) or awaits `existingRuntimeAfterStart()` before calling `mustRuntime()`.

### 4. Remove Duplicate Provider-Internal Self-Restart

- **`packages/agent-runtime/claude-code/src/runtime.ts` (and `src/types.ts`):**
  - Remove `sessionStarting` and `ensureSession()`. Call `createSession()` only from `startRuntime()`.
  - On `submit()` (`acceptInput()`): if `this.stopped || this.fence.isFenced`, return `{ status: 'stopped' }`; if `this.status !== 'ready' || !session || !session.isAlive()`, return `{ status: 'failed', error: new Error('claude-code runtime is not ready') }`.
  - On `onSessionExit()`: retain existing teardown + `setStatus('degraded', error)` so Core replaces the generation on next use.
- **`packages/agent-runtime/codex/src/runtime.ts` (and `provider.ts`, `runtime-deps.ts`, `README.md`):**
  - Remove `DEFAULT_RESTART_BACKOFF_BASE_MS`, `DEFAULT_RESTART_BACKOFF_MAX_MS`, `restarting`, `restartAttempts`, `restartTimer`, `scheduleRestart()`, `restartCodexRuntime()`, `restartDelayMs()`, `clearRestartTimer()`, `allowFreshFallback`, and the `session_lost` fresh-thread fallback branch in `resolveThread()`.
  - Replace `handleChildExit()` and `handleClientClose()` with `handleTransportLoss(reason)`: marks `status = 'degraded'`, publishes `status: 'degraded'` via `fence.publishDetached(...)`, and runs `teardownCodexRuntime()` in the background (retaining any unproven handle for `stop()`).
  - Keep `CodexAgentRuntimeProviderOptions` exported as an empty/compatible options interface (or remove unused backoff fields cleanly from internal `CodexRuntimeDeps` and README; note `CodexAgentRuntimeProviderOptions` has no callers in the repo passing backoff fields).

---

## Verification Plan

1. Rewrite and expand `packages/agent-runtime/antigravity/tests/acp-runtime.test.ts` and `acp-activity.test.ts` for pure-ACP wire semantics (including watchdog timeout, unwritten prompt isolation, non-`end_turn` non-overwrite, `RequestError` CoT closure & handed-off failure, first-observation tool narration reset, thought/message interleaving, and `session/load` replay non-leak).
2. Add focused Core `degraded` recovery tests in `packages/dreamux/tests/` covering: `wake: true` recovery with exact `session_id` + fresh `config.current()`, `wake: false` recovery for live-but-degraded vs non-waking for dormant, single-flight concurrent submits, `stopRuntime()`/`close()`/`stopForHost()` racing recovery without deadlock, `RuntimeTerminationUnproven` preventing double-spawn while staying reachable by `stopForHost()`, synchronous degraded flag eliminating async write lag, and async `intent` persistence racing recovery.
3. Update `packages/agent-runtime/claude-code/tests/runtime.test.ts` and `packages/agent-runtime/codex/tests/codex-runtime.test.ts` to assert single-generation degraded teardown without internal respawn / silent fresh-thread fallback.
4. Run full Rush gates: `build`, `lint`, `test`, `typecheck:tests`, `node .agents/scripts/check.mjs`, `git diff --check`.
5. Run independent implementation review via `seed` and `gpt-astra`.
