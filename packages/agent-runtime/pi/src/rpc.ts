import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

import type {
  AgentRuntimeEventSink,
  AgentRuntimeSubmissionInput,
  DreamuxLogger,
  RuntimeAdmission,
  RuntimeCompletion,
  RuntimeSubmissionSettlement,
} from '@excitedjs/dreamux-types';

import {
  extractAssistantText,
  PiLiveActivity,
  type PiUsageSeed,
} from './activity-live.js';
import { PI_STRUCTURED_OUTPUT_TOOL_NAME } from './mcp-extension.js';

export interface PiRpcStateData {
  readonly sessionId: string;
  readonly sessionFile: string | null;
  readonly isStreaming: boolean;
  readonly contextWindow: number | null;
}

interface PendingCommand {
  readonly command: string;
  readonly resolve: (data: unknown) => void;
  readonly reject: (error: Error) => void;
}

interface ActiveSubmission {
  queuedBehavior: 'steer' | 'followUp' | null;
  queuedText: string | null;
  readonly settle: (settlement: RuntimeSubmissionSettlement) => void;
}

interface ActiveRun {
  readonly submissions: ActiveSubmission[];
  userMessagesSeen: number;
  lastAssistantText: string | null;
  lastAssistantError: string | null;
  retryFailure: string | null;
  structuredOutputJson: string | null;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class PreWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PreWriteError';
  }
}

class RpcCommandFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RpcCommandFailure';
  }
}

const DIALOG_UI_METHODS = new Set(['select', 'confirm', 'input', 'editor']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

/**
 * Bidirectional JSONL RPC client for one live `pi --mode rpc` subprocess.
 *
 * Uses strict LF-only UTF-8 framing (never Node `readline`), serializes prompt
 * admission writes through their admission ACK (preventing Pi's async idle
 * `_preparePrompt` double-start race while still allowing active-run
 * steering/follow-up), decouples `abort()` from prompt admission while gating
 * new submissions until `abort` + `clear_queue` finish, marks handshake ready
 * synchronously on `get_state` ACK, cancels unattended runtime dialogs, fails
 * startup fast on pre-handshake blocking UI dialogs (Pi 1.7.0 attaches stdin
 * after `rebindSession()`), and forwards fatal stream errors to `PiRuntime`.
 */
export class PiRpcClient {
  private readonly decoder = new StringDecoder('utf8');
  private readonly activity: PiLiveActivity;
  private readonly pendingCommands = new Map<string, PendingCommand>();
  private buffer = '';
  private requestSeq = 0;
  private activeRun: ActiveRun | null = null;
  private handshakeDone = false;
  private closed = false;
  private admissionChain: Promise<void> = Promise.resolve();
  private activeAbort: Promise<void> | null = null;
  private queuedSinceClear = false;

  constructor(
    private readonly stdin: Writable,
    private readonly stdout: Readable,
    private readonly events: AgentRuntimeEventSink,
    private readonly logger: DreamuxLogger,
    private readonly onFatalTransportError: (error: Error) => void = () =>
      undefined,
    private readonly outputSchemaEnabled = false,
  ) {
    this.activity = new PiLiveActivity(events);
    // Keep error listeners attached for the stream's lifetime so late async
    // EPIPE errors after close cannot become unhandled process exceptions.
    this.stdin.on('error', this.onStreamError);
    this.stdout.on('error', this.onStreamError);
    this.stdout.on('data', this.onData);
  }

  get isBusy(): boolean {
    return this.activeRun !== null;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  getState(): Promise<PiRpcStateData> {
    return new Promise<PiRpcStateData>((resolve, reject) => {
      this.enqueueCommand(
        { type: 'get_state' },
        (raw) => {
          if (
            !isRecord(raw) ||
            typeof raw['sessionId'] !== 'string' ||
            raw['sessionId'] === ''
          ) {
            reject(new Error('Pi RPC get_state returned no sessionId'));
            return;
          }
          // Mark handshake complete synchronously inside handleResponse before
          // onData parses any subsequent line in the same stdout chunk.
          this.handshakeDone = true;
          const model = isRecord(raw['model']) ? raw['model'] : null;
          const contextWindow =
            model !== null &&
            typeof model['contextWindow'] === 'number' &&
            Number.isFinite(model['contextWindow']) &&
            model['contextWindow'] > 0
              ? model['contextWindow']
              : null;
          this.activity.setContextWindow(contextWindow);
          resolve({
            sessionId: raw['sessionId'],
            sessionFile:
              typeof raw['sessionFile'] === 'string' &&
              raw['sessionFile'] !== ''
                ? raw['sessionFile']
                : null,
            isStreaming: raw['isStreaming'] === true,
            contextWindow,
          });
        },
        reject,
      );
    });
  }

  async seedUsageFromStats(contextWindow: number | null): Promise<void> {
    const raw = await this.sendCommand({ type: 'get_session_stats' });
    if (!isRecord(raw)) return;
    const tokens = isRecord(raw['tokens']) ? raw['tokens'] : null;
    const contextUsage = isRecord(raw['contextUsage'])
      ? raw['contextUsage']
      : null;
    const seed: PiUsageSeed = {
      inputTokens:
        tokens === null
          ? 0
          : nonNegativeNumber(tokens['input']) +
            nonNegativeNumber(tokens['cacheRead']) +
            nonNegativeNumber(tokens['cacheWrite']),
      outputTokens: tokens === null ? 0 : nonNegativeNumber(tokens['output']),
      contextWindow:
        contextUsage !== null &&
        typeof contextUsage['contextWindow'] === 'number' &&
        Number.isFinite(contextUsage['contextWindow']) &&
        contextUsage['contextWindow'] > 0
          ? contextUsage['contextWindow']
          : contextWindow,
      contextUsedTokens:
        contextUsage !== null &&
        typeof contextUsage['tokens'] === 'number' &&
        Number.isFinite(contextUsage['tokens']) &&
        contextUsage['tokens'] >= 0
          ? contextUsage['tokens']
          : null,
    };
    this.activity.seedUsage(seed);
  }

  submit(input: AgentRuntimeSubmissionInput): Promise<RuntimeAdmission> {
    return this.serializeAdmission(async () => {
      while (this.activeAbort !== null) {
        await this.activeAbort.catch(() => undefined);
      }
      if (this.closed) return { status: 'stopped' };
      const streamingBehavior =
        input.trigger === undefined || input.trigger === 'user'
          ? 'steer'
          : 'followUp';
      try {
        return await this.sendPromptCommand({
          type: 'prompt',
          message: input.text,
          streamingBehavior,
        });
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        if (err instanceof PreWriteError || err instanceof RpcCommandFailure) {
          return { status: 'failed', error: err };
        }
        return { status: 'ambiguous', error: err };
      }
    });
  }

  abort(): Promise<void> {
    if (this.activeAbort !== null) {
      return this.activeAbort;
    }
    const task = (async () => {
      // Clear pending Pi queues first and synchronously settle only the exact
      // queued submissions Pi confirms it removed (`clear_queue` response).
      // Loop if an already-written prompt finishes an async `input` hook and
      // becomes `queued` while clearing, then send `abort` (and clear once
      // more if another late `queued` ACK landed during `abort`). Preserve the
      // earliest error if both commands fail.
      let firstError: unknown = null;
      do {
        this.queuedSinceClear = false;
        try {
          await this.clearQueue();
        } catch (error) {
          firstError ??= error;
          break;
        }
      } while (this.queuedSinceClear);
      try {
        await this.sendCommand({ type: 'abort' });
      } catch (error) {
        firstError ??= error;
      }
      if (this.queuedSinceClear) {
        this.queuedSinceClear = false;
        try {
          await this.clearQueue();
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError !== null) {
        throw firstError;
      }
    })();
    this.activeAbort = task;
    void task
      .finally(() => {
        if (this.activeAbort === task) {
          this.activeAbort = null;
        }
      })
      .catch(() => undefined);
    return task;
  }

  closeForStop(): void {
    if (this.closed) return;
    this.closed = true;
    this.stdout.off('data', this.onData);
    const stopError = new Error('Pi RPC runtime stopped before response');
    this.rejectPendingCommands(stopError);
    const run = this.activeRun;
    this.activeRun = null;
    if (run !== null) {
      for (const submission of run.submissions) {
        submission.settle({ kind: 'stopped' });
      }
    }
    this.activity.emitTeardownEnd('runtime stopped');
  }

  failTransport(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.stdout.off('data', this.onData);
    this.rejectPendingCommands(error);
    const run = this.activeRun;
    this.activeRun = null;
    if (run !== null) {
      for (const submission of run.submissions) {
        submission.settle({ kind: 'failed', error });
      }
    }
    this.activity.emitTeardownEnd(error.message);
  }

  private readonly onStreamError = (error: Error): void => {
    if (this.closed) {
      this.logger.debug(
        { error },
        'ignoring late Pi RPC stream error after close',
      );
      return;
    }
    this.logger.warn({ error }, 'Pi RPC stdio stream error');
    this.failTransport(error);
    this.onFatalTransportError(error);
  };

  private serializeAdmission<T>(action: () => Promise<T>): Promise<T> {
    const run = this.admissionChain.then(action, action);
    this.admissionChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private rejectPendingCommands(error: Error): void {
    const pending = [...this.pendingCommands.values()];
    this.pendingCommands.clear();
    for (const entry of pending) {
      entry.reject(error);
    }
  }

  private sendPromptCommand(
    command: Record<string, unknown>,
  ): Promise<RuntimeAdmission> {
    const behavior =
      command['streamingBehavior'] === 'followUp' ? 'followUp' : 'steer';
    const messageText =
      typeof command['message'] === 'string' ? command['message'] : '';
    return new Promise<RuntimeAdmission>((resolve, reject) => {
      this.enqueueCommand(
        command,
        (data) => {
          // Bind synchronously inside handleResponse so a fast `agent_settled`
          // arriving in the same stdout chunk never outruns submission binding.
          const disposition =
            isRecord(data) && typeof data['disposition'] === 'string'
              ? data['disposition']
              : 'started';
          if (disposition === 'handled') {
            resolve({ status: 'appended' });
            return;
          }
          const run = this.ensureActiveRun();
          const settled = deferred<RuntimeSubmissionSettlement>();
          const isQueued = disposition === 'queued';
          if (isQueued && this.activeAbort !== null) {
            this.queuedSinceClear = true;
          }
          run.submissions.push({
            queuedBehavior: isQueued ? behavior : null,
            queuedText: isQueued ? messageText : null,
            settle: settled.resolve,
          });
          resolve({
            status: 'submitted',
            submission: { settled: settled.promise },
          });
        },
        reject,
      );
    });
  }

  private clearQueue(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.enqueueCommand(
        { type: 'clear_queue' },
        (raw) => {
          this.settleClearedQueuedSubmissions(raw);
          resolve();
        },
        reject,
      );
    });
  }

  private settleClearedQueuedSubmissions(raw: unknown): void {
    if (this.activeRun === null || !isRecord(raw)) return;
    const steering = Array.isArray(raw['steering'])
      ? raw['steering'].filter(
          (item): item is string => typeof item === 'string',
        )
      : [];
    const followUp = Array.isArray(raw['followUp'])
      ? raw['followUp'].filter(
          (item): item is string => typeof item === 'string',
        )
      : [];
    this.settleMatchingQueued('steer', steering);
    this.settleMatchingQueued('followUp', followUp);
  }

  private settleMatchingQueued(
    behavior: 'steer' | 'followUp',
    clearedTexts: readonly string[],
  ): void {
    if (this.activeRun === null || clearedTexts.length === 0) return;
    const submissions = this.activeRun.submissions;
    // Pass 1: exact text match (newest to oldest) for unexpanded inputs.
    let unmatchedCleared = 0;
    let searchFrom = submissions.length - 1;
    for (let k = clearedTexts.length - 1; k >= 0; k -= 1) {
      const targetText = clearedTexts[k]!;
      let matchedIndex = -1;
      for (let i = searchFrom; i >= 0; i -= 1) {
        const sub = submissions[i]!;
        if (sub.queuedBehavior === behavior && sub.queuedText === targetText) {
          matchedIndex = i;
          break;
        }
      }
      if (matchedIndex !== -1) {
        const [removed] = submissions.splice(matchedIndex, 1);
        removed!.settle({ kind: 'stopped' });
        searchFrom = matchedIndex - 1;
      } else {
        unmatchedCleared += 1;
      }
    }
    // Pass 2: Pi expands built-in `/skill:` commands and prompt templates
    // before queueing, so `clear_queue` returns the expanded text rather than
    // the raw submission text. Settle remaining undelivered queued submissions
    // of this behavior from newest to oldest up to the unmatched cleared count
    // (already-delivered submissions cleared `queuedBehavior` on
    // `message_start` for `role: "user"`).
    for (
      let i = submissions.length - 1;
      i >= 0 && unmatchedCleared > 0;
      i -= 1
    ) {
      if (submissions[i]!.queuedBehavior !== behavior) continue;
      const [removed] = submissions.splice(i, 1);
      removed!.settle({ kind: 'stopped' });
      unmatchedCleared -= 1;
    }
  }

  private sendCommand(command: Record<string, unknown>): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      this.enqueueCommand(command, resolve, reject);
    });
  }

  private enqueueCommand(
    command: Record<string, unknown>,
    resolve: (data: unknown) => void,
    reject: (error: Error) => void,
  ): void {
    if (this.closed || this.stdin.destroyed || this.stdin.writableEnded) {
      reject(new PreWriteError('Pi RPC stdin is closed'));
      return;
    }
    this.requestSeq += 1;
    const id = `dreamux-pi-${this.requestSeq}`;
    const line = `${JSON.stringify({ ...command, id })}\n`;
    this.pendingCommands.set(id, {
      command: String(command['type'] ?? 'unknown'),
      resolve,
      reject,
    });
    try {
      this.stdin.write(line, 'utf8', (writeErr) => {
        if (writeErr === null || writeErr === undefined) return;
        const pending = this.pendingCommands.get(id);
        if (pending === undefined) return;
        this.pendingCommands.delete(id);
        pending.reject(writeErr);
      });
    } catch (syncError) {
      this.pendingCommands.delete(id);
      reject(
        new PreWriteError(
          syncError instanceof Error ? syncError.message : String(syncError),
        ),
      );
    }
  }

  private writeFireAndForget(payload: Record<string, unknown>): void {
    if (this.closed || this.stdin.destroyed || this.stdin.writableEnded) return;
    try {
      this.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8', (error) => {
        if (error !== null && error !== undefined) {
          this.logger.warn(
            { error },
            'failed writing Pi extension_ui_response cancellation',
          );
        }
      });
    } catch (error) {
      this.logger.warn(
        { error },
        'failed writing Pi extension_ui_response cancellation',
      );
    }
  }

  private readonly onData = (chunk: Buffer | string): void => {
    if (this.closed) return;
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    this.buffer += text;
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      let line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      if (line.length > 0) {
        this.handleLine(line);
      }
      newlineIndex = this.buffer.indexOf('\n');
    }
  };

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      this.logger.warn(
        { error, line: line.slice(0, 200) },
        'ignoring malformed Pi RPC stdout line',
      );
      return;
    }
    if (!isRecord(parsed)) return;
    const type = parsed['type'];
    if (type === 'response') {
      this.handleResponse(parsed);
      return;
    }
    if (type === 'extension_ui_request') {
      this.handleExtensionUiRequest(parsed);
      return;
    }
    this.handleSessionEvent(parsed);
  }

  private handleResponse(response: Record<string, unknown>): void {
    const id = response['id'];
    if (typeof id !== 'string') return;
    const pending = this.pendingCommands.get(id);
    if (pending === undefined) return;
    this.pendingCommands.delete(id);
    if (response['success'] === true) {
      pending.resolve(response['data']);
      return;
    }
    const message =
      typeof response['error'] === 'string' && response['error'].trim() !== ''
        ? response['error']
        : `Pi RPC ${pending.command} failed`;
    pending.reject(new RpcCommandFailure(message));
  }

  private handleExtensionUiRequest(request: Record<string, unknown>): void {
    const method = request['method'];
    const id = request['id'];
    if (
      typeof method !== 'string' ||
      typeof id !== 'string' ||
      !DIALOG_UI_METHODS.has(method)
    ) {
      return;
    }
    if (!this.handshakeDone) {
      // Pi 1.7.0 binds extensions (and awaits `session_start` handlers) before
      // attaching its stdin reader (`rpc-mode.js:306,663`). A blocking dialog
      // before `get_state` completes can never receive a stdin cancellation.
      const error = new Error(
        `Pi startup blocked on interactive extension dialog (${method}) before RPC stdin became ready`,
      );
      this.failTransport(error);
      this.onFatalTransportError(error);
      return;
    }
    this.writeFireAndForget({
      type: 'extension_ui_response',
      id,
      cancelled: true,
    });
  }

  private handleSessionEvent(event: Record<string, unknown>): void {
    const type = event['type'];
    if (type === 'agent_start') {
      this.ensureActiveRun();
      return;
    }
    if (type === 'message_start') {
      const message = event['message'];
      if (isRecord(message) && message['role'] === 'user') {
        const run = this.ensureActiveRun();
        run.userMessagesSeen += 1;
        // First user message belongs to the initial started turn; each later
        // user message means Pi dequeued and delivered the oldest queued
        // submission into the active run.
        if (run.userMessagesSeen > 1) {
          const delivered = run.submissions.find(
            (sub) => sub.queuedBehavior !== null,
          );
          if (delivered !== undefined) {
            delivered.queuedBehavior = null;
            delivered.queuedText = null;
          }
        }
      }
      this.activity.onEvent(event);
      return;
    }
    if (type === 'tool_execution_end') {
      if (
        this.outputSchemaEnabled &&
        event['toolName'] === PI_STRUCTURED_OUTPUT_TOOL_NAME &&
        event['isError'] !== true
      ) {
        const result = event['result'];
        const details = isRecord(result) ? result['details'] : null;
        if (
          isRecord(details) &&
          details['dreamuxStructuredOutput'] === true &&
          typeof details['json'] === 'string'
        ) {
          this.ensureActiveRun().structuredOutputJson = details['json'];
        }
      }
      this.activity.onEvent(event);
      return;
    }
    if (type === 'message_end') {
      const message = event['message'];
      if (isRecord(message) && message['role'] === 'assistant') {
        const run = this.ensureActiveRun();
        const stopReason = message['stopReason'];
        if (stopReason === 'error') {
          run.lastAssistantError =
            typeof message['errorMessage'] === 'string' &&
            message['errorMessage'].trim() !== ''
              ? message['errorMessage']
              : 'Pi assistant turn failed';
        } else if (stopReason === 'toolUse') {
          run.lastAssistantError = null;
        } else if (stopReason !== 'aborted') {
          run.lastAssistantText = extractAssistantText(message);
          run.lastAssistantError = null;
        }
      } else if (
        this.outputSchemaEnabled &&
        isRecord(message) &&
        message['role'] === 'toolResult' &&
        message['toolName'] === PI_STRUCTURED_OUTPUT_TOOL_NAME &&
        message['isError'] !== true
      ) {
        const details = message['details'];
        if (
          isRecord(details) &&
          details['dreamuxStructuredOutput'] === true &&
          typeof details['json'] === 'string'
        ) {
          this.ensureActiveRun().structuredOutputJson = details['json'];
        }
      }
      this.activity.onEvent(event);
      return;
    }
    if (type === 'auto_retry_end') {
      if (event['success'] === false) {
        const run = this.ensureActiveRun();
        run.retryFailure =
          typeof event['finalError'] === 'string' &&
          event['finalError'].trim() !== ''
            ? event['finalError']
            : 'Pi auto-retry failed';
      }
      return;
    }
    if (type === 'agent_settled') {
      this.settleActiveRun(event['aborted'] === true);
      return;
    }
    this.activity.onEvent(event);
  }

  private ensureActiveRun(): ActiveRun {
    if (this.activeRun === null) {
      this.activeRun = {
        submissions: [],
        userMessagesSeen: 0,
        lastAssistantText: null,
        lastAssistantError: null,
        retryFailure: null,
        structuredOutputJson: null,
      };
      this.activity.onRunStart();
    }
    return this.activeRun;
  }

  private settleActiveRun(aborted: boolean): void {
    const run = this.activeRun;
    this.activeRun = null;
    if (aborted) {
      this.activity.emitRunSettled('interrupted', 'aborted', true);
      if (run !== null) {
        for (const submission of run.submissions) {
          submission.settle({ kind: 'stopped' });
        }
      }
      return;
    }
    let failureReason = run?.lastAssistantError ?? run?.retryFailure ?? null;
    if (
      failureReason === null &&
      this.outputSchemaEnabled &&
      (run === null || run.structuredOutputJson === null)
    ) {
      failureReason = `Pi turn did not return structured output via ${PI_STRUCTURED_OUTPUT_TOOL_NAME} for an outputSchema session`;
    }
    const completion: RuntimeCompletion =
      failureReason !== null
        ? Object.freeze({ status: 'failed', error: new Error(failureReason) })
        : Object.freeze({
            status: 'completed',
            resultText: this.outputSchemaEnabled
              ? (run?.structuredOutputJson ?? null)
              : (run?.lastAssistantText ?? null),
          });
    // Contract: publish `turn.result` once BEFORE settling submissions, using
    // the exact same immutable completion object reference.
    this.events(Object.freeze({ kind: 'turn.result', completion }));
    this.activity.emitRunSettled(
      completion.status === 'failed' ? 'failed' : 'completed',
      completion.status === 'failed' ? completion.error.message : null,
      false,
    );
    if (run !== null) {
      for (const submission of run.submissions) {
        submission.settle({ kind: 'completion', completion });
      }
    }
  }
}
