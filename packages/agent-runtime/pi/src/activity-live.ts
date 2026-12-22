import type {
  AgentRuntimeEventSink,
  JsonValue,
  RuntimeActivity,
  RuntimeToolAction,
} from '@excitedjs/dreamux-types';

interface ToolDisplay {
  readonly action: RuntimeToolAction | null;
  readonly summary: string | null;
  readonly invocation: string | null;
  readonly items: readonly string[];
}

interface PendingTool {
  readonly toolName: string;
  readonly display: ToolDisplay;
  readonly args: JsonValue | null;
}

interface ActiveReasoningPart {
  readonly id: string;
  readonly partIndex: number;
  receivedDelta: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(
  obj: Record<string, unknown> | null,
  key: string,
): string | null {
  if (obj === null) return null;
  const value = obj[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function numberField(obj: Record<string, unknown>, key: string): number {
  const value = obj[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function toJsonValue(value: unknown): JsonValue | null {
  return value === undefined ? null : (value as JsonValue);
}

export function classifyPiTool(toolName: string, args: unknown): ToolDisplay {
  const rec = isRecord(args) ? args : null;
  const path = stringField(rec, 'path');
  const pattern = stringField(rec, 'pattern');
  const command = stringField(rec, 'command');
  switch (toolName) {
    case 'read':
      return {
        action: 'read',
        summary: path,
        invocation: null,
        items: path !== null ? [path] : [],
      };
    case 'ls':
      return {
        action: 'list_files',
        summary: path,
        invocation: null,
        items: path !== null ? [path] : [],
      };
    case 'find':
    case 'grep':
      return {
        action: 'search',
        summary: pattern ?? path,
        invocation: null,
        items: path !== null ? [path] : [],
      };
    case 'edit':
    case 'write':
      return {
        action: 'edit',
        summary: path,
        invocation: null,
        items: path !== null ? [path] : [],
      };
    case 'bash':
    case 'powershell':
      return {
        action: 'run',
        summary: command,
        invocation: command,
        items: [],
      };
    default:
      return {
        action: null,
        summary: null,
        invocation: null,
        items: [],
      };
  }
}

export function extractAssistantText(message: unknown): string | null {
  if (!isRecord(message)) return null;
  const content = message['content'];
  if (typeof content === 'string') {
    return content.length > 0 ? content : null;
  }
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (
      isRecord(block) &&
      block['type'] === 'text' &&
      typeof block['text'] === 'string' &&
      block['text'].length > 0
    ) {
      parts.push(block['text']);
    }
  }
  return parts.length > 0 ? parts.join('') : null;
}

function extractToolErrorText(result: unknown): string | null {
  if (typeof result === 'string' && result.trim() !== '') return result;
  if (!isRecord(result)) return null;
  const content = result['content'];
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const block of content) {
      if (
        isRecord(block) &&
        block['type'] === 'text' &&
        typeof block['text'] === 'string' &&
        block['text'].trim() !== ''
      ) {
        texts.push(block['text']);
      }
    }
    if (texts.length > 0) return texts.join('\n');
  }
  const message = result['error'] ?? result['message'];
  return typeof message === 'string' && message.trim() !== '' ? message : null;
}

/**
 * Projects live Pi RPC session events onto Dreamux's neutral `RuntimeActivity`
 * and `session.title.changed` event stream.
 *
 * Pi's streaming protocol omits stable message UUIDs on `message_update`, so
 * this projector allocates monotonic process-local live display ids (`pi-msg-*`)
 * per assistant message solely for live grouping (never persisted or used by
 * `readRecentActivity`). Tool calls always carry Pi's native `toolCallId`.
 */
export class PiLiveActivity {
  private msgSeq = 0;
  private compactSeq = 0;
  private turnSeq = 0;
  private currentMsgId: string | null = null;
  private currentTurnId = 'pi-turn-0';
  private readonly openReasoning = new Map<string, ActiveReasoningPart>();
  private readonly closedReasoningKeys = new Set<string>();
  private readonly pendingTools = new Map<string, PendingTool>();

  private totalInputTokens = 0;
  private totalOutputTokens = 0;
  private totalCachedTokens = 0;
  private sawCacheTelemetry = false;
  private totalSpeedOutputTokens = 0;
  private totalGenerationMs = 0;
  private contextWindow: number | null = null;
  private contextUsedTokens: number | null = null;
  private sawUsageInRun = false;

  constructor(private readonly events: AgentRuntimeEventSink) {}

  seedFromSessionStats(
    raw: unknown,
    fallbackContextWindow: number | null,
  ): void {
    if (!isRecord(raw)) return;
    const tokens = isRecord(raw['tokens']) ? raw['tokens'] : null;
    const contextUsage = isRecord(raw['contextUsage'])
      ? raw['contextUsage']
      : null;
    const cachedTokens = tokens === null ? 0 : numberField(tokens, 'cacheRead');
    const cacheWriteTokens =
      tokens === null ? 0 : numberField(tokens, 'cacheWrite');
    this.totalInputTokens =
      tokens === null
        ? 0
        : numberField(tokens, 'input') + cachedTokens + cacheWriteTokens;
    this.totalOutputTokens =
      tokens === null ? 0 : numberField(tokens, 'output');
    this.totalCachedTokens = cachedTokens;
    this.sawCacheTelemetry = cachedTokens > 0 || cacheWriteTokens > 0;
    this.contextWindow =
      contextUsage !== null &&
      typeof contextUsage['contextWindow'] === 'number' &&
      Number.isFinite(contextUsage['contextWindow']) &&
      contextUsage['contextWindow'] > 0
        ? contextUsage['contextWindow']
        : fallbackContextWindow;
    this.contextUsedTokens =
      contextUsage !== null &&
      typeof contextUsage['tokens'] === 'number' &&
      Number.isFinite(contextUsage['tokens']) &&
      contextUsage['tokens'] >= 0
        ? contextUsage['tokens']
        : null;
  }

  setContextWindow(windowTokens: number | null): void {
    this.contextWindow = windowTokens;
  }

  onRunStart(): void {
    this.turnSeq += 1;
    this.currentTurnId = `pi-turn-${this.turnSeq}`;
    this.sawUsageInRun = false;
  }

  onEvent(event: Record<string, unknown>): void {
    const type = event['type'];
    if (typeof type !== 'string') return;
    switch (type) {
      case 'message_start':
        this.handleMessageStart(event['message']);
        break;
      case 'message_update':
        this.handleMessageUpdate(event['assistantMessageEvent']);
        break;
      case 'message_end':
        this.handleMessageEnd(event['message']);
        break;
      case 'tool_execution_start':
        this.handleToolStart(event);
        break;
      case 'tool_execution_end':
        this.handleToolEnd(event);
        break;
      case 'compaction_end':
        this.handleCompactionEnd(event);
        break;
      case 'entry_appended': {
        const entry = event['entry'];
        if (!isRecord(entry)) break;
        if (entry['type'] === 'usage' || entry['type'] === 'branch_summary') {
          this.recordUsage(entry['usage'], false, null, false);
        } else if (entry['type'] === 'compaction') {
          this.applyCompaction(entry['usage'], false);
        }
        break;
      }
      case 'session_info_changed': {
        const name = event['name'];
        if (typeof name === 'string' && name.trim() !== '') {
          this.events(
            Object.freeze({
              kind: 'session.title.changed',
              title: name.trim(),
            }),
          );
        }
        break;
      }
      default:
        break;
    }
  }

  emitRunSettled(
    status: 'completed' | 'failed' | 'interrupted',
    reason: string | null,
    nativeInterrupt: boolean,
  ): void {
    this.closeAllReasoning();
    if (nativeInterrupt) {
      this.emit({
        kind: 'turn.interrupted',
        occurredAt: Date.now(),
        id: this.currentTurnId,
      });
    }
    if (this.sawUsageInRun) {
      this.emit({
        kind: 'token.usage',
        occurredAt: Date.now(),
        id: this.currentTurnId,
        inputTokens: this.totalInputTokens,
        outputTokens: this.totalOutputTokens,
        context:
          this.contextUsedTokens === null
            ? null
            : {
                usedTokens: this.contextUsedTokens,
                windowTokens: this.contextWindow,
              },
        ...(this.sawCacheTelemetry && this.totalInputTokens > 0
          ? {
              cache: {
                cachedTokens: this.totalCachedTokens,
                cacheBaseTokens: this.totalInputTokens,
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
      this.sawUsageInRun = false;
    }
    this.emit({
      kind: 'turn.ended',
      occurredAt: Date.now(),
      status,
      reason,
    });
    this.pendingTools.clear();
    this.currentMsgId = null;
    this.closedReasoningKeys.clear();
  }

  emitTeardownEnd(
    reason: string | null,
    status: 'failed' | 'interrupted' = 'interrupted',
  ): void {
    this.closeAllReasoning();
    this.emit({
      kind: 'turn.ended',
      occurredAt: Date.now(),
      status,
      reason,
    });
    this.pendingTools.clear();
    this.currentMsgId = null;
    this.closedReasoningKeys.clear();
    this.sawUsageInRun = false;
  }

  private ensureMsgId(): string {
    if (this.currentMsgId === null) {
      this.msgSeq += 1;
      this.currentMsgId = `pi-msg-${this.msgSeq}`;
    }
    return this.currentMsgId;
  }

  private handleMessageStart(message: unknown): void {
    if (!isRecord(message) || message['role'] !== 'assistant') return;
    this.closeAllReasoning();
    this.msgSeq += 1;
    this.currentMsgId = `pi-msg-${this.msgSeq}`;
    this.closedReasoningKeys.clear();
  }

  private handleMessageUpdate(nested: unknown): void {
    if (!isRecord(nested)) return;
    const type = nested['type'];
    const contentIndex =
      typeof nested['contentIndex'] === 'number' ? nested['contentIndex'] : 0;
    const msgId = this.ensureMsgId();
    const key = `${msgId}:${contentIndex}`;
    if (type === 'thinking_delta') {
      const delta = nested['delta'];
      if (typeof delta !== 'string' || delta.length === 0) return;
      let part = this.openReasoning.get(key);
      if (part === undefined) {
        part = { id: msgId, partIndex: contentIndex, receivedDelta: false };
        this.openReasoning.set(key, part);
      }
      part.receivedDelta = true;
      this.emit({
        kind: 'assistant.reasoning',
        occurredAt: Date.now(),
        id: msgId,
        partIndex: contentIndex,
        text: delta,
        status: 'streaming',
      });
      return;
    }
    if (type === 'thinking_end') {
      const part = this.openReasoning.get(key);
      this.openReasoning.delete(key);
      this.closedReasoningKeys.add(key);
      const content =
        typeof nested['content'] === 'string' ? nested['content'] : '';
      if (part !== undefined && part.receivedDelta) {
        this.emit({
          kind: 'assistant.reasoning',
          occurredAt: Date.now(),
          id: msgId,
          partIndex: contentIndex,
          text: '',
          status: 'completed',
        });
      } else if (content.length > 0) {
        this.emit({
          kind: 'assistant.reasoning',
          occurredAt: Date.now(),
          id: msgId,
          partIndex: contentIndex,
          text: content,
          status: 'completed',
        });
      }
    }
  }

  private handleMessageEnd(message: unknown): void {
    if (!isRecord(message)) return;
    if (message['role'] === 'toolResult') {
      this.recordUsage(message['usage'], false);
      return;
    }
    if (message['role'] !== 'assistant') return;
    const msgId = this.ensureMsgId();
    const content = message['content'];
    if (Array.isArray(content)) {
      for (let i = 0; i < content.length; i += 1) {
        const block = content[i];
        if (!isRecord(block) || block['type'] !== 'thinking') continue;
        const key = `${msgId}:${i}`;
        if (this.closedReasoningKeys.has(key)) continue;
        const part = this.openReasoning.get(key);
        this.openReasoning.delete(key);
        this.closedReasoningKeys.add(key);
        const text =
          typeof block['thinking'] === 'string' ? block['thinking'] : '';
        if (part !== undefined && part.receivedDelta) {
          this.emit({
            kind: 'assistant.reasoning',
            occurredAt: Date.now(),
            id: msgId,
            partIndex: i,
            text: '',
            status: 'completed',
          });
        } else if (text.length > 0) {
          this.emit({
            kind: 'assistant.reasoning',
            occurredAt: Date.now(),
            id: msgId,
            partIndex: i,
            text,
            status: 'completed',
          });
        }
      }
    }
    this.closeAllReasoning();
    const text = extractAssistantText(message);
    if (text !== null) {
      this.emit({
        kind: 'assistant.message',
        occurredAt: Date.now(),
        id: msgId,
        text,
      });
    }
    this.recordUsage(
      message['usage'],
      true,
      positiveNumber(message['durationMs']),
    );
    this.currentMsgId = null;
    this.closedReasoningKeys.clear();
  }

  private handleToolStart(event: Record<string, unknown>): void {
    const id = stringField(event, 'toolCallId');
    const toolName = stringField(event, 'toolName');
    if (id === null || toolName === null) return;
    const args = toJsonValue(event['args']);
    const display = classifyPiTool(toolName, event['args']);
    this.pendingTools.set(id, { toolName, display, args });
    this.emit({
      kind: 'tool.call',
      occurredAt: Date.now(),
      id,
      toolName,
      action: display.action,
      summary: display.summary,
      invocation: display.invocation,
      items: display.items,
      status: 'started',
      arguments: args,
      result: null,
      error: null,
    });
  }

  private handleToolEnd(event: Record<string, unknown>): void {
    const id = stringField(event, 'toolCallId');
    const toolName = stringField(event, 'toolName');
    if (id === null || toolName === null) return;
    const pending = this.pendingTools.get(id);
    this.pendingTools.delete(id);
    const display = pending?.display ?? classifyPiTool(toolName, null);
    const isError = event['isError'] === true;
    const result = toJsonValue(event['result']);
    this.emit({
      kind: 'tool.call',
      occurredAt: Date.now(),
      id,
      toolName: pending?.toolName ?? toolName,
      action: display.action,
      summary: display.summary,
      invocation: display.invocation,
      items: display.items,
      status: isError ? 'failed' : 'completed',
      arguments: pending?.args ?? null,
      result,
      error: isError
        ? (extractToolErrorText(event['result']) ?? 'tool failed')
        : null,
    });
  }

  private handleCompactionEnd(event: Record<string, unknown>): void {
    if (event['aborted'] === true) return;
    const result = event['result'];
    if (!isRecord(result)) return;
    this.applyCompaction(result['usage'], true);
  }

  private applyCompaction(usage: unknown, markRunUsage: boolean): void {
    this.compactSeq += 1;
    this.recordUsage(usage, false, null, markRunUsage);
    this.contextUsedTokens = null;
    this.emit({
      kind: 'context.compacted',
      occurredAt: Date.now(),
      id: `pi-compact-${this.compactSeq}`,
    });
  }

  private recordUsage(
    usage: unknown,
    updateContext: boolean,
    durationMs: number | null = null,
    markRunUsage: boolean = true,
  ): void {
    if (!isRecord(usage)) return;
    const cacheRead = numberField(usage, 'cacheRead');
    const cacheWrite = numberField(usage, 'cacheWrite');
    const input = numberField(usage, 'input') + cacheRead + cacheWrite;
    const output = numberField(usage, 'output');
    const total = numberField(usage, 'totalTokens');
    if (input === 0 && output === 0 && total === 0) return;
    this.totalInputTokens += input;
    this.totalOutputTokens += output;
    this.totalCachedTokens += cacheRead;
    if (cacheRead > 0 || cacheWrite > 0) {
      this.sawCacheTelemetry = true;
    }
    if (durationMs !== null) {
      this.totalSpeedOutputTokens += output;
      this.totalGenerationMs += durationMs;
    }
    if (updateContext) {
      this.contextUsedTokens = total > 0 ? total : input + output;
    }
    if (markRunUsage) {
      this.sawUsageInRun = true;
    }
  }

  private closeAllReasoning(): void {
    for (const part of this.openReasoning.values()) {
      this.emit({
        kind: 'assistant.reasoning',
        occurredAt: Date.now(),
        id: part.id,
        partIndex: part.partIndex,
        text: '',
        status: 'completed',
      });
    }
    this.openReasoning.clear();
  }

  private emit(activity: RuntimeActivity): void {
    this.events(Object.freeze(activity));
  }
}
