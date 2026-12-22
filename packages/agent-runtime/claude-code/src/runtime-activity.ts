import { turnFailureMessage } from './rpc.js';
import { ClaudeReasoningActivity } from './reasoning-activity.js';
import { toolDisplay } from './tool-display.js';
import type { ClaudeActivityLine, ClaudeProtocolEvent } from './types.js';
import type {
  JsonValue,
  RuntimeActivity,
  AgentRuntimeEventSink,
} from '@excitedjs/dreamux-types';

/** Resident activity is independent of request admission and settlement. */
export interface NativeActivityState {
  tools: Map<string, { name: string; arguments: JsonValue | null }>;
  reasoning: ClaudeReasoningActivity;
}

export function createNativeActivityState(
  events: AgentRuntimeEventSink,
): NativeActivityState {
  return { tools: new Map(), reasoning: new ClaudeReasoningActivity(events) };
}

export interface ProtocolEventContext {
  activity: NativeActivityState;
  events: AgentRuntimeEventSink;
}

/**
 * Report a native turn's end on the display line.
 *
 * `status` and `reason` are claude's own terminal fact and nothing else: a
 * `result` completed or failed with its errors, a run that died, a teardown
 * that interrupted. What the push-back line then makes of it (a result text it
 * cannot extract, a command it cannot attribute, a submission already settled)
 * is push-back's own outcome and never colours the card.
 *
 * The runtime keeps no display state: it does not know, and does not ask,
 * whether a native turn is open before reporting an end. Whether the end is
 * *shown* is not this layer's decision. A card belongs to no turn
 * (`feishu-cot-conversation-cards` requirement, rule 1), and a native end
 * "closes an existing open card but never opens a new one; when no card is
 * open, Feishu ignores it" (rule 8). This layer pushes; the Channel decides.
 */
export function endNativeTurn(
  status: 'completed' | 'failed' | 'interrupted',
  reason: string | null,
  { activity, events }: ProtocolEventContext,
): void {
  activity.reasoning.close();
  emitActivity(
    { kind: 'turn.ended', occurredAt: Date.now(), status, reason },
    events,
  );
}

/** The sink is Core's and never throws (`AgentRuntimeEventSink`). */
function emitActivity(
  activity: RuntimeActivity,
  sink: AgentRuntimeEventSink,
): void {
  sink(Object.freeze(activity));
}

export function handleProtocolEvent(
  event: ClaudeProtocolEvent,
  context: ProtocolEventContext,
): void {
  if (event.kind === 'command_failed') {
    endNativeTurn('failed', event.reason, context);
    context.activity.tools.clear();
    return;
  }
  if (event.kind === 'result' || event.kind === 'interrupted') {
    const interrupted = event.kind === 'interrupted';
    const id = event.uuid;
    if (interrupted && id !== null && id !== '') {
      emitActivity(interruptedActivity(id), context.events);
    }
    const usage = event.outcome.tokenUsage;
    if (usage !== undefined && id !== null && id !== '') {
      const contextTokens = event.outcome.contextTokens;
      emitActivity(
        {
          kind: 'token.usage',
          occurredAt: Date.now(),
          id,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          context:
            contextTokens == null
              ? null
              : { usedTokens: contextTokens, windowTokens: null },
          ...(usage.cache === undefined ? {} : { cache: usage.cache }),
        },
        context.events,
      );
    }
    // `result` is claude's native terminal, and the display line ends on it:
    // attribution, completion and request settlement are
    // push-back's work on the same fact, and none of them may change the end,
    // delay it, or withhold it.
    endNativeTurn(
      interrupted
        ? 'interrupted'
        : event.outcome.isError
          ? 'failed'
          : 'completed',
      !interrupted && event.outcome.isError
        ? turnFailureMessage(event.outcome)
        : null,
      context,
    );
    context.activity.tools.clear();
    return;
  }
  emitStreamActivity(event.line, context);
}

/**
 * Put what claude said and did on this agent's activity stream.
 *
 * Activity belongs to the resident agent, including native background work
 * that answers no explicit request. It needs no submission lookup.
 *
 * The envelope decides what a block means, not the block's own type. An
 * `assistant` envelope carries the model's words and its tool calls. A `user`
 * envelope carries what those tools returned — and, as plain text blocks, the
 * context the CLI injected into its own conversation: the body of a skill it
 * just loaded, hook output, reminders. None of that text is the agent's, and
 * none of it is the operator's (stdin is never echoed back), so it is not
 * displayed at all: every `user` envelope is hidden.
 *
 * A subagent's conversation is not this agent's either. Every `assistant` and
 * `user` envelope a subagent produces names the `Agent` call that spawned it in
 * `parent_tool_use_id`, and none of it is reported: not its words, its tool
 * calls, or their results. The main agent's own `Agent` call and that call's
 * result are the main agent's, and stay.
 */
function emitStreamActivity(
  line: ClaudeActivityLine,
  { activity: activityState, events }: ProtocolEventContext,
): void {
  if (line.kind === 'compact_boundary') {
    const id = stringValue(line.raw['uuid']);
    if (id !== null && id !== '') emitActivity(compactedActivity(id), events);
    return;
  }
  if (line.raw['parent_tool_use_id'] != null) return;
  if (line.kind === 'stream_event') {
    activityState.reasoning.stream(line.raw);
    return;
  }
  const message = recordValue(line.raw['message']) ?? line.raw;
  const lineUuid = stringValue(line.raw['uuid']);
  const content = Array.isArray(message['content']) ? message['content'] : [];
  for (const [offset, candidate] of content.entries()) {
    const block = recordValue(candidate);
    if (block === null) continue;
    if (line.kind === 'assistant')
      activityState.reasoning.snapshot(line.raw, offset);
    const activity =
      line.kind === 'assistant'
        ? assistantBlockActivity(activityState, lineUuid, block)
        : toolResultActivity(activityState, block);
    if (activity === null) continue;
    emitActivity(activity, events);
  }
}

function compactedActivity(id: string): RuntimeActivity {
  return {
    kind: 'context.compacted',
    occurredAt: Date.now(),
    id,
  };
}

/**
 * The CLI writes the interrupt sentence as a text block on a `user` envelope,
 * whose text is never displayed (see the `user` note above). Without this
 * marker, an interrupted tool call leaves only a failed tool row, with no
 * line saying the turn was stopped.
 *
 * Only the native interrupted terminal produces this marker. Teardown can
 * end an active session without observing an interrupt request, so its end
 * must not imply that this native event occurred.
 */
function interruptedActivity(id: string): RuntimeActivity {
  return {
    kind: 'turn.interrupted',
    occurredAt: Date.now(),
    id,
  };
}

/** What the model said, or a tool it called. */
function assistantBlockActivity(
  activityState: NativeActivityState,
  lineUuid: string | null,
  block: Record<string, unknown>,
): RuntimeActivity | null {
  if (
    block['type'] === 'text' &&
    typeof block['text'] === 'string' &&
    block['text'] !== ''
  ) {
    if (lineUuid === null || lineUuid === '') return null;
    return {
      kind: 'assistant.message',
      occurredAt: Date.now(),
      id: lineUuid,
      text: block['text'],
    };
  }
  if (block['type'] !== 'tool_use') return null;
  const callId = stringValue(block['id']);
  const name = stringValue(block['name']);
  if (callId === null || callId === '' || name === null) return null;
  const args = toJsonValue(block['input']);
  activityState.tools.set(callId, { name, arguments: args });
  return {
    kind: 'tool.call',
    occurredAt: Date.now(),
    id: callId,
    toolName: name,
    ...toolDisplay(name, args),
    status: 'started',
    arguments: args,
    result: null,
    error: null,
  };
}

/** What a tool returned, correlated to the call the model made. */
function toolResultActivity(
  activityState: NativeActivityState,
  block: Record<string, unknown>,
): RuntimeActivity | null {
  if (block['type'] !== 'tool_result') return null;
  const callId = stringValue(block['tool_use_id']);
  if (callId === null || callId === '') return null;
  const known = activityState.tools.get(callId);
  const failed = block['is_error'] === true;
  const result = normalizeTextBlocks(block['content']);
  return {
    kind: 'tool.call',
    occurredAt: Date.now(),
    id: callId,
    toolName: known?.name ?? 'tool',
    ...toolDisplay(known?.name, known?.arguments ?? null),
    status: failed ? 'failed' : 'completed',
    arguments: known?.arguments ?? null,
    result,
    error: failed ? displayError(result) : null,
  };
}

function displayError(value: JsonValue | null): string | null {
  if (value === null) return null;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function normalizeTextBlocks(value: unknown): JsonValue | null {
  if (!Array.isArray(value)) return toJsonValue(value);
  if (value.length === 0) return null;
  const texts = value.map((entry) => {
    const record = recordValue(entry);
    return record?.['type'] === 'text' && typeof record['text'] === 'string'
      ? record['text']
      : null;
  });
  return texts.every((text): text is string => text !== null)
    ? texts.join('\n')
    : toJsonValue(value);
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function toJsonValue(value: unknown): JsonValue | null {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return String(value);
  }
}
