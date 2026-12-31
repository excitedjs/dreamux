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
        id: expect.stringMatching(/^unagent-[0-9a-f]{8}-msg-1$/),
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
    const ids = messages.map((m) => m['id']);
    expect(ids).toEqual([
      expect.stringMatching(/^unagent-[0-9a-f]{8}-msg-1$/),
      expect.stringMatching(/^unagent-[0-9a-f]{8}-msg-2$/),
    ]);
    expect(ids[0]).not.toBe(ids[1]);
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
      id: 't9',
    });
  });

  it('ignores compact payloads without a done progress phase', () => {
    const { events, activity } = sink();
    activity.handleCompact({ turnId: 't9' });
    activity.handleCompact(null);
    expect(events).toHaveLength(0);
  });

  it('allocates distinct fallback compaction IDs within an instance and disjoint message/compaction IDs across instances', () => {
    const first = sink();
    const second = sink();

    first.activity.onSessionEvent({
      type: 'model/message',
      turnId: 't1',
      at: 1,
      partial: false,
      message: { text: 'first' },
    });
    first.activity.handleCompact({ progress: { phase: 'done', text: '' } });
    first.activity.handleCompact({
      turnId: '',
      progress: { phase: 'done', text: '' },
    });

    second.activity.onSessionEvent({
      type: 'model/message',
      turnId: 't1',
      at: 1,
      partial: false,
      message: { text: 'second' },
    });
    second.activity.handleCompact({ progress: { phase: 'done', text: '' } });

    const firstMsgId = first.events.find(
      (e) => e['kind'] === 'assistant.message',
    )?.['id'];
    const secondMsgId = second.events.find(
      (e) => e['kind'] === 'assistant.message',
    )?.['id'];
    const firstCompactIds = first.events
      .filter((e) => e['kind'] === 'context.compacted')
      .map((e) => e['id']);
    const secondCompactId = second.events.find(
      (e) => e['kind'] === 'context.compacted',
    )?.['id'];

    expect(firstMsgId).toMatch(/^unagent-[0-9a-f]{8}-msg-1$/);
    expect(secondMsgId).toMatch(/^unagent-[0-9a-f]{8}-msg-1$/);
    expect(firstMsgId).not.toBe(secondMsgId);

    expect(firstCompactIds).toEqual([
      expect.stringMatching(/^unagent-[0-9a-f]{8}-compact-1$/),
      expect.stringMatching(/^unagent-[0-9a-f]{8}-compact-2$/),
    ]);
    expect(secondCompactId).toMatch(/^unagent-[0-9a-f]{8}-compact-1$/);
    expect(new Set([...firstCompactIds, secondCompactId]).size).toBe(3);
  });
});
