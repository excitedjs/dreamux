import type { Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';

import type {
  AgentRuntimeEventSink,
  AgentRuntimeInterruptOutcome,
  AgentRuntimeSubmissionInput,
  DreamuxLogger,
  JsonSchema,
  RuntimeAdmission,
  RuntimeCompletion,
  RuntimeSubmissionSettlement,
} from '@excitedjs/dreamux-types';

import {
  extractUnagentAssistantText,
  UnagentLiveActivity,
} from './activity-live.js';
import {
  restoreActiveTurn,
  type ActiveTurn,
  type PendingSubmission,
} from './turn-state.js';
import { PromptResponder } from './prompt-responder.js';

export const UNAGENT_PROTOCOL_VERSION = 1;

/**
 * Exact tool names of unAgent's multi-agent and detached background-task
 * coordination family (shipped in unAgent 0.2.0). These are kernel-bounded
 * orchestration primitives (depth/concurrency caps) and never execute OS
 * commands themselves; the child agents they spawn still go through the
 * regular approval policy for shell/file/network tools.
 */
export const UNAGENT_AGENT_TOOL_NAMES: readonly string[] = [
  'subagent',
  'start_agent',
  'agent_send',
  'agent_close',
  'background_tasks',
  'background_task_output',
  'background_task_kill',
];

/**
 * Maps Dreamux's neutral submission trigger to unAgent's delivery mode
 * (mirrors the Pi provider): a human speaker (or an unlabeled submission)
 * outranks the running work and steers it; scheduled/completion/agent-task/
 * system news waits for the next turn (`followUp`).
 */
export const deliveryForTrigger = (
  trigger: AgentRuntimeSubmissionInput['trigger'],
): 'steer' | 'followUp' =>
  trigger === undefined || trigger === 'user' ? 'steer' : 'followUp';

export interface UnagentSystemPromptOption {
  readonly replace?: string;
  readonly append?: readonly string[];
}

export interface UnagentMcpServerOption {
  readonly name: string;
  readonly config: {
    readonly type: 'stdio';
    readonly command: string;
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
  };
}

export type UnagentHostModelOption =
  | string
  | {
      readonly provider: string;
      readonly model: string;
    };

export interface UnagentSessionHostOptions {
  readonly systemPrompt?: UnagentSystemPromptOption;
  readonly mcpServers?: readonly UnagentMcpServerOption[];
  readonly skillDirs?: readonly string[];
  /** Optional launch model override (`string` choice name or `{ provider, model }`). */
  readonly model?: UnagentHostModelOption;
  /** Optional launch reasoning effort override. */
  readonly reasoningEffort?: string;
  /** Session-bound JSON Schema for the final assistant output (issue #5). */
  readonly outputSchema?: JsonSchema;
  /** Extra read-only roots (e.g. downloaded attachment caches). */
  readonly allowedReadRoots?: readonly string[];
  /** Session approval posture; allow-all mirrors Claude skip-permissions. */
  readonly approval?: { readonly mode: 'ask' | 'read-only' | 'allow-all' };
}

export interface UnagentInitializeResult {
  readonly protocolVersion: number;
  readonly capabilities: readonly string[];
  readonly setupRequired: boolean;
  readonly serverVersion: string | null;
}

export interface UnagentAttachResult {
  readonly sessionId: string;
  readonly lastSeq: number;
  readonly state: 'idle' | 'running';
  readonly contextLimit: number | null;
  readonly events: readonly unknown[];
}

interface PendingRequest {
  readonly method: string;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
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

class RpcRemoteError extends Error {
  readonly code: number;
  readonly kind: string | null;

  constructor(message: string, code: number, kind: string | null) {
    super(message);
    this.name = 'RpcRemoteError';
    this.code = code;
    this.kind = kind;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function serializeHostOptions(
  host?: UnagentSessionHostOptions,
): Record<string, unknown> {
  if (host === undefined) return {};
  return {
    ...(host.systemPrompt !== undefined
      ? { systemPrompt: host.systemPrompt }
      : {}),
    ...(host.mcpServers !== undefined && host.mcpServers.length > 0
      ? { mcpServers: host.mcpServers }
      : {}),
    ...(host.skillDirs !== undefined && host.skillDirs.length > 0
      ? { skillDirs: host.skillDirs }
      : {}),
    ...(host.outputSchema !== undefined
      ? { outputSchema: host.outputSchema }
      : {}),
    ...(host.model !== undefined ? { model: host.model } : {}),
    ...(host.reasoningEffort !== undefined
      ? { reasoningEffort: host.reasoningEffort }
      : {}),
    ...(host.allowedReadRoots !== undefined && host.allowedReadRoots.length > 0
      ? { allowedReadRoots: host.allowedReadRoots }
      : {}),
    ...(host.approval !== undefined ? { approval: host.approval } : {}),
  };
}

const MAX_RECENT_SETTLED_INPUTS = 64;

/**
 * Typed JSON-RPC 2.0 client over one live `unagent-daemon` socket.
 *
 * Enforces strict LF framing, ignores private reasoning notifications and
 * reasoning fields (`session.reasoning`, `model/message.message.reasoning`),
 * settles turns strictly on `turn/completed` (never on `turn.submit` ACK or
 * tool calls), and answers unattended `approval/requested` and
 * `user-input/requested` prompts immediately under least-privilege policy.
 */
export class UnagentRpcClient {
  private readonly decoder = new StringDecoder('utf8');
  private readonly activity: UnagentLiveActivity;
  private readonly prompts: PromptResponder;
  private readonly pendingRequests = new Map<number, PendingRequest>();
  private readonly pendingByInputId = new Map<string, PendingSubmission>();
  private readonly recentSettled = new Map<
    string,
    RuntimeSubmissionSettlement
  >();
  private readonly pendingChunks: string[] = [];
  private nextRequestId = 0;
  private sessionId: string | null = null;
  private lastSeenSeq = 0;
  private activeTurn: ActiveTurn | null = null;
  private admissionChain: Promise<void> = Promise.resolve();
  private closed = false;
  /** Daemon advertised mid-turn steer (`turn.steer`, or the earlier `session.steer`). */
  private steerSupported = false;

  constructor(
    private readonly socket: Socket,
    private readonly events: AgentRuntimeEventSink,
    private readonly logger: DreamuxLogger,
    private readonly autoApproveToolPrefixes: readonly string[],
    private readonly onFatalTransportError: (error: Error) => void = () =>
      undefined,
    private readonly autoApproveToolNames: readonly string[] = [],
  ) {
    this.activity = new UnagentLiveActivity(events);
    this.prompts = new PromptResponder({
      request: (method, params) => this.request(method, params),
      autoApproveToolNames: this.autoApproveToolNames,
      autoApproveToolPrefixes: this.autoApproveToolPrefixes,
      logger,
    });
    this.socket.on('data', this.onData);
    this.socket.on('error', this.onSocketError);
    this.socket.on('close', this.onSocketClose);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async initialize(): Promise<UnagentInitializeResult> {
    const raw = await this.request('initialize', {
      protocolVersion: UNAGENT_PROTOCOL_VERSION,
      client: { name: 'dreamux' },
      capabilities: [],
    });
    if (!isRecord(raw) || typeof raw['protocolVersion'] !== 'number') {
      throw new Error('unAgent daemon initialize returned an invalid payload');
    }
    const capabilities = Array.isArray(raw['capabilities'])
      ? raw['capabilities'].filter(
          (item): item is string => typeof item === 'string',
        )
      : [];
    this.steerSupported =
      capabilities.includes('turn.steer') ||
      capabilities.includes('session.steer');
    const server = isRecord(raw['server']) ? raw['server'] : null;
    const serverVersion =
      server !== null && typeof server['version'] === 'string'
        ? server['version']
        : null;
    return {
      protocolVersion: raw['protocolVersion'],
      capabilities,
      setupRequired: raw['setupRequired'] === true,
      serverVersion,
    };
  }

  async createSession(
    cwd: string,
    host?: UnagentSessionHostOptions,
  ): Promise<UnagentAttachResult> {
    const raw = await this.request('session.create', {
      cwd,
      ...serializeHostOptions(host),
    });
    return this.parseAttach('session.create', raw);
  }

  async resumeSession(
    sessionId: string,
    host?: UnagentSessionHostOptions,
  ): Promise<UnagentAttachResult> {
    const raw = await this.request('session.resume', {
      sessionId,
      afterSeq: 0,
      ...serializeHostOptions(host),
    });
    return this.parseAttach('session.resume', raw);
  }

  submit(input: AgentRuntimeSubmissionInput): Promise<RuntimeAdmission> {
    return this.serializeAdmission(async () => {
      if (this.closed || this.sessionId === null) {
        return { status: 'stopped' };
      }
      try {
        const delivery = deliveryForTrigger(input.trigger);
        const raw = await this.request('turn.submit', {
          sessionId: this.sessionId,
          text: input.text,
          // Older daemons lack the capability: omit delivery so the daemon
          // keeps its default followUp queue-batching behavior.
          ...(this.steerSupported ? { delivery } : {}),
        });
        if (
          !isRecord(raw) ||
          typeof raw['inputId'] !== 'string' ||
          raw['inputId'] === ''
        ) {
          return {
            status: 'ambiguous',
            error: new Error('unAgent turn.submit returned no inputId'),
          };
        }
        const inputId = raw['inputId'];
        const alreadySettled = this.recentSettled.get(inputId);
        if (alreadySettled !== undefined) {
          this.recentSettled.delete(inputId);
          return {
            status: 'submitted',
            submission: { settled: Promise.resolve(alreadySettled) },
          };
        }
        const gate = deferred<RuntimeSubmissionSettlement>();
        const submission: PendingSubmission = { settle: gate.resolve };
        if (this.activeTurn !== null && this.activeTurn.inputIds.has(inputId)) {
          this.activeTurn.submissions.push(submission);
        } else {
          this.pendingByInputId.set(inputId, submission);
        }
        return {
          status: 'submitted',
          submission: { settled: gate.promise },
        };
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        if (err instanceof PreWriteError || err instanceof RpcRemoteError) {
          return { status: 'failed', error: err };
        }
        return { status: 'ambiguous', error: err };
      }
    });
  }

  async interrupt(): Promise<AgentRuntimeInterruptOutcome> {
    if (this.closed || this.sessionId === null) {
      return { status: 'idle' };
    }
    const raw = await this.request('turn.interrupt', {
      sessionId: this.sessionId,
    });
    const interrupted = isRecord(raw) && raw['interrupted'] === true;
    return { status: interrupted ? 'interrupted' : 'idle' };
  }

  async shutdownDaemon(reason: string): Promise<void> {
    if (this.closed || this.socket.destroyed || this.socket.writableEnded) {
      return;
    }
    try {
      await this.request('daemon.shutdown', { reason, force: true });
    } catch {
      // Best-effort graceful shutdown; SupervisedChild.stop() enforces exit.
    }
  }

  closeForStop(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.off('data', this.onData);
    this.socket.off('close', this.onSocketClose);
    const stopError = new Error('unAgent RPC client closed');
    this.rejectPendingRequests(stopError);
    this.settleAllSubmissions({ kind: 'stopped' });
    this.activity.emitTurnEnded('interrupted', 'runtime stopped');
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
  }

  failTransport(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.off('data', this.onData);
    this.socket.off('close', this.onSocketClose);
    this.rejectPendingRequests(error);
    this.settleAllSubmissions({ kind: 'failed', error });
    this.activity.emitTurnEnded('interrupted', error.message);
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
  }

  private parseAttach(method: string, raw: unknown): UnagentAttachResult {
    if (
      !isRecord(raw) ||
      typeof raw['sessionId'] !== 'string' ||
      raw['sessionId'] === ''
    ) {
      throw new Error(`unAgent ${method} returned no sessionId`);
    }
    const sessionId = raw['sessionId'];
    const lastSeq =
      typeof raw['lastSeq'] === 'number' && Number.isSafeInteger(raw['lastSeq'])
        ? raw['lastSeq']
        : 0;
    const state = raw['state'] === 'running' ? 'running' : 'idle';
    const info = isRecord(raw['info']) ? raw['info'] : null;
    const contextLimit =
      info !== null &&
      typeof info['contextLimit'] === 'number' &&
      Number.isFinite(info['contextLimit']) &&
      info['contextLimit'] > 0
        ? info['contextLimit']
        : null;
    const events = Array.isArray(raw['events']) ? raw['events'] : [];
    return { sessionId, lastSeq, state, contextLimit, events };
  }

  private applyAttach(attach: UnagentAttachResult): void {
    this.sessionId = attach.sessionId;
    this.lastSeenSeq = attach.lastSeq;
    this.activeTurn = restoreActiveTurn(attach.events, attach.state);
    this.activity.setContextWindow(attach.contextLimit);
    this.activity.seedUsageFromEvents(attach.events);
  }

  /** Parse and apply an attach result (also used by focused client tests). */
  acceptAttach(method: string, raw: unknown): UnagentAttachResult {
    const attach = this.parseAttach(method, raw);
    this.applyAttach(attach);
    return attach;
  }

  private serializeAdmission<T>(task: () => Promise<T>): Promise<T> {
    const run = this.admissionChain.then(task, task);
    this.admissionChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private request(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      if (this.closed || this.socket.destroyed || this.socket.writableEnded) {
        reject(new PreWriteError(`unAgent RPC socket is closed (${method})`));
        return;
      }
      this.nextRequestId += 1;
      const id = this.nextRequestId;
      const frame = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
      this.pendingRequests.set(id, { method, resolve, reject });
      try {
        this.socket.write(frame, 'utf8', (writeErr) => {
          if (writeErr === null || writeErr === undefined) return;
          const pending = this.pendingRequests.get(id);
          if (pending === undefined) return;
          this.pendingRequests.delete(id);
          pending.reject(writeErr);
        });
      } catch (syncError) {
        this.pendingRequests.delete(id);
        reject(
          new PreWriteError(
            syncError instanceof Error ? syncError.message : String(syncError),
          ),
        );
      }
    });
  }

  private readonly onData = (chunk: Buffer | string): void => {
    if (this.closed) return;
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    let start = 0;
    let newlineIndex = text.indexOf('\n', start);
    while (newlineIndex !== -1) {
      const part = text.slice(start, newlineIndex);
      let line =
        this.pendingChunks.length > 0
          ? `${this.pendingChunks.join('')}${part}`
          : part;
      this.pendingChunks.length = 0;
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      if (line.length > 0) {
        this.handleLine(line);
      }
      start = newlineIndex + 1;
      newlineIndex = text.indexOf('\n', start);
    }
    if (start < text.length) {
      this.pendingChunks.push(text.slice(start));
    }
  };

  private readonly onSocketError = (error: Error): void => {
    if (this.closed) return;
    this.failTransport(error);
    this.onFatalTransportError(error);
  };

  private readonly onSocketClose = (): void => {
    if (this.closed) return;
    const error = new Error('unAgent daemon socket closed unexpectedly');
    this.failTransport(error);
    this.onFatalTransportError(error);
  };

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      this.logger.warn(
        { error, line: line.slice(0, 200) },
        'ignoring malformed unAgent RPC frame',
      );
      return;
    }
    if (!isRecord(parsed)) return;

    if (
      'id' in parsed &&
      (typeof parsed['id'] === 'number' || typeof parsed['id'] === 'string')
    ) {
      this.handleResponse(parsed);
      return;
    }
    if (typeof parsed['method'] === 'string') {
      this.handleNotification(parsed['method'], parsed['params']);
    }
  }

  private handleResponse(frame: Record<string, unknown>): void {
    const id = Number(frame['id']);
    const pending = this.pendingRequests.get(id);
    if (pending === undefined) return;
    this.pendingRequests.delete(id);

    if ('error' in frame && isRecord(frame['error'])) {
      const errObj = frame['error'];
      const message =
        typeof errObj['message'] === 'string' && errObj['message'].trim() !== ''
          ? errObj['message']
          : `unAgent RPC ${pending.method} failed`;
      const code = typeof errObj['code'] === 'number' ? errObj['code'] : -32603;
      const data = isRecord(errObj['data']) ? errObj['data'] : null;
      const kind =
        data !== null && typeof data['kind'] === 'string' ? data['kind'] : null;
      pending.reject(new RpcRemoteError(message, code, kind));
      return;
    }
    if (
      pending.method === 'session.create' ||
      pending.method === 'session.resume'
    ) {
      try {
        this.applyAttach(this.parseAttach(pending.method, frame['result']));
      } catch (error) {
        pending.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
        return;
      }
    }
    pending.resolve(frame['result']);
  }

  private handleNotification(method: string, params: unknown): void {
    // Private reasoning streams are never forwarded.
    if (method === 'session.reasoning') return;
    if (method === 'session.compact') {
      if (!isRecord(params)) return;
      if (this.sessionId !== null && params['sessionId'] !== this.sessionId)
        return;
      this.activity.handleCompact(params);
      return;
    }
    // session.delta is intentionally ignored: assistant.message is a complete
    // activity block and emitting a snapshot per cumulative delta floods card
    // consumers until Dreamux defines a neutral streaming-text contract.
    if (method === 'agent.event') {
      this.prompts.handleAgentEvent(params, this.sessionId);
      return;
    }
    if (method !== 'session.event' || !isRecord(params)) return;
    const event = params['event'];
    if (!isRecord(event)) return;
    if (this.sessionId !== null && params['sessionId'] !== this.sessionId) {
      return;
    }

    const seq = event['seq'];
    if (typeof seq === 'number' && Number.isSafeInteger(seq)) {
      if (seq <= this.lastSeenSeq) return;
      this.lastSeenSeq = seq;
    }
    this.handleSessionEvent(event);
  }

  private handleSessionEvent(event: Record<string, unknown>): void {
    const type = event['type'];
    const occurredAt =
      typeof event['at'] === 'number' && Number.isFinite(event['at'])
        ? event['at']
        : Date.now();

    if (type === 'turn/started') {
      const turnId =
        typeof event['turnId'] === 'string' ? event['turnId'] : 'turn';
      const rawInputIds = Array.isArray(event['inputIds'])
        ? event['inputIds'].filter(
            (id): id is string => typeof id === 'string' && id !== '',
          )
        : [];
      const submissions: PendingSubmission[] = [];
      for (const inputId of rawInputIds) {
        const queued = this.pendingByInputId.get(inputId);
        if (queued !== undefined) {
          this.pendingByInputId.delete(inputId);
          submissions.push(queued);
        }
      }
      this.activeTurn = {
        turnId,
        inputIds: new Set(rawInputIds),
        submissions,
        lastAssistantText: null,
      };
      return;
    }

    if (type === 'turn/steered') {
      // A steer is injected into the already-active turn via its own event
      // (it is not part of turn/started.inputIds). Fold the ids into the active
      // turn so the shared turn/completed settles the steer submission too.
      // Adding to inputIds also covers the fast-event race where turn/steered
      // is processed before submit() binds its pending submission: the
      // post-ACK binding then attaches directly via activeTurn.inputIds.
      const steeredIds = Array.isArray(event['inputIds'])
        ? event['inputIds'].filter(
            (id): id is string => typeof id === 'string' && id !== '',
          )
        : [];
      // A resumed/snapshot turn can have state 'running' without a replayed
      // turn/started; lazily open the turn slot so the steer submission binds
      // and settles on turn/completed instead of hanging.
      if (this.activeTurn === null) {
        const turnId =
          typeof event['turnId'] === 'string' ? event['turnId'] : 'resumed';
        this.activeTurn = {
          turnId,
          inputIds: new Set<string>(),
          submissions: [],
          lastAssistantText: null,
        };
      }
      for (const inputId of steeredIds) {
        this.activeTurn.inputIds.add(inputId);
        const pending = this.pendingByInputId.get(inputId);
        if (pending !== undefined) {
          this.pendingByInputId.delete(inputId);
          this.activeTurn.submissions.push(pending);
        }
      }
      // Fall through to activity forwarding below; turn/steered is not a
      // terminal event.
    }

    if (type === 'approval/requested') {
      this.prompts.handleApproval(event, this.sessionId);
      return;
    }

    if (type === 'user-input/requested') {
      this.prompts.handleUserInput(event, this.sessionId);
      return;
    }

    if (type === 'model/message' && event['partial'] !== true) {
      const text = extractUnagentAssistantText(event['message']);
      if (text !== null && this.activeTurn !== null) {
        this.activeTurn.lastAssistantText = text;
      }
    }

    this.activity.onSessionEvent(event);

    if (type === 'turn/completed') {
      this.handleTurnCompleted(event, occurredAt);
    }
  }

  private handleTurnCompleted(
    event: Record<string, unknown>,
    occurredAt: number,
  ): void {
    const turn = this.activeTurn;
    this.activeTurn = null;
    const turnId =
      typeof event['turnId'] === 'string'
        ? event['turnId']
        : (turn?.turnId ?? 'turn');
    const outcome = isRecord(event['outcome']) ? event['outcome'] : null;
    const status = outcome?.['status'];

    // Structured-output turns carry the AJV-validated value on outcome.output
    // (unAgent >= 0.2.2) and there is no resultText field on turn/completed.
    // Serialize the validated value canonically so Dreamux Workflow JSON.parse
    // never sees Markdown fences or surrounding prose.
    const hasStructuredOutput =
      outcome !== null &&
      Object.prototype.hasOwnProperty.call(outcome, 'output');
    const resultText: string | null = hasStructuredOutput
      ? JSON.stringify(outcome!['output'])
      : (turn?.lastAssistantText ?? null);

    if (status === 'completed') {
      this.activity.flushTurnUsage(turnId, occurredAt);
      const completion: RuntimeCompletion = {
        status: 'completed',
        resultText,
      };
      this.events({ kind: 'turn.result', completion });
      this.activity.emitTurnEnded('completed', null, occurredAt);
      this.settleTurn(turn, { kind: 'completion', completion });
      return;
    }

    if (status === 'interrupted') {
      const reason =
        typeof outcome?.['reason'] === 'string' ? outcome['reason'] : null;
      this.activity.emitTurnInterrupted(turnId, occurredAt);
      this.activity.flushTurnUsage(turnId, occurredAt);
      this.activity.emitTurnEnded('interrupted', reason, occurredAt);
      this.settleTurn(turn, { kind: 'stopped' });
      return;
    }

    const message =
      typeof outcome?.['error'] === 'string' && outcome['error'].trim() !== ''
        ? outcome['error']
        : 'unAgent turn failed';
    this.activity.flushTurnUsage(turnId, occurredAt);
    const completion: RuntimeCompletion = {
      status: 'failed',
      error: new Error(message),
    };
    this.events({ kind: 'turn.result', completion });
    this.activity.emitTurnEnded('failed', message, occurredAt);
    this.settleTurn(turn, { kind: 'completion', completion });
  }

  private settleTurn(
    turn: ActiveTurn | null,
    settlement: RuntimeSubmissionSettlement,
  ): void {
    if (turn === null) return;
    for (const submission of turn.submissions) {
      submission.settle(settlement);
    }
    for (const inputId of turn.inputIds) {
      if (this.pendingByInputId.has(inputId)) {
        const late = this.pendingByInputId.get(inputId)!;
        this.pendingByInputId.delete(inputId);
        late.settle(settlement);
      } else {
        this.recordRecentSettled(inputId, settlement);
      }
    }
  }

  private recordRecentSettled(
    inputId: string,
    settlement: RuntimeSubmissionSettlement,
  ): void {
    this.recentSettled.set(inputId, settlement);
    if (this.recentSettled.size > MAX_RECENT_SETTLED_INPUTS) {
      const oldest = this.recentSettled.keys().next().value;
      if (oldest !== undefined) this.recentSettled.delete(oldest);
    }
  }

  private rejectPendingRequests(error: Error): void {
    for (const pending of this.pendingRequests.values()) {
      pending.reject(error);
    }
    this.pendingRequests.clear();
  }

  private settleAllSubmissions(settlement: RuntimeSubmissionSettlement): void {
    const turn = this.activeTurn;
    this.activeTurn = null;
    if (turn !== null) {
      for (const submission of turn.submissions) {
        submission.settle(settlement);
      }
    }
    for (const submission of this.pendingByInputId.values()) {
      submission.settle(settlement);
    }
    this.pendingByInputId.clear();
  }
}
