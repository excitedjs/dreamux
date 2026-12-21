import { describe, expect, it } from 'vitest';
import { UnagentLiveActivity } from '../src/activity-live.js';

describe('UnagentLiveActivity completed-message projection', () => {
  const sink = () => {
    const events: Array<Record<string, unknown>> = [];
    const activity = new UnagentLiveActivity((event) =>
      events.push(event as Record<string, unknown>),
    );
    return { events, activity };
  };

  it('emits one assistant.message per completed model/message with a monotonic id', () => {
    const { events, activity } = sink();
    activity.onSessionEvent({
      type: 'model/message',
      turnId: 't1',
      at: 1,
      partial: false,
      message: { text: 'hello' },
    });
    expect(events).toEqual([
      expect.objectContaining({
        kind: 'assistant.message',
        id: 'unagent-msg-1',
        text: 'hello',
      }),
    ]);
  });

  it('mints distinct ids for successive model steps in one turn', () => {
    const { events, activity } = sink();
    for (const text of ['first answer', 'second answer']) {
      activity.onSessionEvent({
        type: 'model/message',
        turnId: 't1',
        at: 1,
        partial: false,
        message: { text },
      });
    }
    const messages = events.filter((e) => e['kind'] === 'assistant.message');
    expect(messages.map((m) => m['id'])).toEqual([
      'unagent-msg-1',
      'unagent-msg-2',
    ]);
    expect(messages.map((m) => m['text'])).toEqual([
      'first answer',
      'second answer',
    ]);
  });

  it('ignores partial and empty model messages', () => {
    const { events, activity } = sink();
    activity.onSessionEvent({
      type: 'model/message',
      turnId: 't',
      partial: true,
      message: { text: 'partial' },
    });
    activity.onSessionEvent({
      type: 'model/message',
      turnId: 't',
      partial: false,
      message: { text: '   ' },
    });
    expect(events).toHaveLength(0);
  });

  it('emits context.compacted only when progress.phase is done', () => {
    for (const phase of ['start', 'summarizing', 'skipped', 'failed']) {
      const { events, activity } = sink();
      activity.handleCompact({ turnId: 't9', progress: { phase, text: '' } });
      expect(events, phase).toHaveLength(0);
    }
    const { events, activity } = sink();
    activity.handleCompact({
      turnId: 't9',
      progress: { phase: 'done', text: 'compacted' },
    });
    expect(events[0]).toMatchObject({
      kind: 'context.compacted',
      id: 'unagent-compact-t9',
    });
  });

  it('ignores compact payloads without a done progress phase', () => {
    const { events, activity } = sink();
    activity.handleCompact({ turnId: 't9' });
    activity.handleCompact(null);
    expect(events).toHaveLength(0);
  });
});
