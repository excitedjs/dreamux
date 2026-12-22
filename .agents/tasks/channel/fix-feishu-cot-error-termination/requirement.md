# Requirement: Fix Feishu COT error termination and provider failure parity

## Initial request

The operator reported that Feishu COT cards do not faithfully report provider
errors — specifically, an unAgent HTTP 429 rate-limit error appeared on the COT
card above the token usage summary line without terminating the card as failed —
and asked for a full end-to-end audit across all providers and a complete fix.

## Confirmed current behavior and evidence

1. **Feishu COT wire ordering and failure termination (verified via live four-card probe on 2026-12-22):**
   - When `unagent-daemon` encounters an HTTP 429 error, it emits
     `turn/completed` with `outcome.status === "failed"` and the full error
     text. `@excitedjs/agent-runtime-unagent` emits `token.usage` followed by
     `turn.ended` (`status: 'failed'`, `reason`), and `CotCardWriter` flushes
     both text messages plus `RUN_ERROR` (`{ code: 'RUN_FAILED' }`) in one
     `appendCot` batch.
   - `toWireEvent` in `packages/channel/feishu-transport/src/transport/cot.ts`
     calls `now()` synchronously for each event in a batch, stamping all events
     in the same batch with an identical millisecond `timestamp`.
   - `CotCardWriter` in `packages/channel/feishu-channel/src/cot/writer.ts`
     never calls `completeCot({ reason: 'error' })` on a normal `failed` turn
     terminal (it only calls `completeWithError` when `appendCot` itself throws).
   - Live probe results in the Feishu client:
     - **Probe A** (same timestamp, same batch, `RUN_ERROR` only): reproduced
       the incident — `end` (`429`) rendered above `usage`, and the card did
       not terminate as failed (header showed `Context usage ...`).
     - **Probe B** (strictly monotonic `+1ms` timestamps, same batch,
       `RUN_ERROR` only): fixed the ordering (`usage` above `429`), but the
       card still did **not** terminate as failed (header showed the `429` text).
     - **Probe C** (strictly monotonic `+1ms` timestamps, `RUN_ERROR` in a
       separate trailing batch 600ms later): fixed the ordering, but the card
       still did **not** terminate as failed.
     - **Probe D** (strictly monotonic `+1ms` timestamps, `RUN_ERROR`, plus
       `completeCot({ reason: 'error' })`): rendered the exact expected card —
       header `任务失败`, chronological body (`usage` then `429` error), and a
       single `任务失败` terminal footer.

2. **Cross-provider `turn.ended` error parity gaps (verified in current source on `next` after #519):**
   - **Unexpected process exit / transport loss / idle timeout reported as `interrupted`:**
     - `unagent` (`packages/agent-runtime/unagent/src/rpc.ts`, `failTransport`):
       emits `turn.ended('interrupted', error.message)` instead of `failed`.
     - `pi` (`packages/agent-runtime/pi/src/rpc.ts`, `failTransport`): emits
       `turn.ended('interrupted', error.message)` instead of `failed`.
     - `codex` (`packages/agent-runtime/codex/src/runtime.ts`,
       `handleTransportLoss` -> `turnManager.stop()`): emits
       `turn.ended('interrupted', null)`, losing both the `failed` status and
       the error reason.
     - `antigravity` (ACP `runtime.ts` `transportLost`, Stream-JSON `runtime.ts`
       `transportLost`, Tmux `terminal.ts` `teardown(error)`): emit
       `turn.ended('interrupted', ...)` instead of `failed`.
     - Contrast: `claude-code` (`onSessionExit`) and `codex` (`failProtocol`)
       already emit `turn.ended('failed', error.message)`.
   - **Failed `start()` rollback prematurely closes the COT card as `interrupted`:**
     - `unagent` (`runtime.ts` `rollbackPartialStart` -> `rpc.closeForStop()`),
       `pi` (`runtime.ts` `rollbackPartialStart` -> `rpc.closeForStop()`), and
       `codex` (`runtime.ts` `cleanupOnFailure` -> `turnManager.stop()`) emit
       `turn.ended('interrupted', ...)` while rolling back a failed startup,
       closing the card before Core's `AgentService.submitAdmitted` `catch`
       block publishes `projectFailedEnd(realStartError)`.
     - Contrast: `claude-code` (`runtime.ts`) explicitly guards teardown end
       emission so failed startup leaves the card open for Core's real start
       error.
   - **Provider-specific protocol gaps:**
     - `claude-code` (`packages/agent-runtime/claude-code/src/rpc.ts`):
       `command_lifecycle` states `discarded`, `refused`, and unconsumed
       `cancelled` settle an already-`submitted` request as `failed` without
       emitting `turn.ended`, leaving the COT card open indefinitely. Also,
       `turnFailureMessage` drops `outcome.text` when `subtype !== 'success'`
       and `errors` is empty.
     - `codex` (`packages/agent-runtime/codex/src/events.ts` and
       `turn-manager.ts`): a `turn/completed` with `turn.status === 'failed'`
       and `turn.error == null` falls through as a `CollectedTurn` and is
       emitted as `turn.ended('completed', null)`.

## Desired outcome and behavior

1. **Feishu COT wire ordering and failure termination:**
   - Every wire event emitted by `FeishuCotClient.appendCot` receives a strictly
     monotonically increasing millisecond `timestamp` so Feishu preserves event
     chronology within and across batches (e.g. `token.usage` always renders
     before `turn.ended`'s error reason).
   - Every `failed` COT presentation terminal calls
     `completeCot({ cotId, messageId, reason: 'error' })` after appending
     `RUN_ERROR`, so the Feishu client reliably transitions the card to
     `任务失败`.
2. **Uniform `turn.ended` error contract across all five runtime providers:**
   - Unexpected child exit, transport loss, and turn inactivity timeout emit
     `turn.ended('failed', error.message)` once (never `interrupted`, never
     dropping the reason).
   - Deliberate `stop()`, lease-fence teardown, and explicit `interrupt()`
     remain `turn.ended('interrupted', ...)`.
   - Failed `start()` rollback never emits `turn.ended`, leaving Core's
     `projectFailedEnd` to close the card with the real startup error.
   - `claude-code` emits `turn.ended('failed', reason)` when an admitted
     command is `discarded`, `refused`, or unconsumed-`cancelled` without a
     subsequent `result`, and preserves `outcome.text` in `turnFailureMessage`
     when `errors` is empty.
   - `codex` treats `turn/completed` with `turn.status === 'failed'` as a
     failed turn even when `turn.error` is absent.

## Scope and non-goals

### In scope

- `packages/dreamux-types` (`activity.ts` contract doc comment update for
  `turn.ended` status semantics)
- `packages/channel/feishu-transport` (monotonic per-client wire event
  timestamps)
- `packages/channel/feishu-channel` (`CotCardWriter` calling
  `completeWithError` on `failed` terminals, plus tests)
- `packages/agent-runtime/unagent`
- `packages/agent-runtime/pi`
- `packages/agent-runtime/codex`
- `packages/agent-runtime/antigravity`
- `packages/agent-runtime/claude-code`
- Knowledge updates (`.agents/domains/channel.md`,
  `.agents/domains/provider-runtime.md`) and Rush change files.

### Non-goals

- No changes to the upstream `unagent` repository (such as adding HTTP 429
  backoff/retry inside `unagent-daemon`).
- No new Core event kinds, config fields, or persisted state schemas.
- No speculative card closing in `FeishuTeamSubmitter` for ambiguous/error
  command outcomes where admission is unproven (Core already emits
  `projectFailedEnd` on `AgentService` errors, and closing on an ambiguous
  transport error would falsely kill a live turn's card).
- No change to `RUN_FINISHED` (`done` / `interrupted`) cards, which already
  render `任务已完成` / `任务中断` as verified in the same live session.

## Constraints and invariants

- Neutral seams remain untouched: Core stays behind `AgentRuntimeProvider` and
  `ChannelProvider`; no Feishu specifics leak into Core or runtimes.
- `CotCardWriter` stays fail-open: a `completeWithError` failure is logged and
  swallowed, never throwing into Reply or session close.
- No synchronous blocking IO in package source.
- Public repository red line: no internal identifiers, tokens, or real Feishu
  IDs in code, tests, or `.agents/` records.

## Acceptance criteria

1. `FeishuCotClient.appendCot` produces strictly increasing `timestamp` values
   across events in a single batch and across consecutive batches even when the
   injected clock returns a constant value.
2. `CotCardWriter` calls `completeCot({ cotId, messageId, reason: 'error' })`
   after appending the `RUN_ERROR` batch for `failed` terminals (both normal
   and quarantined paths), and does not call `completeCot` for `completed` or
   `interrupted` terminals.
3. All five runtime providers (`unagent`, `pi`, `codex`, `antigravity`,
   `claude-code`) emit `turn.ended` with `status: 'failed'` and a non-empty
   `reason` on unexpected transport loss / process exit / idle timeout, emit
   `interrupted` on explicit `stop()` / `interrupt()`, and emit no `turn.ended`
   during a failed `start()` rollback.
4. `claude-code` emits `turn.ended('failed', reason)` on `command_lifecycle`
   `discarded` / `refused` / unconsumed `cancelled`, and retains `outcome.text`
   in `turnFailureMessage` when `errors` is empty.
5. `codex` emits `turn.ended('failed', ...)` when `turn/completed` has
   `turn.status === 'failed'` and `turn.error == null`.
6. Full Rush green line (`build`, `lint`, `test`, `typecheck:tests`) and
   `node .agents/scripts/check.mjs` pass.
