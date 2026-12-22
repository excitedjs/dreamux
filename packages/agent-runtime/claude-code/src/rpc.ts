/** Resident Claude input admission, request settlement and native stream handling. */
import type { Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';

import {
  buildUserMessage,
  LineBuffer,
  parseLine,
  TurnAggregator,
  type SubmissionEnvelope,
} from './stream.js';
import { ClaudeCodeControlRpc } from './control-rpc.js';
import type { ParsedLine, TurnOutcome } from './types.js';
import type {
  AgentRuntimeEventSink,
  DreamuxLogger,
  RuntimeAdmission,
  RuntimeCompletion,
  RuntimeSubmission,
  RuntimeSubmissionSettlement,
} from '@excitedjs/dreamux-types';

interface PendingRequest {
  submission: RuntimeSubmission;
  settle: (settlement: RuntimeSubmissionSettlement) => void;
  /** Null after native write acknowledgement or positive protocol evidence. */
  admit: ((admission: RuntimeAdmission) => void) | null;
}

export interface ClaudeCodeStreamRpcOptions {
  sessionId: string | null;
  events: AgentRuntimeEventSink;
  outputSchemaEnabled?: boolean | undefined;
  turnTimeoutMs: number;
  logger?: DreamuxLogger | undefined;
  reapOnTimeout: (error: Error) => void;
  onRemoteControlUrl?: ((url: string) => void) | undefined;
  onProtocolEvent?:
    import('./types.js').ClaudeCodeSessionSpec['onProtocolEvent'] | undefined;
}

/**
 * The two `terminal_reason` values that mean the turn was aborted rather than
 * answered, from the Agent SDK's documented set. The other reasons all name a
 * failure or a limit, so this is the whole of what an interrupt looks like on
 * the wire. Under this dispatcher's unattended posture the only cause is our
 * own `interrupt` control request: the other documented cause, a permission
 * callback denying with `interrupt`, cannot happen where every callback allows.
 */
const INTERRUPT_TERMINAL_REASONS = new Set([
  'aborted_streaming',
  'aborted_tools',
]);

/**
 * One resident transport, one association from UUID to unanswered request.
 * Native results consume requests directly; no aggregate execution window waits
 * for terminal lifecycle frames. The consumed set also includes native internal
 * commands so cancellation is scoped to work that actually entered a turn.
 */
export class ClaudeCodeStreamRpc {
  private readonly lineBuf = new LineBuffer();
  private readonly aggregator = new TurnAggregator();
  private readonly requests = new Map<string, PendingRequest>();
  private readonly consumed = new Set<string>();
  /** True once native turn envelopes arrived for a turn that has not yet emitted `result`. */
  private nativeTurnActive = false;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  private readonly control: ClaudeCodeControlRpc;
  /**
   * An interrupt this session asked for has not been answered yet.
   *
   * It is the session's fact, not a request's: claude interrupts whatever it is
   * doing, and the artifact it leaves behind names the command it was in the
   * middle of. This only decides who is still waiting for an answer — what
   * ended the work is read from the result itself.
   */
  private interruptRequested = false;

  constructor(
    private readonly stdin: Writable,
    private readonly options: ClaudeCodeStreamRpcOptions,
  ) {
    this.control = new ClaudeCodeControlRpc(stdin, options);
  }

  submit(
    prompt: string,
    commandUuid: string = randomUUID(),
    envelope?: SubmissionEnvelope,
  ): Promise<RuntimeAdmission> {
    if (this.closed || !this.stdin.writable) {
      return Promise.resolve({
        status: 'failed',
        error: new Error('claude resident child is not running'),
      });
    }
    let settle!: PendingRequest['settle'];
    const submission = Object.freeze({
      settled: new Promise<RuntimeSubmissionSettlement>((resolve) => {
        settle = resolve;
      }),
    });
    return new Promise<RuntimeAdmission>((admit) => {
      const request: PendingRequest = { submission, settle, admit };
      // Registration precedes writing: a transport may synchronously acknowledge
      // or answer this message before the stdin write returns or invokes its
      // callback.
      this.requests.set(commandUuid, request);
      this.armIdleTimer();
      try {
        this.stdin.write(
          `${buildUserMessage(prompt, commandUuid, envelope)}\n`,
          (error) => {
            if (error != null) this.failWrite(commandUuid, request, error);
            else this.acceptRequest(request);
          },
        );
      } catch (error) {
        this.failWrite(commandUuid, request, asError(error));
      }
    });
  }

  private acceptRequest(request: PendingRequest): void {
    request.admit?.({ status: 'submitted', submission: request.submission });
    request.admit = null;
  }

  private failWrite(uuid: string, request: PendingRequest, error: Error): void {
    if (this.requests.get(uuid) !== request || request.admit === null) return;
    this.requests.delete(uuid);
    this.consumed.delete(uuid);
    request.admit({ status: 'ambiguous', error });
    request.admit = null;
    request.settle({ kind: 'failed', error });
    this.clearIdleIfEmpty();
  }

  onStdoutChunk(chunk: string): void {
    if (this.closed) return;
    for (const line of this.lineBuf.push(chunk)) {
      if (this.closed) break;
      this.onLine(parseLine(line));
    }
  }

  /** Actual transport loss fails each outstanding request, without a completion. */
  fail(error: Error): void {
    this.close({ kind: 'failed', error });
  }

  /** Explicit teardown stops requests and converges unconfirmed admissions. */
  stop(): void {
    this.close({ kind: 'stopped' });
  }

  private close(
    settlement: Exclude<RuntimeSubmissionSettlement, { kind: 'completion' }>,
  ): void {
    this.closed = true;
    const error =
      settlement.kind === 'failed'
        ? settlement.error
        : new Error(
            'claude resident session stopped before write acknowledgement',
          );
    // Every request here has already been written: submit() writes to stdin
    // synchronously, in the same tick as registration, so nothing in this map
    // is ever unwritten. What is unknown is only whether claude received or
    // acted on it before the session ended.
    for (const request of this.requests.values()) {
      request.admit?.({ status: 'ambiguous', error });
      request.admit = null;
      request.settle(settlement);
    }
    this.requests.clear();
    this.consumed.clear();
    this.nativeTurnActive = false;
    this.aggregator.discard();
    this.clearIdleIfEmpty();
    // The session ended before claude answered the ask, so the ask is answered
    // here instead: teardown interrupted the work, a transport loss did not.
    if (this.interruptRequested) {
      this.interruptRequested = false;
      this.control.settleInterrupt(
        settlement.kind === 'failed' ? settlement.error : undefined,
        settlement.kind === 'stopped',
      );
    }
  }

  /**
   * Ask claude to interrupt whatever it is doing.
   *
   * Whatever it is doing, not only what this host asked for: a resident session
   * runs turns of its own, and a `/stop` that skipped those would leave the
   * conversation watching work it cannot stop. Answers false only when there is
   * no session left to ask.
   */
  async interrupt(reason: string): Promise<boolean> {
    if (this.closed) return false;
    this.interruptRequested = true;
    try {
      return await this.control.requestInterrupt(reason);
    } catch (error) {
      this.interruptRequested = false;
      throw error;
    }
  }

  enableRemoteControl(): void {
    if (this.closed || !this.stdin.writable) return;
    this.control.enableRemoteControl();
  }

  private clearIdleIfEmpty(): void {
    if (this.requests.size === 0 && this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Outstanding work has a max-idle deadline; pure background work has none. */
  private armIdleTimer(): void {
    if (this.requests.size === 0) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const error = new Error(
        `claude resident requests stalled: no stream activity for ${this.options.turnTimeoutMs}ms`,
      );
      this.options.logger?.error(
        { err: error, timeout_ms: this.options.turnTimeoutMs },
        'claude resident requests stalled; reaping resident child',
      );
      this.fail(error);
      this.options.reapOnTimeout(error);
    }, this.options.turnTimeoutMs);
  }

  private onLine(line: ParsedLine): void {
    this.armIdleTimer();
    switch (line.kind) {
      case 'init':
        this.aggregator.accept(line);
        break;
      case 'assistant':
        // Subagent stream lines carry `parent_tool_use_id` and can arrive
        // after the main turn's `result`; only main-session activity marks a
        // main native turn active.
        if (line.raw['parent_tool_use_id'] == null)
          this.nativeTurnActive = true;
        this.aggregator.accept(line);
        this.options.onProtocolEvent?.({ kind: 'stream', line });
        break;
      case 'user':
      case 'compact_boundary':
      case 'stream_event':
        if (line.raw['parent_tool_use_id'] == null)
          this.nativeTurnActive = true;
        this.options.onProtocolEvent?.({ kind: 'stream', line });
        break;
      case 'command_lifecycle': {
        const { commandUuid, state } = line;
        if (commandUuid === null || state === null) break;
        if (state === 'started') this.consumed.add(commandUuid);
        const request = this.requests.get(commandUuid);
        if (request !== undefined) {
          this.acceptRequest(request);
          // Consumed commands can report cancelled before their failure result.
          // Keep the result's members; lifecycle alone cannot supply its outcome.
          if (
            state === 'discarded' ||
            state === 'refused' ||
            (state === 'cancelled' && !this.consumed.has(commandUuid))
          ) {
            this.requests.delete(commandUuid);
            const error = new Error(`claude command was ${state}`);
            request.settle({
              kind: 'failed',
              error,
            });
            this.clearIdleIfEmpty();
            // Core only synthesizes `turn.ended` for non-`submitted`
            // admissions; when an admitted command is rejected before entering
            // any native turn and no other request, consumed turn, or active
            // native background turn remains to produce a `result`, end the
            // open display card as failed.
            if (
              this.requests.size === 0 &&
              this.consumed.size === 0 &&
              !this.nativeTurnActive
            ) {
              this.options.onProtocolEvent?.({
                kind: 'command_failed',
                reason: error.message,
              });
            }
          }
        }
        // An unconsumed command's cancellation cannot discard generating text.
        if (state === 'cancelled' && this.consumed.has(commandUuid))
          this.aggregator.discard();
        break;
      }
      case 'result': {
        this.nativeTurnActive = false;
        this.aggregator.accept(line);
        const outcome = this.aggregator.takeOutcome()!;
        const commandUuids = new Set(this.consumed);
        this.consumed.clear();
        const uuid = line.outcome.userMessageUuid;
        if (uuid !== null) commandUuids.add(uuid);
        const answered: PendingRequest[] = [];
        for (const id of commandUuids) {
          const request = this.requests.get(id);
          if (request === undefined) continue;
          this.requests.delete(id);
          answered.push(request);
        }
        this.clearIdleIfEmpty();
        // What ended this turn is the turn's own fact. An aborted turn reports
        // one of the two `terminal_reason` values the Agent SDK documents for
        // it, distinct from every failure reason, so an interrupt is read here
        // rather than inferred from whether we happened to ask for one. The
        // artifact answers the requests it names, but with nothing said rather
        // than a completion, so they settle `stopped`.
        const interrupted = INTERRUPT_TERMINAL_REASONS.has(
          line.outcome.terminalReason ?? '',
        );
        // Our own ask is answered by the first result after it, whatever that
        // result turned out to be. The receipt normally comes back on the
        // control channel first; this covers a session that never answers it.
        if (this.interruptRequested) {
          this.interruptRequested = false;
          this.control.settleInterrupt(undefined, interrupted);
        }
        const completion = interrupted
          ? null
          : completionFromTurnOutcome(
              outcome,
              this.options.sessionId,
              this.options.outputSchemaEnabled === true,
            );
        // Remove the answered requests before callbacks can admit or stop work.
        // Native end is still delivered before these submissions settle.
        this.options.onProtocolEvent?.(
          interrupted
            ? { kind: 'interrupted', uuid: line.uuid, outcome }
            : { kind: 'result', uuid: line.uuid, outcome },
        );
        if (completion !== null)
          this.options.events({ kind: 'turn.result', completion });
        for (const request of answered) {
          this.acceptRequest(request);
          request.settle(
            interrupted
              ? { kind: 'stopped' }
              : { kind: 'completion', completion: completion! },
          );
        }
        break;
      }
      case 'control_request':
        this.control.onControlRequest(line.requestId, line.subtype);
        break;
      case 'control_response':
        this.control.onControlResponse(
          line.requestId,
          line.ok,
          line.response,
          line.error,
        );
        break;
      case 'parse_error':
        this.options.logger?.warn(
          { raw: line.raw },
          'claude stream-json parse error',
        );
        break;
      default:
        break;
    }
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** One immutable completion per native result, shared by every answered request. */
export function completionFromTurnOutcome(
  outcome: TurnOutcome,
  expectedSessionId: string | null,
  requiresStructuredOutput: boolean,
): RuntimeCompletion {
  let error: Error | null = null;
  if (
    outcome.sessionId !== null &&
    outcome.sessionId !== '' &&
    outcome.sessionId !== expectedSessionId
  ) {
    error = new Error(
      'claude-code returned a session id that differs from the pinned native session',
    );
  } else if (outcome.isError) {
    error = new Error(turnFailureMessage(outcome));
  } else if (requiresStructuredOutput && !outcome.hasStructuredOutput) {
    error = new Error(
      'claude turn did not return structured_output for a ' +
        '--json-schema session',
    );
  }
  return error !== null
    ? Object.freeze({ status: 'failed', error })
    : Object.freeze({
        status: 'completed',
        resultText: outcome.text === '' ? null : outcome.text,
      });
}

/** Claude's own explanation for a failed native result. */
export function turnFailureMessage(outcome: TurnOutcome): string {
  return (
    outcome.errors.join('; ') ||
    outcome.text ||
    outcome.terminalReason ||
    outcome.subtype ||
    'claude turn failed'
  );
}
