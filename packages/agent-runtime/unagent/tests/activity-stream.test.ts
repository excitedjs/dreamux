import { describe, expect, it } from 'vitest';
import { UnagentLiveActivity } from '../src/activity-live.js';

describe('UnagentLiveActivity streaming parity', () => {
  it('folds delta chunks into one grouped cumulative assistant.message', () => {
    const events: Array<Record<string, unknown>> = [];
    const activity = new UnagentLiveActivity((event) =>
      events.push(event as Record<string, unknown>),
    );
    activity.handleDelta({ turnId: 't1', text: 'Hello ' });
    activity.handleDelta({ turnId: 't1', text: 'world' });
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      kind: 'assistant.message',
      id: 'unagent-stream-t1',
      text: 'Hello ',
    });
    expect(events[1]).toMatchObject({
      id: 'unagent-stream-t1',
      text: 'Hello world',
    });
  });

  it('ignores empty or malformed deltas', () => {
    const events: unknown[] = [];
    const activity = new UnagentLiveActivity((event) => events.push(event));
    activity.handleDelta({ turnId: 't', text: '' });
    activity.handleDelta({ turnId: 7, text: 'x' });
    activity.handleDelta(null);
    expect(events).toHaveLength(0);
  });

  it('emits a context.compacted marker', () => {
    const events: Array<Record<string, unknown>> = [];
    const activity = new UnagentLiveActivity((event) =>
      events.push(event as Record<string, unknown>),
    );
    activity.handleCompact({ turnId: 't9' });
    expect(events[0]).toMatchObject({
      kind: 'context.compacted',
      id: 'unagent-compact-t9',
    });
  });

  it('coalesces the final message onto the stream id instead of a duplicate bubble', () => {
    const events: Array<Record<string, unknown>> = [];
    const activity = new UnagentLiveActivity((event) =>
      events.push(event as Record<string, unknown>),
    );
    activity.handleDelta({ turnId: 't', text: 'ab' });
    activity.onSessionEvent({
      type: 'model/message',
      turnId: 't',
      at: 1,
      partial: false,
      message: { text: 'abc' },
    });
    const messages = events.filter((e) => e['kind'] === 'assistant.message');
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({ id: 'unagent-stream-t', text: 'abc' });
    expect(messages.every((m) => m['id'] === 'unagent-stream-t')).toBe(true);
  });

  it('uses the monotonic message id when no deltas were streamed', () => {
    const events: Array<Record<string, unknown>> = [];
    const activity = new UnagentLiveActivity((event) =>
      events.push(event as Record<string, unknown>),
    );
    activity.onSessionEvent({
      type: 'model/message',
      turnId: 't2',
      at: 1,
      partial: false,
      message: { text: 'final' },
    });
    expect(events[0]).toMatchObject({
      kind: 'assistant.message',
      id: 'unagent-msg-1',
      text: 'final',
    });
  });
});
