/**
 * The Claude Code stream-json wire protocol (issue #120).
 *
 * A clean-room model of the NDJSON envelopes the `claude` CLI emits and accepts
 * on stdio under `--input-format stream-json --output-format stream-json`. This
 * is what makes the `builtin:claude-code` runtime *resident*: one long-lived
 * `claude --print` process consumes user-message lines on stdin and streams
 * `init` / `assistant` / `user` / `result` envelopes on stdout, instead of a
 * fresh one-shot process per turn. The `user` envelopes are the CLI's, not the
 * operator's: stdin input is never echoed, so a `user` line is a tool result
 * or context the CLI injected into its own conversation.
 *
 * Two design rules, both load-bearing:
 *
 *  - **Forward-tolerant by construction.** The CLI's real envelope set is much
 *    wider than anything Dreamux consumes (extra `system` subtypes, rate-limit
 *    events, hook lifecycle, streamlined variants, and extra `result` fields).
 *    This parser never validates a closed schema and never throws on an unknown
 *    `type` / `subtype`; it reads only the fields the runtime needs and ignores
 *    the rest. A wider or newer CLI build cannot break a turn.
 *
 *  - **Pure, no IO.** No process, no clock, no filesystem — so the line framer,
 *    the line parser, and the turn aggregator are unit-tested against synthetic
 *    envelope sequences (hand-authored to the real wire shapes) with no live
 *    `claude` binary.
 *
 * Public-safety note: this module is a generic protocol model. It carries no
 * Feishu identifiers, tokens, private paths, or environment-specific details.
 */

import type {
  JsonObject,
  ParsedLine,
  ResultEnvelope,
  TurnOutcome,
} from './types.js';

export type {
  JsonObject,
  ParsedLine,
  ResultEnvelope,
  TurnOutcome,
} from './types.js';

function isObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

// ─── Line framing ───────────────────────────────────────────────────────────

/**
 * Incremental newline framer. The child's stdout is NDJSON but arrives in
 * arbitrary chunks; `push` returns the complete lines so far and buffers a
 * trailing partial line until its newline lands. Blank lines are dropped.
 */
export class LineBuffer {
  private buf = '';

  push(chunk: string): string[] {
    this.buf += chunk;
    const out: string[] = [];
    let nl = this.buf.indexOf('\n');
    while (nl >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (trimmed.length > 0) out.push(trimmed);
      nl = this.buf.indexOf('\n');
    }
    return out;
  }

  /** Any buffered bytes with no trailing newline (e.g. at stream end). */
  flush(): string | null {
    const rest = this.buf.trim();
    this.buf = '';
    return rest.length > 0 ? rest : null;
  }
}

/**
 * Join the text blocks of an Anthropic assistant `message.content` array.
 * `thinking` and `tool_use` blocks contribute no visible text and are skipped.
 */
export function assistantText(message: unknown): string {
  if (!isObject(message)) return '';
  const content = message['content'];
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!isObject(block)) continue;
    if (block['type'] === 'text') {
      const t = str(block['text']);
      if (t !== null) parts.push(t);
    }
  }
  return parts.join('');
}

function sumTokenCounts(...values: unknown[]): number | undefined {
  let total = 0;
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
      return undefined;
    total += value;
  }
  return total;
}

function parseModelUsage(value: unknown): ResultEnvelope['tokenUsage'] {
  if (!isObject(value) || Object.keys(value).length === 0) return undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let cacheBaseTokens = 0;
  for (const model of Object.values(value)) {
    if (!isObject(model)) return undefined;
    const input = sumTokenCounts(
      model['inputTokens'],
      model['cacheReadInputTokens'] ?? 0,
      model['cacheCreationInputTokens'] ?? 0,
    );
    const output = sumTokenCounts(model['outputTokens']);
    if (input === undefined || output === undefined) return undefined;
    inputTokens += input;
    outputTokens += output;
    const cacheRead = sumTokenCounts(model['cacheReadInputTokens']);
    if (cacheRead !== undefined) {
      cachedTokens += cacheRead;
      cacheBaseTokens += input;
    }
  }
  return {
    inputTokens,
    outputTokens,
    ...(cacheBaseTokens > 0
      ? { cache: { cachedTokens, cacheBaseTokens } }
      : {}),
  };
}

function mainContextTokens(raw: JsonObject): number | null {
  const message = raw['message'];
  if (!isObject(message) || !isObject(message['usage'])) return null;
  const usage = message['usage'];
  return (
    sumTokenCounts(
      usage['input_tokens'],
      usage['cache_read_input_tokens'] ?? 0,
      usage['cache_creation_input_tokens'] ?? 0,
    ) ?? null
  );
}

function parseResult(o: JsonObject): ResultEnvelope {
  const subtype = str(o['subtype']);
  const errorsRaw = o['errors'];
  const errors = Array.isArray(errorsRaw)
    ? errorsRaw.filter((e): e is string => typeof e === 'string')
    : [];
  let isError: boolean;
  if (subtype !== null) {
    // The success arm also carries API failures, with error text in `result`.
    isError = subtype !== 'success' || o['is_error'] === true;
  } else {
    isError = o['is_error'] === true || errors.length > 0;
  }
  const tokenUsage = parseModelUsage(o['modelUsage']);
  // In --json-schema mode Claude Code surfaces the validated object in
  // `structured_output`; prefer it over the free-form `result` text so the
  // workflow always receives clean, schema-conformant JSON to parse.
  //
  // Presence is checked by key, not by nullish: a JSON Schema `null` root type
  // is a valid structured output, so an explicit `structured_output: null` must
  // serialize to the JSON text `"null"` rather than falling back to `result`.
  const hasStructuredOutput = 'structured_output' in o;
  const text = hasStructuredOutput
    ? JSON.stringify(o['structured_output'])
    : str(o['result']);
  return {
    subtype,
    isError,
    terminalReason: str(o['terminal_reason']),
    text,
    sessionId: str(o['session_id']),
    // The client-supplied `uuid` of a user message associated with this result.
    // It is optional and may name an internal background input; command
    // lifecycle owns which submitted commands this result answers.
    userMessageUuid: str(o['user_message_uuid']),
    errors,
    hasStructuredOutput,
    ...(tokenUsage === undefined ? {} : { tokenUsage }),
  };
}

/**
 * Decode one stdout line. Never throws: a non-JSON line becomes `parse_error`,
 * and a JSON object of an unmodelled type becomes `other`.
 */
export function parseLine(line: string): ParsedLine {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { kind: 'parse_error', raw: line };
  }
  if (!isObject(parsed)) return { kind: 'parse_error', raw: line };
  const type = str(parsed['type']);
  const subtype = str(parsed['subtype']);

  switch (type) {
    case 'system':
      if (subtype === 'init') {
        return {
          kind: 'init',
          sessionId: str(parsed['session_id']),
          model: str(parsed['model']),
          raw: parsed,
        };
      }
      if (subtype === 'command_lifecycle') {
        return parseCommandLifecycle(parsed);
      }
      if (subtype === 'compact_boundary') {
        return { kind: 'compact_boundary', raw: parsed };
      }
      return { kind: 'other', type, subtype, raw: parsed };
    case 'command_lifecycle':
      // The resident CLI emits `command_lifecycle` as a top-level `type`
      // ({"type":"command_lifecycle",...}); the `system`-subtype shape above
      // is kept for backward compatibility with older streams and fixtures.
      return parseCommandLifecycle(parsed);
    case 'assistant':
      return {
        kind: 'assistant',
        text: assistantText(parsed['message']),
        sessionId: str(parsed['session_id']),
        raw: parsed,
      };
    case 'stream_event':
      return { kind: 'stream_event', raw: parsed };
    case 'user':
      return { kind: 'user', raw: parsed };
    case 'result':
      return {
        kind: 'result',
        uuid: str(parsed['uuid']),
        outcome: parseResult(parsed),
        raw: parsed,
      };
    case 'control_request': {
      const request = parsed['request'];
      return {
        kind: 'control_request',
        requestId: str(parsed['request_id']),
        subtype: isObject(request) ? str(request['subtype']) : null,
        raw: parsed,
      };
    }
    case 'control_response': {
      const response = parsed['response'];
      if (isObject(response)) {
        const inner = response['response'];
        return {
          kind: 'control_response',
          requestId: str(response['request_id']),
          ok: response['subtype'] === 'success',
          response: isObject(inner) ? inner : null,
          error: str(response['error']),
          raw: parsed,
        };
      }
      return {
        kind: 'control_response',
        requestId: null,
        ok: false,
        response: null,
        error: null,
        raw: parsed,
      };
    }
    default:
      return { kind: 'other', type, subtype, raw: parsed };
  }
}

/**
 * Parse a `command_lifecycle` envelope. The resident CLI emits it as a
 * top-level `type`; older streams emit it as a `system` subtype. Both shapes
 * carry the same `command_uuid`/`state` fields.
 */
function parseCommandLifecycle(parsed: Record<string, unknown>): ParsedLine {
  const state = str(parsed['state']);
  return {
    kind: 'command_lifecycle',
    commandUuid: str(parsed['command_uuid']),
    state:
      state === 'queued' ||
      state === 'started' ||
      state === 'completed' ||
      state === 'cancelled' ||
      state === 'discarded' ||
      state === 'refused'
        ? state
        : null,
    raw: parsed,
  };
}

// ─── Outbound message builders (stdin) ──────────────────────────────────────

/**
 * The provenance fields an inbound user message may carry.
 *
 * Both are documented members of the CLI's `SDKUserMessage`:
 *
 *  - `origin` names where the message came from. `{ kind: 'human' }` is what a
 *    person typed; the CLI checks it where a prompt must be human-typed rather
 *    than machine-supplied.
 *  - `isSynthetic` marks text the user did not write.
 *
 * `client_composed` is a third documented field this package does not set: it
 * is documented to skip the whole turn-start attachment pass (nested
 * `CLAUDE.md` and rules, skill and tool listings, reminders), not merely
 * mention expansion. See `submissionOrigin` in `runtime.ts`.
 *
 * The other documented `origin` kinds describe deliveries the CLI assigns
 * itself; setting one is documented as ignored or downgraded, so this package
 * sets none of them.
 */
export interface SubmissionEnvelope {
  readonly origin?: { readonly kind: 'human' };
  readonly isSynthetic?: true;
}

/**
 * One user turn as a stream-json `user` message line (no trailing newline).
 *
 * `envelope` states what the message is. It is not a delivery instruction: the
 * CLI reads stdin input mid-turn either way and this runtime never asks it to
 * interrupt.
 */
export function buildUserMessage(
  text: string,
  commandUuid?: string,
  envelope?: SubmissionEnvelope,
): string {
  const wire: Record<string, unknown> = {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
  };
  if (commandUuid !== undefined) wire['uuid'] = commandUuid;
  if (envelope?.origin !== undefined) wire['origin'] = envelope.origin;
  if (envelope?.isSynthetic === true) wire['isSynthetic'] = true;
  return JSON.stringify(wire);
}

/** Enable Claude Code Remote Control via a stream-json control request. */
export function buildRemoteControlEnable(requestId: string): string {
  return JSON.stringify({
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'remote_control', enabled: true },
  });
}

/**
 * Interrupt the running turn, leaving commands queued behind it to run.
 *
 * Cancelling them is available — the CLI honours `cancel_queued` under the
 * `interrupt_cancel_queued_v1` capability — and deliberately not used: a
 * `/stop` ends the turn the conversation is watching, and the messages someone
 * already sent are not that turn.
 */
export function buildInterruptRequest(
  requestId: string,
  reason: string,
): string {
  return JSON.stringify({
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'interrupt', reason },
  });
}

/**
 * Reject an unsupported control request (for example an unexpected
 * `can_use_tool` permission callback). Dreamux launches Claude Code with
 * `--dangerously-skip-permissions` and does not auto-approve permission
 * prompts in protocol code; failing fast prevents the CLI from hanging on an
 * unanswered control request.
 */
export function buildControlError(requestId: string, error: string): string {
  return JSON.stringify({
    type: 'control_response',
    response: {
      subtype: 'error',
      request_id: requestId,
      error,
    },
  });
}

/** Acknowledge any other control request with a bare success so the CLI proceeds. */
export function buildControlAck(requestId: string): string {
  return JSON.stringify({
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response: {} },
  });
}

// ─── Turn aggregation ───────────────────────────────────────────────────────

/**
 * Accumulates native-turn envelopes across a resident session. Feed each
 * `ParsedLine`; `done` becomes true when a result arrives, and `outcome()`
 * reads it without consuming it. Use `takeOutcome()` at a result boundary
 * or `discard()` on cancellation to clear turn content for reuse while
 * retaining the session identity.
 *
 * The final text prefers the `result.result` (the CLI's own canonical answer)
 * and falls back to the latest `assistant` snapshot — so a turn that ends
 * tool-only or whose result text is empty still surfaces whatever the model
 * last said.
 */
export class TurnAggregator {
  private lastAssistantText = '';
  private contextTokens: number | null = null;
  private result: ResultEnvelope | null = null;
  private initSessionId: string | null = null;

  /** Returns `true` once the terminal `result` has been seen. */
  get done(): boolean {
    return this.result !== null;
  }

  /** The session id from `init` (or the result), once known. */
  get sessionId(): string | null {
    return this.result?.sessionId ?? this.initSessionId;
  }

  accept(line: ParsedLine): void {
    switch (line.kind) {
      case 'init':
        if (line.sessionId !== null) this.initSessionId = line.sessionId;
        break;
      case 'assistant':
        if (line.text.length > 0) this.lastAssistantText = line.text;
        if (line.raw['parent_tool_use_id'] == null)
          this.contextTokens = mainContextTokens(line.raw);
        break;
      case 'result':
        this.result = line.outcome;
        break;
      default:
        break;
    }
  }

  outcome(): TurnOutcome | null {
    const r = this.result;
    if (r === null) return null;
    const text =
      r.text !== null && r.text.length > 0
        ? r.text
        : r.isError
          ? ''
          : this.lastAssistantText;
    return {
      isError: r.isError,
      text,
      sessionId: r.sessionId ?? this.initSessionId,
      subtype: r.subtype,
      terminalReason: r.terminalReason,
      errors: r.errors,
      hasStructuredOutput: r.hasStructuredOutput,
      ...(r.tokenUsage === undefined
        ? {}
        : { tokenUsage: r.tokenUsage, contextTokens: this.contextTokens }),
    };
  }

  /** Consume one native result boundary while retaining the session identity. */
  takeOutcome(): TurnOutcome | null {
    const outcome = this.outcome();
    if (outcome === null) return null;
    this.discard();
    return outcome;
  }

  /** Discard accumulated native-turn content, retaining the session identity. */
  discard(): void {
    this.result = null;
    this.lastAssistantText = '';
    this.contextTokens = null;
  }
}
