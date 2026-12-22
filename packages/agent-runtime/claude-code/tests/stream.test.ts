/**
 * Unit tests for the pure Claude Code stream-json protocol model (issue #120).
 *
 * Synthetic envelope sequences only — hand-authored to the real wire shapes,
 * never captured from a live session — so no `claude` binary is needed.
 */

import { describe, expect, it } from 'vitest';

import {
  assistantText,
  buildControlAck,
  buildControlError,
  buildRemoteControlEnable,
  buildUserMessage,
  LineBuffer,
  parseLine,
  TurnAggregator,
} from '../src/stream.js';

describe('LineBuffer', () => {
  it('frames NDJSON across arbitrary chunk boundaries', () => {
    const buf = new LineBuffer();
    expect(buf.push('{"a":1}\n{"b')).toEqual(['{"a":1}']);
    expect(buf.push('":2}\n')).toEqual(['{"b":2}']);
  });

  it('drops blank lines and strips trailing CR', () => {
    const buf = new LineBuffer();
    expect(buf.push('one\r\n\n\ntwo\n')).toEqual(['one', 'two']);
  });

  it('flush returns a trailing partial line once, then nothing', () => {
    const buf = new LineBuffer();
    buf.push('partial');
    expect(buf.flush()).toBe('partial');
    expect(buf.flush()).toBeNull();
  });
});

describe('parseLine', () => {
  it('parses a system/init envelope', () => {
    const line = parseLine(
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 's1',
        model: 'claude-x',
      }),
    );
    expect(line).toMatchObject({
      kind: 'init',
      sessionId: 's1',
      model: 'claude-x',
    });
  });

  it('parses a system/compact_boundary envelope and leaves other system subtypes as other', () => {
    const boundary = parseLine(
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        compact_metadata: {
          trigger: 'auto',
          pre_tokens: 14950,
          post_tokens: 1789,
        },
      }),
    );
    expect(boundary.kind).toBe('compact_boundary');
    const status = parseLine(
      JSON.stringify({
        type: 'system',
        subtype: 'status',
        status: 'compacting',
      }),
    );
    expect(status).toMatchObject({
      kind: 'other',
      type: 'system',
      subtype: 'status',
    });
  });

  it('parses an assistant envelope, joining text blocks', () => {
    const line = parseLine(
      JSON.stringify({
        type: 'assistant',
        session_id: 's1',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hidden' },
            { type: 'text', text: 'Hello ' },
            { type: 'tool_use', name: 'Bash', input: {} },
            { type: 'text', text: 'world' },
          ],
        },
      }),
    );
    expect(line.kind).toBe('assistant');
    if (line.kind === 'assistant') {
      expect(line.text).toBe('Hello world');
      expect(line.sessionId).toBe('s1');
    }
  });

  it('parses a success result envelope', () => {
    const line = parseLine(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'final',
        session_id: 's1',
      }),
    );
    expect(line.kind).toBe('result');
    if (line.kind === 'result') {
      expect(line.outcome).toMatchObject({
        subtype: 'success',
        isError: false,
        text: 'final',
        sessionId: 's1',
      });
    }
  });

  it('prefers structured_output over result text in --json-schema mode', () => {
    const line = parseLine(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'unvalidated free text that must be ignored',
        structured_output: { answer: 4 },
        session_id: 's1',
      }),
    );
    expect(line.kind).toBe('result');
    if (line.kind === 'result') {
      expect(line.outcome.text).toBe('{"answer":4}');
      expect(line.outcome.hasStructuredOutput).toBe(true);
    }
  });

  it('serializes an explicit structured_output: null as JSON null', () => {
    const line = parseLine(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'fallback text that must not be used',
        structured_output: null,
        session_id: 's1',
      }),
    );
    expect(line.kind).toBe('result');
    if (line.kind === 'result') {
      expect(line.outcome.text).toBe('null');
      expect(line.outcome.hasStructuredOutput).toBe(true);
    }
  });

  it('falls back to result text when structured_output is absent', () => {
    const line = parseLine(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'plain text answer',
        session_id: 's1',
      }),
    );
    expect(line.kind).toBe('result');
    if (line.kind === 'result') {
      expect(line.outcome.text).toBe('plain text answer');
      expect(line.outcome.hasStructuredOutput).toBe(false);
    }
  });

  it('extracts user_message_uuid as the result attribution key', () => {
    // `result.user_message_uuid` echoes the client-supplied `uuid` of the
    // command it answers. It is the only key that tells the several results
    // of one steered turn apart (`result` carries no `command_uuid`, its own
    // `uuid` is server-generated, and `session_id` is shared session-wide).
    const line = parseLine(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'answer',
        session_id: 's1',
        uuid: 'server-generated',
        user_message_uuid: 'client-command-uuid',
      }),
    );
    if (line.kind === 'result') {
      expect(line.outcome.userMessageUuid).toBe('client-command-uuid');
      expect(line.uuid).toBe('server-generated');
    } else {
      throw new Error('expected result');
    }
  });

  it('nulls user_message_uuid when the build does not emit it', () => {
    const line = parseLine(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'answer',
        session_id: 's1',
      }),
    );
    if (line.kind === 'result') {
      expect(line.outcome.userMessageUuid).toBeNull();
    } else {
      throw new Error('expected result');
    }
  });

  it('treats any non-success result subtype as an error', () => {
    const line = parseLine(
      JSON.stringify({
        type: 'result',
        subtype: 'error_during_execution',
        session_id: 's1',
        errors: ['boom'],
      }),
    );
    if (line.kind === 'result') {
      expect(line.outcome.isError).toBe(true);
      expect(line.outcome.errors).toEqual(['boom']);
      expect(line.outcome.text).toBeNull();
    } else {
      throw new Error('expected result');
    }
  });

  it('preserves API failure on the native success arm when is_error is true', () => {
    const line = parseLine(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: true,
        terminal_reason: 'api_error',
        session_id: 's1',
        result: 'Authentication failed',
      }),
    );
    if (line.kind === 'result') {
      expect(line.outcome.isError).toBe(true);
      expect(line.outcome.terminalReason).toBe('api_error');
      expect(line.outcome.text).toBe('Authentication failed');
    } else {
      throw new Error('expected result');
    }
  });

  it('falls back to is_error when subtype is null', () => {
    const line = parseLine(
      JSON.stringify({
        type: 'result',
        is_error: true,
        session_id: 's1',
      }),
    );
    if (line.kind === 'result') {
      expect(line.outcome.isError).toBe(true);
    } else {
      throw new Error('expected result');
    }
  });

  it('falls back to errors.length > 0 when subtype is null', () => {
    const line = parseLine(
      JSON.stringify({
        type: 'result',
        session_id: 's1',
        errors: ['something went wrong'],
      }),
    );
    if (line.kind === 'result') {
      expect(line.outcome.isError).toBe(true);
    } else {
      throw new Error('expected result');
    }
  });

  it('parses a can_use_tool control_request', () => {
    const line = parseLine(
      JSON.stringify({
        type: 'control_request',
        request_id: 'r1',
        request: { subtype: 'can_use_tool', input: { command: 'ls' } },
      }),
    );
    expect(line).toMatchObject({
      kind: 'control_request',
      requestId: 'r1',
      subtype: 'can_use_tool',
    });
  });

  it('parses a control_response success', () => {
    const line = parseLine(
      JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'r1',
          response: { session_url: 'https://example.invalid/session/fake' },
        },
      }),
    );
    expect(line).toMatchObject({
      kind: 'control_response',
      requestId: 'r1',
      ok: true,
    });
    if (line.kind === 'control_response') {
      expect(line.response).toEqual({
        session_url: 'https://example.invalid/session/fake',
      });
    }
  });

  it('parses a top-level command_lifecycle envelope', () => {
    // The resident CLI emits `command_lifecycle` as a top-level `type`.
    const line = parseLine(
      JSON.stringify({
        type: 'command_lifecycle',
        command_uuid: 'c1',
        state: 'completed',
      }),
    );
    expect(line).toMatchObject({
      kind: 'command_lifecycle',
      commandUuid: 'c1',
      state: 'completed',
    });
  });

  it('parses a system-subtype command_lifecycle envelope (backward compatibility)', () => {
    // Older streams (and the test fixture) emit it as a `system` subtype.
    const line = parseLine(
      JSON.stringify({
        type: 'system',
        subtype: 'command_lifecycle',
        command_uuid: 'c2',
        state: 'started',
      }),
    );
    expect(line).toMatchObject({
      kind: 'command_lifecycle',
      commandUuid: 'c2',
      state: 'started',
    });
  });

  it('nulls an unrecognized command_lifecycle state', () => {
    const line = parseLine(
      JSON.stringify({
        type: 'command_lifecycle',
        command_uuid: 'c3',
        state: 'some-future-state',
      }),
    );
    if (line.kind === 'command_lifecycle') {
      expect(line.commandUuid).toBe('c3');
      expect(line.state).toBeNull();
    } else {
      throw new Error('expected command_lifecycle');
    }
  });

  it('classifies a user envelope as user, keeping the raw line for the display line', () => {
    const raw = {
      type: 'user',
      session_id: 's1',
      message: { role: 'user', content: [{ type: 'text', text: 'injected' }] },
    };
    expect(parseLine(JSON.stringify(raw))).toEqual({ kind: 'user', raw });
  });

  it('classifies unmodelled JSON as other and non-JSON as parse_error', () => {
    expect(
      parseLine(JSON.stringify({ type: 'future_event', event: {} })).kind,
    ).toBe('other');
    expect(parseLine('not json').kind).toBe('parse_error');
    expect(parseLine('[1,2,3]').kind).toBe('parse_error');
  });

  it('keeps native partial identity and indices for the live projection', () => {
    const raw = {
      type: 'stream_event',
      uuid: 'envelope',
      event: {
        type: 'content_block_delta',
        index: 7,
        delta: { type: 'thinking_delta', thinking: 'fragment' },
      },
      api_message_id: 'api-message',
    };
    expect(parseLine(JSON.stringify(raw))).toEqual({
      kind: 'stream_event',
      raw,
    });
  });
});

describe('TurnAggregator native usage', () => {
  function assistant(
    input: number,
    parentToolUseId: string | null = null,
  ): ReturnType<typeof parseLine> {
    return parseLine(
      JSON.stringify({
        type: 'assistant',
        parent_tool_use_id: parentToolUseId,
        message: {
          content: [],
          usage: {
            input_tokens: input,
            cache_read_input_tokens: 10_000,
            cache_creation_input_tokens: 4_000,
            output_tokens: 1,
          },
        },
      }),
    );
  }

  function result(modelUsage: unknown): ReturnType<typeof parseLine> {
    return parseLine(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'answer',
        modelUsage,
        usage: { input_tokens: 999_999, output_tokens: 999_999 },
      }),
    );
  }

  const models = {
    main: {
      inputTokens: 1_000,
      cacheReadInputTokens: 20_000,
      cacheCreationInputTokens: 4_000,
      outputTokens: 60,
    },
    other: {
      inputTokens: 568,
      cacheReadInputTokens: 2_000,
      cacheCreationInputTokens: 1_000,
      outputTokens: 9,
    },
  };

  it('uses the latest main context and sums only the current result model totals', () => {
    const agg = new TurnAggregator();
    agg.accept(assistant(4_000));
    agg.accept(assistant(500));
    agg.accept(assistant(50_000, 'sub-agent-call'));
    agg.accept(result(models));
    expect(agg.takeOutcome()).toMatchObject({
      text: 'answer',
      tokenUsage: {
        inputTokens: 28_568,
        outputTokens: 69,
        cache: { cachedTokens: 22_000, cacheBaseTokens: 28_568 },
      },
      contextTokens: 14_500,
    });
    expect(agg.outcome()).toBeNull();

    agg.accept(assistant(750));
    agg.accept(result({ main: { ...models.main, inputTokens: 10_000 } }));
    expect(agg.takeOutcome()).toMatchObject({
      tokenUsage: {
        inputTokens: 34_000,
        outputTokens: 60,
        cache: { cachedTokens: 20_000, cacheBaseTokens: 34_000 },
      },
      contextTokens: 14_750,
    });
    agg.accept(result(models));
    expect(agg.takeOutcome()?.contextTokens).toBeNull();
  });

  it('pairs cacheBaseTokens only from models reporting cacheReadInputTokens and omits cache when absent', () => {
    const agg = new TurnAggregator();
    agg.accept(
      result({
        cachedModel: {
          inputTokens: 200,
          cacheReadInputTokens: 700,
          cacheCreationInputTokens: 100,
          outputTokens: 40,
        },
        plainModel: {
          inputTokens: 5_000,
          outputTokens: 10,
        },
      }),
    );
    expect(agg.takeOutcome()?.tokenUsage).toEqual({
      inputTokens: 6_000,
      outputTokens: 50,
      cache: { cachedTokens: 700, cacheBaseTokens: 1_000 },
    });

    agg.accept(result({ plainModel: { inputTokens: 500, outputTokens: 20 } }));
    const plain = agg.takeOutcome()?.tokenUsage;
    expect(plain).toEqual({ inputTokens: 500, outputTokens: 20 });
    expect(plain !== undefined && 'cache' in plain).toBe(false);
  });

  it('discards context when native cancellation discards the pending turn', () => {
    const agg = new TurnAggregator();
    agg.accept(assistant(500));
    agg.discard();
    agg.accept(result(models));
    expect(agg.takeOutcome()).toMatchObject({
      tokenUsage: { inputTokens: 28_568, outputTokens: 69 },
      contextTokens: null,
    });
  });

  it('does not reuse context when the latest main message has no usage', () => {
    const agg = new TurnAggregator();
    agg.accept(assistant(500));
    agg.accept(
      parseLine(
        JSON.stringify({ type: 'assistant', message: { content: [] } }),
      ),
    );
    agg.accept(result(models));
    expect(agg.takeOutcome()?.contextTokens).toBeNull();
  });

  it.each([
    undefined,
    {},
    null,
    { main: { inputTokens: '100', outputTokens: 1 } },
  ])(
    'omits unavailable cumulative data rather than using per-turn usage: %j',
    (modelUsage) => {
      const agg = new TurnAggregator();
      agg.accept(assistant(500));
      agg.accept(result(modelUsage));
      expect(agg.takeOutcome()).not.toHaveProperty('tokenUsage');
    },
  );

  it('preserves zero counts and accepts absent cache fields', () => {
    const agg = new TurnAggregator();
    agg.accept(
      parseLine(
        JSON.stringify({
          type: 'assistant',
          message: { usage: { input_tokens: 0 } },
        }),
      ),
    );
    agg.accept(result({ main: { inputTokens: 0, outputTokens: 0 } }));
    expect(agg.takeOutcome()).toMatchObject({
      tokenUsage: { inputTokens: 0, outputTokens: 0 },
      contextTokens: 0,
    });
  });
});

describe('TurnAggregator', () => {
  it('aggregates init + assistant + result into an outcome', () => {
    const agg = new TurnAggregator();
    agg.accept(
      parseLine(
        JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }),
      ),
    );
    agg.accept(
      parseLine(
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'snapshot' }],
          },
        }),
      ),
    );
    expect(agg.done).toBe(false);
    agg.accept(
      parseLine(
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          result: 'final',
          session_id: 's1',
        }),
      ),
    );
    expect(agg.done).toBe(true);
    expect(agg.outcome()).toEqual({
      isError: false,
      terminalReason: null,
      text: 'final',
      sessionId: 's1',
      subtype: 'success',
      errors: [],
      hasStructuredOutput: false,
    });
  });

  it('falls back to the last assistant snapshot when result text is empty', () => {
    const agg = new TurnAggregator();
    agg.accept(
      parseLine(
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'the answer' }],
          },
        }),
      ),
    );
    agg.accept(
      parseLine(
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          session_id: 's1',
        }),
      ),
    );
    expect(agg.outcome()?.text).toBe('the answer');
  });

  it('uses the init session id when the result omits one', () => {
    const agg = new TurnAggregator();
    agg.accept(
      parseLine(
        JSON.stringify({
          type: 'system',
          subtype: 'init',
          session_id: 's-init',
        }),
      ),
    );
    agg.accept(
      parseLine(
        JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }),
      ),
    );
    expect(agg.outcome()?.sessionId).toBe('s-init');
  });

  it('leaves in-flight text intact when takeOutcome is called before a result', () => {
    const agg = new TurnAggregator();
    agg.accept(
      parseLine(
        JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'running answer' }] },
        }),
      ),
    );
    expect(agg.takeOutcome()).toBeNull();
    agg.accept(
      parseLine(
        JSON.stringify({ type: 'result', subtype: 'success', result: '' }),
      ),
    );
    expect(agg.takeOutcome()?.text).toBe('running answer');
    agg.accept(
      parseLine(
        JSON.stringify({ type: 'result', subtype: 'success', result: '' }),
      ),
    );
    expect(agg.takeOutcome()?.text).toBe('');
  });

  it('discards cancelled text without requiring a result or discarding session identity', () => {
    const agg = new TurnAggregator();
    agg.accept(
      parseLine(
        JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }),
      ),
    );
    agg.accept(
      parseLine(
        JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'cancelled answer' }] },
        }),
      ),
    );
    agg.discard();
    expect(agg.takeOutcome()).toBeNull();
    expect(agg.sessionId).toBe('s1');
    agg.accept(
      parseLine(
        JSON.stringify({ type: 'result', subtype: 'success', result: '' }),
      ),
    );
    expect(agg.takeOutcome()).toMatchObject({ text: '', sessionId: 's1' });
  });

  it('returns null outcome before the result lands', () => {
    const agg = new TurnAggregator();
    agg.accept(
      parseLine(
        JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }),
      ),
    );
    expect(agg.outcome()).toBeNull();
  });
});

describe('outbound builders', () => {
  it('buildUserMessage produces a stream-json user line', () => {
    expect(JSON.parse(buildUserMessage('hi'))).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    });
  });

  it('buildUserMessage omits isSynthetic by default', () => {
    const parsed = JSON.parse(buildUserMessage('hi'));
    expect('isSynthetic' in parsed).toBe(false);
  });

  it('buildUserMessage sends no delivery priority at all', () => {
    // The envelope carried a `priority` until it was deleted as a feature.
    expect('priority' in JSON.parse(buildUserMessage('hi'))).toBe(false);
  });

  it('buildUserMessage states a human origin when one is given', () => {
    const parsed = JSON.parse(
      buildUserMessage('hi', undefined, { origin: { kind: 'human' } }),
    );
    expect(parsed['origin']).toEqual({ kind: 'human' });
  });

  it('buildUserMessage states synthetic text when one is given', () => {
    const parsed = JSON.parse(
      buildUserMessage('hi', undefined, { isSynthetic: true }),
    );
    expect(parsed['isSynthetic']).toBe(true);
    // Documented shape for text the user did not write: no origin.
    expect('origin' in parsed).toBe(false);
  });

  it('buildUserMessage omits every provenance field when no envelope is given', () => {
    const parsed = JSON.parse(buildUserMessage('hi'));
    for (const field of ['origin', 'isSynthetic'])
      expect(field in parsed).toBe(false);
  });

  it('buildControlError emits a fail-fast error control_response', () => {
    const parsed = JSON.parse(
      buildControlError('r1', 'permission prompts unsupported'),
    );
    expect(parsed).toEqual({
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: 'r1',
        error: 'permission prompts unsupported',
      },
    });
  });

  it('buildControlAck acknowledges with a bare success', () => {
    expect(JSON.parse(buildControlAck('r2'))).toEqual({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'r2', response: {} },
    });
  });

  it('buildRemoteControlEnable requests Claude Code Remote Control', () => {
    expect(JSON.parse(buildRemoteControlEnable('rc-1'))).toEqual({
      type: 'control_request',
      request_id: 'rc-1',
      request: { subtype: 'remote_control', enabled: true },
    });
  });

  it('assistantText handles string content and ignores non-text blocks', () => {
    expect(assistantText({ content: 'plain' })).toBe('plain');
    expect(assistantText({ content: [{ type: 'tool_use' }] })).toBe('');
    expect(assistantText(null)).toBe('');
  });
});
