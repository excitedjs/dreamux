import type {
  AgentRuntimeEventSink,
  JsonValue,
  RuntimeToolAction,
} from '@excitedjs/dreamux-types';

interface TrackedToolCall {
  readonly toolName: string;
  readonly action: RuntimeToolAction | null;
  readonly summary: string | null;
  readonly invocation: string | null;
  readonly items: readonly string[];
  readonly arguments: JsonValue | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function optionalNonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function toJsonValue(value: unknown): JsonValue | null {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item));
  }
  if (isRecord(value)) {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = toJsonValue(v);
    }
    return out;
  }
  return null;
}

function stringField(
  obj: Record<string, unknown> | null,
  keys: readonly string[],
): string | null {
  if (obj === null) return null;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim();
    }
  }
  return null;
}

function classifyTool(
  toolName: string,
  rawArgs: unknown,
): Omit<TrackedToolCall, 'toolName' | 'arguments'> {
  const args = isRecord(rawArgs) ? rawArgs : null;
  switch (toolName) {
    case 'read_file':
    case 'read': {
      const path = stringField(args, ['path', 'file']);
      return {
        action: 'read',
        summary: path,
        invocation: null,
        items: path !== null ? [path] : [],
      };
    }
    case 'write_file':
    case 'edit_file':
    case 'patch_file': {
      const path = stringField(args, ['path', 'file']);
      return {
        action: 'edit',
        summary: path,
        invocation: null,
        items: path !== null ? [path] : [],
      };
    }
    case 'list_files':
    case 'glob': {
      const path = stringField(args, ['path', 'pattern']);
      return {
        action: 'list_files',
        summary: path,
        invocation: null,
        items: path !== null ? [path] : [],
      };
    }
    case 'grep':
    case 'search': {
      const pattern = stringField(args, ['pattern', 'query']);
      return {
        action: 'search',
        summary: pattern,
        invocation: null,
        items: pattern !== null ? [pattern] : [],
      };
    }
    case 'shell':
    case 'run_command':
    case 'bash': {
      const command = stringField(args, ['command', 'cmd']);
      return {
        action: 'run',
        summary: command,
        invocation: command,
        items: [],
      };
    }
    default:
      return {
        action: null,
        summary: null,
        invocation: null,
        items: [],
      };
  }
}

/**
 * Extract only public assistant text from an unAgent `model/message` payload.
 * Private `message.reasoning` is intentionally ignored and never forwarded.
 */
export function extractUnagentAssistantText(message: unknown): string | null {
  if (!isRecord(message)) return null;
  const text = message['text'];
  if (typeof text !== 'string' || text.trim() === '') return null;
  return text;
}

/**
 * Projects live unAgent `session.event` notifications into Dreamux
 * `RuntimeActivity` observations.
 *
 * Private reasoning (`session.reasoning` and `model/message.message.reasoning`)
 * is never emitted as progress or result text.
 */
export class UnagentLiveActivity {
  private readonly openTools = new Map<string, TrackedToolCall>();
  private totalInputTokens = 0;
  private totalOutputTokens = 0;
  private totalCachedTokens = 0;
  private totalCacheBaseTokens = 0;
  private totalSpeedOutputTokens = 0;
  private totalGenerationMs = 0;
  private contextWindowTokens: number | null = null;
  private lastContextUsedTokens: number | null = null;
  private sawTurnUsage = false;
  private messageSeq = 0;
  /** Cumulative text streamed via session.delta, keyed by native turn id. */
  private readonly streamText = new Map<string, string>();

  constructor(private readonly events: AgentRuntimeEventSink) {}

  setContextWindow(tokens: number | null): void {
    this.contextWindowTokens =
      tokens !== null && Number.isFinite(tokens) && tokens > 0 ? tokens : null;
  }

  /** Fold one incremental session.delta chunk into a grouped live message. */
  handleDelta(params: unknown): void {
    if (!isRecord(params)) return;
    const turnId =
      typeof params['turnId'] === 'string' ? params['turnId'] : null;
    const text = typeof params['text'] === 'string' ? params['text'] : null;
    if (turnId === null || text === null || text === '') return;
    const next = (this.streamText.get(turnId) ?? '') + text;
    this.streamText.set(turnId, next);
    this.events({
      kind: 'assistant.message',
      id: 'unagent-stream-' + turnId,
      occurredAt: Date.now(),
      text: next,
    });
  }

  /** Report a context compaction boundary as a live-only marker. */
  handleCompact(params: unknown): void {
    if (!isRecord(params)) return;
    const turnId =
      typeof params['turnId'] === 'string' ? params['turnId'] : 'compact';
    this.events({
      kind: 'context.compacted',
      id: 'unagent-compact-' + turnId,
      occurredAt: Date.now(),
    });
  }

  forgetTurn(turnId: string): void {
    this.streamText.delete(turnId);
  }

  seedUsageFromEvents(replayed: readonly unknown[]): void {
    for (const raw of replayed) {
      if (!isRecord(raw) || raw['type'] !== 'model/usage') continue;
      this.accumulateUsage(raw, false);
    }
  }

  onSessionEvent(event: Record<string, unknown>): void {
    const type = event['type'];
    const occurredAt =
      typeof event['at'] === 'number' && Number.isFinite(event['at'])
        ? event['at']
        : Date.now();

    if (type === 'tool/requested') {
      const callId = event['callId'];
      const toolName = event['name'];
      if (typeof callId !== 'string' || typeof toolName !== 'string') return;
      const args = toJsonValue(event['args'] ?? null);
      const classified = classifyTool(toolName, event['args']);
      const tracked: TrackedToolCall = {
        toolName,
        ...classified,
        arguments: args,
      };
      this.openTools.set(callId, tracked);
      this.events({
        kind: 'tool.call',
        id: callId,
        occurredAt,
        toolName,
        action: tracked.action,
        summary: tracked.summary,
        invocation: tracked.invocation,
        items: tracked.items,
        status: 'started',
        arguments: tracked.arguments,
        result: null,
        error: null,
      });
      return;
    }

    if (type === 'tool/result') {
      const callId = event['callId'];
      if (typeof callId !== 'string') return;
      const tracked = this.openTools.get(callId);
      this.openTools.delete(callId);
      const resultObj = isRecord(event['result']) ? event['result'] : null;
      const isOk = resultObj?.['status'] === 'ok';
      const errorMessage =
        !isOk && typeof resultObj?.['message'] === 'string'
          ? resultObj['message']
          : !isOk
            ? 'tool call failed'
            : null;
      const resultValue = isOk
        ? toJsonValue(resultObj?.['output'] ?? null)
        : null;
      this.events({
        kind: 'tool.call',
        id: callId,
        occurredAt,
        toolName: tracked?.toolName ?? 'unknown',
        action: tracked?.action ?? null,
        summary: tracked?.summary ?? null,
        invocation: tracked?.invocation ?? null,
        items: tracked?.items ?? [],
        status: isOk ? 'completed' : 'failed',
        arguments: tracked?.arguments ?? null,
        result: resultValue,
        error: errorMessage,
      });
      return;
    }

    if (type === 'model/usage') {
      this.accumulateUsage(event, true);
      return;
    }

    if (type === 'model/message' && event['partial'] !== true) {
      const text = extractUnagentAssistantText(event['message']);
      if (text !== null) {
        const turnId =
          typeof event['turnId'] === 'string' ? event['turnId'] : null;
        const streamed =
          turnId !== null ? this.streamText.get(turnId) : undefined;
        if (turnId !== null && streamed !== undefined) {
          this.events({
            kind: 'assistant.message',
            id: 'unagent-stream-' + turnId,
            occurredAt,
            text,
          });
          this.streamText.delete(turnId);
        } else {
          // Upstream AssistantMessage has no native message id; use a monotonic
          // process-local display id per the neutral Activity contract.
          this.messageSeq += 1;
          this.events({
            kind: 'assistant.message',
            id: `unagent-msg-${this.messageSeq}`,
            occurredAt,
            text,
          });
        }
      }
    }
  }

  emitTurnInterrupted(turnId: string, occurredAt: number): void {
    this.events({
      kind: 'turn.interrupted',
      id: turnId,
      occurredAt,
    });
  }

  flushTurnUsage(turnId: string, occurredAt: number): void {
    if (!this.sawTurnUsage) return;
    this.sawTurnUsage = false;
    this.events({
      kind: 'token.usage',
      id: turnId,
      occurredAt,
      inputTokens: this.totalInputTokens,
      outputTokens: this.totalOutputTokens,
      context:
        this.lastContextUsedTokens !== null
          ? {
              usedTokens: this.lastContextUsedTokens,
              windowTokens: this.contextWindowTokens,
            }
          : null,
      ...(this.totalCacheBaseTokens > 0
        ? {
            cache: {
              cachedTokens: this.totalCachedTokens,
              cacheBaseTokens: this.totalCacheBaseTokens,
            },
          }
        : {}),
      ...(this.totalGenerationMs > 0
        ? {
            speed: {
              outputTokens: this.totalSpeedOutputTokens,
              generationMs: this.totalGenerationMs,
            },
          }
        : {}),
    });
  }

  emitTurnEnded(
    status: 'completed' | 'failed' | 'interrupted',
    reason: string | null,
    occurredAt: number = Date.now(),
  ): void {
    this.openTools.clear();
    this.events({
      kind: 'turn.ended',
      occurredAt,
      status,
      reason,
    });
  }

  private accumulateUsage(
    event: Record<string, unknown>,
    markTurn: boolean,
  ): void {
    const raw = event['usage'];
    if (!isRecord(raw)) return;
    const input = nonNegativeNumber(raw['input']);
    const output = nonNegativeNumber(raw['output']);
    // unAgent normalizes `usage.input` to already include cached tokens across
    // all providers, so never add `cached` into `totalInputTokens` or context.
    this.totalInputTokens += input;
    this.totalOutputTokens += output;
    if (input > 0) {
      this.lastContextUsedTokens = input;
    }
    const cached = optionalNonNegativeNumber(raw['cached']);
    if (cached !== null) {
      this.totalCachedTokens += cached;
      this.totalCacheBaseTokens += input;
    }
    const timing = isRecord(event['timing']) ? event['timing'] : null;
    const generationMs =
      timing !== null ? positiveNumber(timing['generationMs']) : null;
    if (generationMs !== null) {
      this.totalSpeedOutputTokens += output;
      this.totalGenerationMs += generationMs;
    }
    if (markTurn) {
      this.sawTurnUsage = true;
    }
  }
}
