import { isPlainObject } from '@excitedjs/dreamux-utils';

export interface StreamInitEvent {
  readonly kind: 'init';
  readonly conversationId: string | null;
}

export interface StreamResultEvent {
  readonly kind: 'result';
  readonly conversationId: string | null;
  readonly status: string | null;
  readonly finishedReason: string | null;
  readonly error: string | null;
  readonly hasStructuredOutput: boolean;
  readonly structuredOutputJson: string | null;
}

export type StreamEvent =
  | StreamInitEvent
  | StreamResultEvent
  | { readonly kind: 'other'; readonly event: string | null }
  | { readonly kind: 'parse_error'; readonly raw: string };

/** Incremental newline framer for NDJSON stdout chunks. */
export class LineBuffer {
  private buffer = '';

  push(chunk: string): string[] {
    this.buffer += chunk;
    const lines: string[] = [];
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const raw = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (line.length > 0) lines.push(line);
      newline = this.buffer.indexOf('\n');
    }
    return lines;
  }

  flush(): string | null {
    const rest = this.buffer.trim();
    this.buffer = '';
    return rest.length > 0 ? rest : null;
  }
}

/** Encode one user turn line for `agy --input-format stream-json`. */
export function encodeUserMessage(text: string): string {
  return `${JSON.stringify({ event: 'user', message: { content: text } })}\n`;
}

/**
 * Forward-tolerant parser for `agy --output-format stream-json` NDJSON lines.
 * Reads only the fields Dreamux consumes; unknown events become `other`.
 */
export function parseStreamEvent(line: string): StreamEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { kind: 'parse_error', raw: line };
  }
  if (!isPlainObject(parsed)) return { kind: 'parse_error', raw: line };
  const event = nonEmptyString(parsed['event']);
  if (event === 'init') {
    const payload = isPlainObject(parsed['init']) ? parsed['init'] : null;
    return {
      kind: 'init',
      conversationId:
        nonEmptyString(parsed['conversation_id']) ??
        nonEmptyString(payload?.['conversation_id']),
    };
  }
  if (event === 'result') {
    const payload = isPlainObject(parsed['result']) ? parsed['result'] : null;
    const hasStructuredOutput =
      payload !== null &&
      'structured_output' in payload &&
      payload['structured_output'] !== undefined;
    let structuredOutputJson: string | null = null;
    if (hasStructuredOutput) {
      try {
        structuredOutputJson = JSON.stringify(payload['structured_output']);
      } catch {
        structuredOutputJson = null;
      }
    }
    return {
      kind: 'result',
      conversationId:
        nonEmptyString(payload?.['conversation_id']) ??
        nonEmptyString(parsed['conversation_id']),
      status: nonEmptyString(payload?.['status']),
      finishedReason: nonEmptyString(payload?.['finished_reason']),
      error: nonEmptyString(payload?.['error']),
      hasStructuredOutput,
      structuredOutputJson,
    };
  }
  return { kind: 'other', event };
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}
