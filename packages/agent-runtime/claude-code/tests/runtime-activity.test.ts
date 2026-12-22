/** Native activity projection is independent of submitted requests. */
import { describe, expect, it } from 'vitest';
import {
  createNativeActivityState,
  endNativeTurn,
  handleProtocolEvent,
} from '../src/runtime-activity.js';
import type { ClaudeProtocolEvent, TurnOutcome } from '../src/types.js';
import type {
  AgentRuntimeEvent,
  RuntimeActivity,
} from '@excitedjs/dreamux-types';

type NativeTurnEnd = Extract<RuntimeActivity, { kind: 'turn.ended' }>;
function outcome(overrides: Partial<TurnOutcome> = {}): TurnOutcome {
  return {
    isError: false,
    terminalReason: null,
    text: 'answer',
    sessionId: 'session',
    subtype: 'success',
    errors: [],
    hasStructuredOutput: false,
    ...overrides,
  };
}
function makeHarness() {
  const activityEvents: RuntimeActivity[] = [];
  const nativeEnds: NativeTurnEnd[] = [];
  const events = (item: AgentRuntimeEvent): void => {
    if (item.kind === 'turn.result' || item.kind === 'session.title.changed')
      return;
    if (item.kind === 'turn.ended') nativeEnds.push(item);
    else activityEvents.push(item);
  };
  const activity = createNativeActivityState(events);
  return {
    activityEvents,
    nativeEnds,
    fire(event: ClaudeProtocolEvent) {
      handleProtocolEvent(event, {
        activity,
        events,
      });
    },
  };
}

function resultEvent(
  o: TurnOutcome,
  uuid = 'result-uuid',
): ClaudeProtocolEvent {
  return { kind: 'result', uuid, outcome: o };
}

function streamAssistantText(
  text: string,
  messageId = 'msg-1',
): ClaudeProtocolEvent {
  return {
    kind: 'stream',
    line: {
      kind: 'assistant',
      text,
      sessionId: 'thread-1',
      raw: {
        uuid: messageId,
        message: { id: 'api-message', content: [{ type: 'text', text }] },
      },
    },
  };
}

function streamToolUse(
  callId: string,
  name: string,
  input: Record<string, unknown>,
  messageId = 'msg-1',
): ClaudeProtocolEvent {
  return {
    kind: 'stream',
    line: {
      kind: 'assistant',
      text: '',
      sessionId: 'thread-1',
      raw: {
        uuid: messageId,
        message: {
          id: messageId,
          content: [{ type: 'tool_use', id: callId, name, input }],
        },
      },
    },
  };
}

function streamToolResult(
  callId: string,
  content: unknown,
  isError: boolean,
  messageId = 'msg-2',
): ClaudeProtocolEvent {
  return streamUserEnvelope(
    [{ type: 'tool_result', tool_use_id: callId, content, is_error: isError }],
    messageId,
  );
}

/**
 * A `user` envelope exactly as the CLI emits it on stdout: `role: user`, a
 * content array, and no flag saying who wrote it. The CLI puts its own tool
 * results here, and beside them the context it injects into its conversation —
 * a loaded skill body, hook output — as plain text blocks.
 */
function streamUserEnvelope(
  content: unknown[],
  messageId = 'msg-2',
): ClaudeProtocolEvent {
  return {
    kind: 'stream',
    line: {
      kind: 'user',
      raw: {
        type: 'user',
        uuid: messageId,
        message: { id: messageId, role: 'user', content },
      },
    },
  };
}

describe('handleProtocolEvent live activity', () => {
  it('reports compaction without text or metadata, never the summary the CLI wrote', () => {
    const h = makeHarness();
    h.fire({
      kind: 'stream',
      line: {
        kind: 'compact_boundary',
        raw: {
          uuid: 'compact-uuid',
          type: 'system',
          subtype: 'compact_boundary',
          compact_metadata: {
            trigger: 'auto',
            pre_tokens: 14950,
            post_tokens: 1789,
          },
        },
      },
    });
    // The summary rides right behind the boundary as a synthetic `user`
    // envelope whose content is one string, not a block array.
    h.fire({
      kind: 'stream',
      line: {
        kind: 'user',
        raw: {
          type: 'user',
          isSynthetic: true,
          isReplay: true,
          message: {
            role: 'user',
            content:
              'This session is being continued from a previous conversation that ran out of context.',
          },
        },
      },
    });
    expect(h.activityEvents).toEqual([
      {
        kind: 'context.compacted',
        occurredAt: expect.any(Number),
        id: 'compact-uuid',
      },
    ]);
  });

  it('emits an assistant.message activity for streamed text, addressed to no submission at all', () => {
    const h = makeHarness();
    h.fire(streamAssistantText('hello there'));
    expect(h.activityEvents).toHaveLength(1);
    expect(h.activityEvents[0]!).toEqual({
      kind: 'assistant.message',
      occurredAt: expect.any(Number),
      id: 'msg-1',
      text: 'hello there',
    });
    // The seam carries no submission: Claude folds any number of commands
    // into one native turn, so the agent is the only honest subject.
    expect(h.activityEvents[0]!).not.toHaveProperty('submission');
  });

  it('emits a started tool.call, then correlates its result by tool_use_id into a completed tool.call', () => {
    const h = makeHarness();
    h.fire(streamToolUse('call-1', 'Read', { file_path: '/tmp/x' }));
    h.fire(streamToolResult('call-1', 'file contents', false));
    expect(h.activityEvents).toEqual(
      ['started', 'completed'].map((status) => ({
        kind: 'tool.call',
        occurredAt: expect.any(Number),
        id: 'call-1',
        toolName: 'Read',
        action: 'read',
        summary: '/tmp/x',
        invocation: null,
        items: ['/tmp/x'],
        status,
        arguments: { file_path: '/tmp/x' },
        result: status === 'completed' ? 'file contents' : null,
        error: null,
      })),
    );
  });

  it('carries the display facts derived from the tool input on both the started and the result activity', () => {
    const h = makeHarness();
    h.fire(
      streamToolUse('call-1', 'Bash', {
        command: 'git status --short',
        description: 'Show working tree status',
      }),
    );
    h.fire(streamToolResult('call-1', 'M src/a.ts', false));
    expect(h.activityEvents).toHaveLength(2);
    for (const activity of h.activityEvents) {
      expect(activity).toMatchObject({
        kind: 'tool.call',
        toolName: 'Bash',
        action: 'run',
        summary: 'Show working tree status',
        invocation: 'git status --short',
      });
    }
  });

  it('marks a tool_result carrying is_error as a failed tool.call and surfaces a display error', () => {
    const h = makeHarness();
    h.fire(streamToolUse('call-1', 'Bash', { command: 'false' }));
    h.fire(streamToolResult('call-1', 'command failed', true));
    const finalActivity = h.activityEvents.at(-1)!;
    expect(finalActivity).toMatchObject({
      kind: 'tool.call',
      status: 'failed',
      action: 'run',
      error: 'command failed',
    });
  });

  it('emits live activity that no started command could have owned', () => {
    const h = makeHarness();
    // Neither command has been reported started, so the old seam had no
    // submission to attribute this to and dropped it. The agent produced it,
    // and the agent is who the display is keyed on.
    h.fire(streamAssistantText('unattributable text'));
    expect(h.activityEvents).toHaveLength(1);
    expect(h.activityEvents[0]!).toMatchObject({
      kind: 'assistant.message',
      text: 'unattributable text',
    });
  });

  it('shows nothing for text in a user envelope: a loaded skill body is neither the agent nor the operator', () => {
    const h = makeHarness();
    h.fire(streamToolUse('call-1', 'Skill', { skill: 'team-workflow' }));
    h.fire(streamToolResult('call-1', 'Launching skill: team-workflow', false));
    // Observed on the wire (Claude Code 2.1.259): right after the Skill tool's
    // result the CLI emits a `user` envelope whose only content is a text
    // block carrying the entire SKILL.md. The old mapping read the block
    // type alone and put that on the card as the agent's own words.
    h.fire(
      streamUserEnvelope(
        [
          {
            type: 'text',
            text: 'Base directory for this skill: ~/.claude/skills/team-workflow\n\n# Team Workflow\n...',
          },
        ],
        'msg-3',
      ),
    );
    expect(h.activityEvents.map((activity) => activity.kind)).toEqual([
      'tool.call',
      'tool.call',
    ]);
    expect(h.activityEvents[1]!).toMatchObject({
      kind: 'tool.call',
      id: 'call-1',
      status: 'completed',
      result: 'Launching skill: team-workflow',
    });
  });

  it('still correlates a tool_result that shares its user envelope with injected text', () => {
    const h = makeHarness();
    h.fire(streamToolUse('call-1', 'Read', { file_path: 'x' }));
    h.fire(
      streamUserEnvelope([
        {
          type: 'tool_result',
          tool_use_id: 'call-1',
          content: 'file contents',
          is_error: false,
        },
        {
          type: 'text',
          text: '<system-reminder>injected context</system-reminder>',
        },
      ]),
    );
    expect(h.activityEvents).toHaveLength(2);
    expect(h.activityEvents[1]!).toMatchObject({
      kind: 'tool.call',
      id: 'call-1',
      status: 'completed',
      result: 'file contents',
    });
    expect(
      h.activityEvents.some(
        (activity) => activity.kind === 'assistant.message',
      ),
    ).toBe(false);
  });

  it("reports none of a subagent's envelopes, and keeps the main agent's own Agent call", () => {
    const h = makeHarness();
    // Observed on the wire (Claude Code 2.1.272): every envelope a subagent
    // produces carries the spawning Agent call's id in `parent_tool_use_id`,
    // and a background subagent's text arrives too, after the main result.
    const subagent = (
      kind: 'assistant' | 'user',
      content: unknown[],
    ): ClaudeProtocolEvent => {
      const raw = {
        type: kind,
        parent_tool_use_id: 'agent-call',
        message: { role: kind, content },
      };
      return {
        kind: 'stream',
        line:
          kind === 'assistant'
            ? { kind, text: '', sessionId: 'thread-1', raw }
            : { kind, raw },
      };
    };
    h.fire(
      streamToolUse('agent-call', 'Agent', {
        description: 'Run the probe',
        prompt: 'echo probe',
      }),
    );
    h.fire(subagent('user', [{ type: 'text', text: 'echo probe' }]));
    h.fire(
      subagent('assistant', [
        {
          type: 'tool_use',
          id: 'sub-call',
          name: 'Bash',
          input: { command: 'echo probe' },
        },
      ]),
    );
    h.fire(
      subagent('user', [
        {
          type: 'tool_result',
          tool_use_id: 'sub-call',
          content: 'probe',
          is_error: false,
        },
      ]),
    );
    h.fire(subagent('assistant', [{ type: 'text', text: 'ok' }]));
    h.fire(streamToolResult('agent-call', 'ok', false, 'msg-main'));
    expect(h.activityEvents).toEqual([
      expect.objectContaining({
        kind: 'tool.call',
        id: 'agent-call',
        toolName: 'Agent',
        status: 'started',
      }),
      expect.objectContaining({
        kind: 'tool.call',
        id: 'agent-call',
        toolName: 'Agent',
        status: 'completed',
        result: 'ok',
      }),
    ]);
  });
});

/**
 * One native turn, one ended fact.
 *
 * A native turn is one terminal `result`, however many Dreamux commands were
 * folded into it. A command submitted during native work can get a `result` of its
 * own, and each such boundary is its own native turn with its own end. The fact
 * carries a status and a timestamp and nothing else — no command uuid, no
 * submission, no turn id — because a folded turn has no single logical owner to
 * name.
 */
describe('handleProtocolEvent token usage', () => {
  it('emits the cumulative usage snapshot immediately before native end', () => {
    const events: RuntimeActivity[] = [];
    const eventSink = (fact: AgentRuntimeEvent): void => {
      if (fact.kind !== 'turn.result' && fact.kind !== 'session.title.changed')
        events.push(fact);
    };
    const value = outcome({
      tokenUsage: { inputTokens: 28_531, outputTokens: 69 },
      contextTokens: 14_500,
    });
    handleProtocolEvent(resultEvent(value), {
      activity: createNativeActivityState(eventSink),
      events: eventSink,
    });
    expect(events.map((fact) => fact.kind)).toEqual([
      'token.usage',
      'turn.ended',
    ]);
    expect(events[0]).toEqual({
      kind: 'token.usage',
      occurredAt: expect.any(Number),
      id: 'result-uuid',
      inputTokens: 28_531,
      outputTokens: 69,
      context: { usedTokens: 14_500, windowTokens: null },
    });
    expect(value.text).toBe('answer');
    endNativeTurn('interrupted', null, {
      activity: createNativeActivityState(eventSink),
      events: eventSink,
    });
    expect(events.map((fact) => fact.kind)).toEqual([
      'token.usage',
      'turn.ended',
      'turn.ended',
    ]);
  });

  it('reports result usage with a null context', () => {
    const h = makeHarness();
    h.fire(
      resultEvent(
        outcome({
          tokenUsage: { inputTokens: 10, outputTokens: 5 },
          contextTokens: null,
        }),
      ),
    );
    expect(h.activityEvents[0]).toMatchObject({
      kind: 'token.usage',
      inputTokens: 10,
      outputTokens: 5,
      context: null,
    });
    expect(h.nativeEnds[0]).toMatchObject({
      status: 'completed',
      reason: null,
    });
  });

  it('emits a fresh snapshot on each result, carrying native cumulative counters', () => {
    const h = makeHarness();
    h.fire(
      resultEvent(
        outcome({
          tokenUsage: { inputTokens: 100, outputTokens: 5 },
          contextTokens: 50,
        }),
      ),
    );
    h.fire(
      resultEvent(
        outcome({
          tokenUsage: { inputTokens: 200, outputTokens: 10 },
          isError: true,
          errors: ['native failure'],
        }),
        'second-result-uuid',
      ),
    );
    expect(h.activityEvents).toMatchObject([
      {
        kind: 'token.usage',
        inputTokens: 100,
        outputTokens: 5,
        context: { usedTokens: 50, windowTokens: null },
      },
      {
        kind: 'token.usage',
        inputTokens: 200,
        outputTokens: 10,
        context: null,
      },
    ]);
    expect(h.nativeEnds.map((fact) => fact.status)).toEqual([
      'completed',
      'failed',
    ]);
    expect(h.nativeEnds[1]?.reason).toBe('native failure');
    const ids = h.activityEvents.map((fact) =>
      fact.kind === 'token.usage' ? fact.id : '',
    );
    expect(ids).toEqual(['result-uuid', 'second-result-uuid']);
  });

  it('keeps native interruption markers before usage and the interrupted end', () => {
    const events: RuntimeActivity[] = [];
    handleProtocolEvent(
      {
        kind: 'interrupted',
        uuid: 'result-uuid',
        outcome: outcome({
          isError: true,
          tokenUsage: { inputTokens: 100, outputTokens: 5 },
        }),
      },
      {
        activity: createNativeActivityState((fact) => {
          if (
            fact.kind !== 'turn.result' &&
            fact.kind !== 'session.title.changed'
          )
            events.push(fact);
        }),
        events: (fact) => {
          if (
            fact.kind === 'turn.result' ||
            fact.kind === 'session.title.changed'
          )
            return;
          events.push(fact);
        },
      },
    );
    expect(events).toEqual([
      {
        kind: 'turn.interrupted',
        occurredAt: expect.any(Number),
        id: 'result-uuid',
      },
      {
        kind: 'token.usage',
        occurredAt: expect.any(Number),
        id: 'result-uuid',
        inputTokens: 100,
        outputTokens: 5,
        context: null,
      },
      {
        kind: 'turn.ended',
        occurredAt: expect.any(Number),
        status: 'interrupted',
        reason: null,
      },
    ]);
  });

  it('forwards optional cache counters on token.usage when present', () => {
    const h = makeHarness();
    h.fire(
      resultEvent(
        outcome({
          tokenUsage: {
            inputTokens: 28_568,
            outputTokens: 69,
            cache: { cachedTokens: 22_000, cacheBaseTokens: 28_568 },
          },
          contextTokens: 14_500,
        }),
      ),
    );
    expect(h.activityEvents[0]).toEqual({
      kind: 'token.usage',
      occurredAt: expect.any(Number),
      id: 'result-uuid',
      inputTokens: 28_568,
      outputTokens: 69,
      context: { usedTokens: 14_500, windowTokens: null },
      cache: { cachedTokens: 22_000, cacheBaseTokens: 28_568 },
    });
  });

  it('emits no usage event when the native result has no metrics', () => {
    const h = makeHarness();
    h.fire(resultEvent(outcome()));
    expect(h.activityEvents).toEqual([]);
    expect(h.nativeEnds).toHaveLength(1);
  });
});

describe('handleProtocolEvent native turn end', () => {
  it.each(['result', 'interrupted'] as const)(
    'still ends a %s with no envelope uuid',
    (kind) => {
      const events: RuntimeActivity[] = [];
      const event = {
        kind,
        uuid: null,
        outcome: outcome({ tokenUsage: { inputTokens: 10, outputTokens: 5 } }),
        commandUuids: [],
      };
      handleProtocolEvent(event, {
        activity: createNativeActivityState((fact) => {
          if (
            fact.kind !== 'turn.result' &&
            fact.kind !== 'session.title.changed'
          )
            events.push(fact);
        }),
        events: (fact) => {
          if (
            fact.kind === 'turn.result' ||
            fact.kind === 'session.title.changed'
          )
            return;
          events.push(fact);
        },
      });
      expect(events).toEqual([
        {
          kind: 'turn.ended',
          occurredAt: expect.any(Number),
          status: kind === 'interrupted' ? 'interrupted' : 'completed',
          reason: null,
        },
      ]);
    },
  );

  it('reports a text-free interrupt marker before the end when no metrics are available', () => {
    const events: RuntimeActivity[] = [];
    handleProtocolEvent(
      { kind: 'interrupted', uuid: 'result-uuid', outcome: outcome() },
      {
        activity: createNativeActivityState((fact) => {
          if (
            fact.kind !== 'turn.result' &&
            fact.kind !== 'session.title.changed'
          )
            events.push(fact);
        }),
        events: (fact) => {
          if (
            fact.kind === 'turn.result' ||
            fact.kind === 'session.title.changed'
          )
            return;
          events.push(fact);
        },
      },
    );
    expect(events).toEqual([
      {
        kind: 'turn.interrupted',
        occurredAt: expect.any(Number),
        id: 'result-uuid',
      },
      {
        kind: 'turn.ended',
        occurredAt: expect.any(Number),
        status: 'interrupted',
        reason: null,
      },
    ]);
  });

  it('emits exactly one ended fact for one native result', () => {
    const h = makeHarness();
    h.fire(resultEvent(outcome({ text: 'one answer' })));

    expect(h.nativeEnds).toHaveLength(1);
    expect(h.nativeEnds[0]!.status).toBe('completed');
    // No logical membership: the fact names no command, submission, or turn.
    expect(Object.keys(h.nativeEnds[0]!).sort()).toEqual([
      'kind',
      'occurredAt',
      'reason',
      'status',
    ]);
  });

  it('emits nothing before the result, so an in-flight turn never looks finished', () => {
    const h = makeHarness();
    h.fire(streamAssistantText('still working'));
    h.fire(streamToolUse('call-1', 'Read', { file_path: '/tmp/x' }));

    expect(h.activityEvents.length).toBeGreaterThan(0);
    expect(h.nativeEnds).toHaveLength(0);
  });

  it('reports failed when the native result carries isError', () => {
    const h = makeHarness();
    h.fire(resultEvent(outcome({ isError: true, errors: ['boom'], text: '' })));

    expect(h.nativeEnds.map((end) => end.status)).toEqual(['failed']);
  });

  it('emits one end per consecutive result boundary', () => {
    const h = makeHarness();
    h.fire(resultEvent(outcome({ text: 'first answer' })));
    h.fire(resultEvent(outcome({ text: 'second answer' })));

    expect(h.nativeEnds.map((end) => end.status)).toEqual([
      'completed',
      'completed',
    ]);
  });

  it('reports a failed result after a completed one', () => {
    const h = makeHarness();
    h.fire(resultEvent(outcome({ text: 'first answer' })));
    h.fire(resultEvent(outcome({ isError: true, errors: ['boom'], text: '' })));

    expect(h.nativeEnds.map((end) => end.status)).toEqual([
      'completed',
      'failed',
    ]);
  });

  it('reports every consecutive terminal result', () => {
    const h = makeHarness();
    h.fire(resultEvent(outcome({ text: 'first' })));
    h.fire(resultEvent(outcome({ text: 'second' })));

    expect(h.nativeEnds.map((end) => end.status)).toEqual([
      'completed',
      'completed',
    ]);
  });
});
