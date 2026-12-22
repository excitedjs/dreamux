# Final Technical Solution: Fix Feishu COT error termination and provider failure parity

## Architecture and entropy summary

This change fixes two root causes with minimal new state and zero new concepts,
event kinds, or cross-layer hops:

1. **Feishu COT wire ordering and failure termination**:
   - One scalar `lastTimestamp` inside `createFeishuCotClient` guarantees
     strictly increasing per-event wire timestamps without per-card maps.
   - `CotCardWriter` invokes the already-existing `io.completeWithError`
     (`completeCot({ reason: 'error' })`) whenever a card finishes with
     `terminalIntent === 'failed'`, matching live Probe D.
2. **Uniform provider error semantics**:
   - Aligns all five runtime providers onto one clear `turn.ended` rule:
     unexpected crash / transport loss / idle timeout -> `failed` with reason;
     deliberate `stop()` / fence / `interrupt()` -> `interrupted`;
     failed `start()` rollback -> emit no `turn.ended` so Core's
     `projectFailedEnd` owns the startup failure card.

No new types, registries, or config options are introduced.

## Owning components and exact changes

### 1. `@excitedjs/dreamux-types`

- **`packages/dreamux-types/src/activity.ts`**:
  - Update the `turn.ended` JSDoc so `failed` explicitly covers both proven
    native turn errors and unexpected runtime/transport loss, while
    `interrupted` covers explicit stops, interrupts, and deliberate teardown.

### 2. `@excitedjs/feishu-transport`

- **`packages/channel/feishu-transport/src/transport/cot.ts`**:
  - Inside `createFeishuCotClient`, wrap `now` with a monotonic counter:
    ```ts
    let lastTimestamp = 0;
    const nextTimestamp = (): number => {
      const current = now();
      lastTimestamp = current > lastTimestamp ? current : lastTimestamp + 1;
      return lastTimestamp;
    };
    ```
  - Pass `nextTimestamp` to `toWireEvent` in `appendCot`. This ensures every
    event within a batch and across successive batches has a strictly greater
    millisecond timestamp, eliminating Feishu's same-timestamp reordering
    observed in Probe A.
- **`packages/channel/feishu-transport/tests/cot.test.ts`**:
  - Update the multi-event constant-clock test to assert strictly increasing
    timestamps (`+1ms` per event) and add a cross-batch constant-clock
    monotonicity test.

### 3. `@excitedjs/feishu-channel`

- **`packages/channel/feishu-channel/src/cot/writer.ts`**:
  - In `runFlush()`:
    - On the normal finishing path (`if (finishing)`): when
      `presentation.terminalIntent === 'failed'`, call
      `await io.completeWithError({ cotId, messageId })` right after
      `io.append(...)` succeeds, before logging `Feishu COT finished`.
    - On the quarantined terminal path (`if (presentation.quarantined)`):
      when `presentation.terminalIntent === 'failed'`, call
      `await io.completeWithError({ cotId, messageId })` right after
      `io.append(...)` succeeds.
  - Keep `RUN_ERROR` in the append batch (Probe D confirmed `RUN_ERROR` +
    `completeCot(reason: 'error')` produces a single clean `任务失败` header
    and footer with no duplication).
  - Do not call `completeCot` for `completed` or `interrupted` terminals
    (`RUN_FINISHED` `done` / `interrupted` already terminate cleanly).
- **`packages/channel/feishu-channel/src/cot/card.ts`**:
  - Update the `runTerminalEvent` doc comment to document the 2026-12-22 Probe
    A-D finding: `RUN_ERROR` alone does not terminate the card on the Feishu
    client and must be paired with `completeCot({ reason: 'error' })` in
    `writer.ts`.
- **`packages/channel/feishu-channel/tests/feishu-cot.test.ts`** (and any
  affected COT tests):
  - Assert that `turn.ended` (`failed`) triggers `completeCot({ reason: 'error' })`
    after `appendCot` (`RUN_ERROR`), while `completed` and `interrupted` do not.

### 4. `@excitedjs/agent-runtime-unagent`

- **`packages/agent-runtime/unagent/src/rpc.ts`**:
  - `failTransport(error: Error, options?: { emitTurnEnd?: boolean })`: change
    `emitTurnEnded` status from `'interrupted'` to `'failed'` (with
    `error.message`), gated by `options?.emitTurnEnd !== false`.
  - `closeForStop(options?: { emitTurnEnd?: boolean })`: gate
    `emitTurnEnded('interrupted', 'runtime stopped')` on
    `options?.emitTurnEnd !== false`.
- **`packages/agent-runtime/unagent/src/runtime.ts`**:
  - In `rollbackPartialStart()`: call `rpc.closeForStop({ emitTurnEnd: false })`
    so a failed `start()` never prematurely closes the COT card ahead of Core's
    `projectFailedEnd`.
  - In `handleUnexpectedFailure()`: capture `const wasReady = this.ready;`
    before clearing `this.ready = false`, and pass
    `{ emitTurnEnd: wasReady }` to `rpc.failTransport(error, ...)`.
  - In `teardownNative()`: pass `{ emitTurnEnd: wasReady }` (only emit
    interrupted teardown end when the runtime had reached ready state).

### 5. `@excitedjs/agent-runtime-pi`

- **`packages/agent-runtime/pi/src/activity-live.ts`**:
  - Allow `emitTeardownEnd(reason: string | null, status: 'failed' | 'interrupted' = 'interrupted')`
    (or emit `'failed'` directly on transport loss).
- **`packages/agent-runtime/pi/src/rpc.ts`**:
  - `failTransport(error: Error, options?: { emitTurnEnd?: boolean })`: emit
    `turn.ended` with `status: 'failed'` and `error.message` when
    `options?.emitTurnEnd !== false`.
  - `closeForStop(options?: { emitTurnEnd?: boolean })`: gate
    `emitTeardownEnd('runtime stopped')` on `options?.emitTurnEnd !== false`.
- **`packages/agent-runtime/pi/src/runtime.ts`**:
  - In `rollbackPartialStart()`: call `rpc.closeForStop({ emitTurnEnd: false })`.
  - In `handleUnexpectedFailure()`: capture `const wasReady = this.ready;`
    before clearing `this.ready = false`, and pass `{ emitTurnEnd: wasReady }`
    to `rpc.failTransport(error, ...)`.
  - In `teardownNative()`: emit teardown end only if the runtime was ready
    (avoiding premature `interrupted` when `stop()` races a failing start).

### 6. `@excitedjs/agent-runtime-codex`

- **`packages/agent-runtime/codex/src/events.ts`**:
  - In `turn/completed`: treat `params.turn.error != null || params.turn.status === 'failed'`
    as a failed terminal `Error(params.turn.error?.message || 'codex turn failed')`.
- **`packages/agent-runtime/codex/src/turn-manager.ts`**:
  - Add an optional `failure?: Error` parameter to `stop(failure?: Error)` (or
    a single-flight guard with `failProtocol`): when `stop` is triggered by
    transport loss (`failure !== undefined`), close reasoning, emit
    `endNativeTurn('failed', failure.message)` once (unless `protocolFailure`
    already emitted one), and settle unsettled submissions as
    `{ kind: 'failed', error: failure }`.
  - On failed startup rollback (`cleanupOnFailure` before `ready`), suppress
    `turn.ended` emission (`stop({ emitTurnEnd: false })`).
- **`packages/agent-runtime/codex/src/runtime.ts`**:
  - In `handleTransportLoss(reason)`: capture `const wasReady = this.status === 'ready';`,
    and when tearing down after transport loss on a live runtime, pass
    `new Error(reason)` so `turnManager` emits `turn.ended('failed', reason)`
    once (still single-flighted with any concurrent `stop()`).
  - In `cleanupOnFailure()`: suppress `turn.ended` emission during failed start
    rollback.

### 7. `@excitedjs/agent-runtime-antigravity`

- **`packages/agent-runtime/antigravity/src/acp/runtime.ts`**:
  - In `transportLost(error)`: emit `turn.ended` with `status: 'failed'` and
    `reason: error.message` instead of `'interrupted'`.
- **`packages/agent-runtime/antigravity/src/stream-json/runtime.ts`**:
  - In `transportLost(supervised, error)`: emit `turn.ended` with
    `status: 'failed'` and `reason: error.message` instead of `'interrupted'`.
- **`packages/agent-runtime/antigravity/src/tmux/terminal.ts`**:
  - In `teardown(error?: Error)`: emit `status: error ? 'failed' : 'interrupted'`
    with `reason: error?.message ?? null`.
- Update the existing transport-loss assertions in `acp-runtime.test.ts` and
  add regression tests for stream-json and tmux error teardown.

### 8. `@excitedjs/agent-runtime-claude-code`

- **`packages/agent-runtime/claude-code/src/rpc.ts`**:
  - On `command_lifecycle` `discarded`, `refused`, or unconsumed `cancelled`:
    when the rejected request was already admitted (`request.admit === null` or
    already accepted) and no other active/consumed turn remains to emit a
    native `result`, emit `turn.ended('failed', error.message)` via
    `options.events` (closing open reasoning if any through `onProtocolEvent`
    or a dedicated failed-command hook) so the COT card never hangs open.
  - In `turnFailureMessage(outcome)`: fall back to `outcome.text` whenever
    `outcome.errors` is empty (not only when `outcome.subtype === 'success'`),
    before falling back to `outcome.terminalReason` / `outcome.subtype`.

## Affected contracts, compatibility, and changelog

- No config or persisted state schema changes (no `BREAKING:` notes).
- All affected packages receive ordinary `patch` Rush change files via
  `rush change`.
- Knowledge base updates in the same PR:
  - `.agents/domains/channel.md`: update Feishu COT wire terminal and
    monotonic timestamp facts (superseding the earlier claim that `RUN_ERROR`
    alone terminates a card without `completeCot`).
  - `.agents/domains/provider-runtime.md`: document uniform `turn.ended`
    `failed` semantics for transport loss / unexpected exit / idle timeout and
    no-`turn.ended` startup rollback invariant.

## Verification plan

1. Unit & integration tests across all 7 touched packages covering:
   - Monotonic timestamps in `feishu-transport` (`cot.test.ts`);
   - `completeCot({ reason: 'error' })` on failed COT terminals in
     `feishu-channel` (`feishu-cot.test.ts`);
   - Transport loss -> `turn.ended('failed', reason)` and failed `start()`
     rollback -> zero `turn.ended` across `unagent`, `pi`, `codex`, and
     `antigravity`;
   - `claude-code` `command_lifecycle` `discarded`/`refused`/unconsumed
     `cancelled` -> `turn.ended('failed', reason)` and `turnFailureMessage`
     text fallback;
   - `codex` `turn/completed` with `status: 'failed'` and `error: null` ->
     `turn.ended('failed', ...)`.
2. Full monorepo green line:
   - `node common/scripts/install-run-rush.js build`
   - `node common/scripts/install-run-rush.js lint`
   - `node common/scripts/install-run-rush.js test` (with explicit note if live
     Codex is skipped/unavailable)
   - `node common/scripts/install-run-rush.js typecheck:tests`
   - `node .agents/scripts/check.mjs`
   - `git diff --check`
3. Independent review before knowledge closeout and PR submission.

## Known limitations

- Real-model live tests depend on upstream model reachability; deterministic
  transport and runtime unit/integration tests cover every code path locally.
- Live Feishu rendering of the exact fix wire shape (`mono-ts` + `RUN_ERROR` +
  `completeCot(reason: 'error')`) was already verified directly in Probe D on
  2026-12-22.
