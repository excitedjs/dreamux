import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FeishuInboundEvent } from '@excitedjs/feishu-transport';

import {
  DEFAULT_UNMENTIONED_COOLDOWN_MS,
  DEFAULT_UNMENTIONED_DEBOUNCE_MS,
  DEFAULT_UNMENTIONED_MAX_CHARS,
  DEFAULT_UNMENTIONED_MAX_WAIT_MS,
  FeishuUnmentionedGroupBatcher,
  formatBatchedMessageBlock,
  renderCappedBatchBlocks,
  type UnmentionedBatch,
  type UnmentionedFlushHandle,
} from '../src/inbound/unmentioned-batcher.js';
import { chatTarget, topicTarget } from '../src/routing/target.js';

function msg(
  id: string,
  text: string,
  chatId = 'oc_group',
  threadId?: string,
): FeishuInboundEvent {
  return {
    messageId: id,
    chatId,
    chatType: 'group',
    ...(threadId !== undefined ? { threadId } : {}),
    senderId: 'ou_human',
    senderType: 'user',
    senderName: 'Alice',
    messageType: 'text',
    rawContent: JSON.stringify({ text }),
    text,
    resources: [],
    mentions: [],
    createTime: '1',
    raw: {},
  };
}

describe('FeishuUnmentionedGroupBatcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('merges rapid bursts within the 5s debounce window into one flush', () => {
    const flushes: UnmentionedBatch[] = [];
    const batcher = new FeishuUnmentionedGroupBatcher({
      onFlush: (b) => {
        flushes.push(b);
      },
    });
    const target = chatTarget('oc_group', 'group');

    batcher.enqueue(target, 'team-a', msg('om_1', 'first'));
    vi.advanceTimersByTime(3_000);
    batcher.enqueue(target, 'team-a', msg('om_2', 'second'));
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS - 1);
    expect(flushes).toHaveLength(0);

    vi.advanceTimersByTime(1);
    expect(flushes).toHaveLength(1);
    expect(flushes[0]!.events.map((e) => e.messageId)).toEqual([
      'om_1',
      'om_2',
    ]);
    expect(flushes[0]!.omittedCount).toBe(0);
    batcher.close();
  });

  it('flushes at the 15s max-wait ceiling even under steady chatter', () => {
    const flushes: UnmentionedBatch[] = [];
    const batcher = new FeishuUnmentionedGroupBatcher({
      onFlush: (b) => {
        flushes.push(b);
      },
    });
    const target = chatTarget('oc_group', 'group');

    for (let i = 0; i < 4; i += 1) {
      batcher.enqueue(target, 'team-a', msg(`om_${i}`, `line ${i}`));
      if (i < 3) vi.advanceTimersByTime(4_000);
    }
    // 12s elapsed; next message arrived at 12s, maxWait is 15s (3s remaining).
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_MAX_WAIT_MS - 12_000);
    expect(flushes).toHaveLength(1);
    expect(flushes[0]!.events).toHaveLength(4);
    batcher.close();
  });

  it('enforces the 60s default cooldown and respects a custom cooldown override', () => {
    const flushes: UnmentionedBatch[] = [];
    const batcher = new FeishuUnmentionedGroupBatcher({
      onFlush: (b) => {
        flushes.push(b);
      },
    });
    const target = chatTarget('oc_group', 'group');

    batcher.enqueue(target, 'team-a', msg('om_1', 'first'));
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(flushes).toHaveLength(1);

    // Next message arrives 1s after flush; must wait for full 60s cooldown.
    vi.advanceTimersByTime(1_000);
    batcher.enqueue(target, 'team-a', msg('om_2', 'during cooldown'));
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_COOLDOWN_MS - 2_000);
    expect(flushes).toHaveLength(1);

    vi.advanceTimersByTime(1_000);
    expect(flushes).toHaveLength(2);
    expect(flushes[1]!.events.map((e) => e.messageId)).toEqual(['om_2']);
    batcher.close();

    // Custom 0ms cooldown disables cooldown wait while preserving debounce.
    const fastFlushes: UnmentionedBatch[] = [];
    const fast = new FeishuUnmentionedGroupBatcher({
      cooldownMs: 0,
      onFlush: (b) => {
        fastFlushes.push(b);
      },
    });
    fast.enqueue(target, 'team-a', msg('om_a', 'a'));
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    fast.enqueue(target, 'team-a', msg('om_b', 'b'));
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(fastFlushes).toHaveLength(2);
    fast.close();
  });

  it('caps messages and chars, keeping the most recent and counting omitted messages', () => {
    const flushes: UnmentionedBatch[] = [];
    const batcher = new FeishuUnmentionedGroupBatcher({
      maxMessages: 3,
      maxChars: 80,
      onFlush: (b) => {
        flushes.push(b);
      },
    });
    const target = chatTarget('oc_group', 'group');

    for (let i = 1; i <= 5; i += 1) {
      batcher.enqueue(target, 'team-a', msg(`om_${i}`, `msg-${i}`));
    }
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(flushes).toHaveLength(1);
    expect(flushes[0]!.events.map((e) => e.messageId)).toEqual([
      'om_3',
      'om_4',
      'om_5',
    ]);
    expect(flushes[0]!.omittedCount).toBe(2);

    // Char overflow drops oldest while always retaining at least the latest message.
    const charFlushes: UnmentionedBatch[] = [];
    const charBatcher = new FeishuUnmentionedGroupBatcher({
      maxMessages: 20,
      maxChars: 50,
      onFlush: (b) => {
        charFlushes.push(b);
      },
    });
    charBatcher.enqueue(target, 'team-a', msg('om_c1', 'a'.repeat(30)));
    charBatcher.enqueue(target, 'team-a', msg('om_c2', 'b'.repeat(30)));
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(charFlushes).toHaveLength(1);
    expect(charFlushes[0]!.events.map((e) => e.messageId)).toEqual(['om_c2']);
    expect(charFlushes[0]!.omittedCount).toBe(1);
    batcher.close();
    charBatcher.close();
  });

  it('isolates separate groups and separate topics within the same group', () => {
    const flushes: UnmentionedBatch[] = [];
    const batcher = new FeishuUnmentionedGroupBatcher({
      onFlush: (b) => {
        flushes.push(b);
      },
    });

    batcher.enqueue(
      topicTarget('oc_group', 'omt_1'),
      'team-a',
      msg('om_t1', 'topic 1', 'oc_group', 'omt_1'),
    );
    batcher.enqueue(
      topicTarget('oc_group', 'omt_2'),
      'team-a',
      msg('om_t2', 'topic 2', 'oc_group', 'omt_2'),
    );
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(flushes).toHaveLength(2);
    expect(flushes.map((f) => f.target)).toEqual([
      topicTarget('oc_group', 'omt_1'),
      topicTarget('oc_group', 'omt_2'),
    ]);
    batcher.close();
  });

  it('drain cancels pending timer and returns buffered messages synchronously; close drops everything', () => {
    const flushes: UnmentionedBatch[] = [];
    const batcher = new FeishuUnmentionedGroupBatcher({
      onFlush: (b) => {
        flushes.push(b);
      },
    });
    const target = chatTarget('oc_group', 'group');

    batcher.enqueue(target, 'team-a', msg('om_1', 'buffered'));
    const drained = batcher.drain(target);
    expect(drained?.events.map((e) => e.messageId)).toEqual(['om_1']);
    expect(drained?.omittedCount).toBe(0);
    expect(batcher.drain(target)).toBeNull();

    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_COOLDOWN_MS);
    expect(flushes).toHaveLength(0);

    batcher.enqueue(target, 'team-a', msg('om_2', 'dropped on close'));
    batcher.close();
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_COOLDOWN_MS);
    expect(flushes).toHaveLength(0);
  });

  it('keeps maps clean on ordinary drain, prunes expired cooldowns, and invalidates in-flight flushes on clearChat', async () => {
    const handles: UnmentionedFlushHandle[] = [];
    let releaseFlush!: () => void;
    const batcher = new FeishuUnmentionedGroupBatcher({
      cooldownMs: 10_000,
      onFlush: (_batch, handle) => {
        handles.push(handle);
        return new Promise<void>((resolve) => {
          releaseFlush = resolve;
        });
      },
    });

    // Ordinary @-mention drain with no pending bucket writes zero map entries.
    expect(batcher.drain(topicTarget('oc_ordinary', 'omt_1'))).toBeNull();
    expect(batcher.drain(topicTarget('oc_ordinary', 'omt_2'))).toBeNull();
    expect(batcher.trackedCounts()).toEqual({
      buckets: 0,
      inFlight: 0,
      lastFlushedAt: 0,
    });

    // Enqueue and fire a topic batch in oc_a, plus a buffered batch in oc_b.
    const topicA = topicTarget('oc_a', 'omt_a');
    const groupB = chatTarget('oc_b', 'group');
    batcher.enqueue(topicA, 'team-a', msg('om_a1', 'hello a', 'oc_a', 'omt_a'));
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(handles).toHaveLength(1);
    expect(handles[0]!.isValid()).toBe(true);
    expect(batcher.trackedCounts().inFlight).toBe(1);

    batcher.enqueue(groupB, 'team-b', msg('om_b1', 'hello b', 'oc_b'));

    // clearChat('oc_a') matches target.chatId (not raw prefix!) and invalidates in-flight flush + cooldown for oc_a only.
    batcher.clearChat('oc_a');
    expect(handles[0]!.isValid()).toBe(false);
    expect(batcher.trackedCounts().lastFlushedAt).toBe(0);
    expect(batcher.trackedCounts().buckets).toBe(1);

    releaseFlush();
    await batcher.waitForInFlight(topicA);
    expect(batcher.trackedCounts().inFlight).toBe(0);

    // Expired lastFlushedAt entries are pruned on subsequent operations.
    batcher.drain(groupB);
    expect(batcher.trackedCounts().lastFlushedAt).toBe(1);
    vi.advanceTimersByTime(10_000);
    batcher.enqueue(
      chatTarget('oc_c', 'group'),
      'team-c',
      msg('om_c', 'c', 'oc_c'),
    );
    expect(batcher.trackedCounts().lastFlushedAt).toBe(0);
    batcher.close();
  });

  it('enforces maxChars as a hard rendered ceiling including omitted prefix, separators, and oversized single block', () => {
    const oversized = formatBatchedMessageBlock(
      { message_id: 'om_big', sender_id: 'ou_1' },
      '&amp;'.repeat(7_000),
    );
    expect(oversized.length).toBeGreaterThan(DEFAULT_UNMENTIONED_MAX_CHARS);
    const rendered = renderCappedBatchBlocks(
      [oversized, oversized],
      0,
      DEFAULT_UNMENTIONED_MAX_CHARS,
    );
    expect(rendered.keptCount).toBe(1);
    expect(rendered.text.length).toBeLessThanOrEqual(
      DEFAULT_UNMENTIONED_MAX_CHARS,
    );
    expect(rendered.text).toContain('<omitted count="1" />');
    expect(rendered.text).toContain('…[truncated]');
    expect(rendered.text.endsWith('</message>')).toBe(true);
    // XML-safe truncation must never cut inside an `&amp;` entity before the marker.
    const beforeMarker = rendered.text.split('\n…[truncated]')[0]!;
    expect(beforeMarker).not.toMatch(/&[^;]*$/);
    expect(beforeMarker).not.toMatch(/<[^>]*$/);

    // Very small budget below omitted-prefix cost accurately reports keptCount === 0.
    const tiny = renderCappedBatchBlocks([oversized, oversized], 0, 15);
    expect(tiny.text.length).toBeLessThanOrEqual(15);
    expect(tiny.keptCount).toBe(0);

    // Tight budget where two blocks individually fit but prefix + separator would overflow.
    const a = formatBatchedMessageBlock({ message_id: '1' }, 'x'.repeat(20));
    const b = formatBatchedMessageBlock({ message_id: '2' }, 'y'.repeat(20));
    const tight = renderCappedBatchBlocks([a, b], 0, a.length + b.length);
    expect(tight.text.length).toBeLessThanOrEqual(a.length + b.length);
  });

  it('invalidates every chained in-flight flush on clearChat, not only the newest tail', async () => {
    const handles: UnmentionedFlushHandle[] = [];
    const executed: string[] = [];
    let releaseA!: () => void;
    const batcher = new FeishuUnmentionedGroupBatcher({
      cooldownMs: 0,
      onFlush: (batch, handle) => {
        handles.push(handle);
        const id = batch.events[0]!.messageId;
        if (id === 'om_a') {
          return new Promise<void>((resolve) => {
            releaseA = () => {
              if (handle.isValid()) executed.push(id);
              resolve();
            };
          });
        }
        if (handle.isValid()) executed.push(id);
        return Promise.resolve();
      },
    });
    const target = chatTarget('oc_chain', 'group');

    // Fire flight A and keep it blocked.
    batcher.enqueue(target, 'team-a', msg('om_a', 'first', 'oc_chain'));
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(handles).toHaveLength(1);
    expect(handles[0]!.isValid()).toBe(true);

    // Enqueue and fire flight B while A is still blocked -> B chains behind A.
    batcher.enqueue(target, 'team-a', msg('om_b', 'second', 'oc_chain'));
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(batcher.trackedCounts().inFlight).toBe(2);

    // clearChat must invalidate BOTH A (older head) and B (queued tail).
    batcher.clearChat('oc_chain');
    expect(handles[0]!.isValid()).toBe(false);

    releaseA();
    await batcher.waitForInFlight(target);
    expect(executed).toEqual([]);
    expect(batcher.trackedCounts().inFlight).toBe(0);
    batcher.close();
  });

  it('merges overlapping failed-mention restores in chronological arrival order and keeps newest on overflow', () => {
    const flushes: UnmentionedBatch[] = [];
    const batcher = new FeishuUnmentionedGroupBatcher({
      cooldownMs: 0,
      maxMessages: 2,
      onFlush: (b) => {
        flushes.push(b);
      },
    });
    const target = chatTarget('oc_restore_order', 'group');

    // Older U1 drained by M1, then newer U2 drained by M2.
    batcher.enqueue(
      target,
      'team-a',
      msg('om_u1', 'older-1', 'oc_restore_order'),
    );
    const d1 = batcher.drain(target)!;
    batcher.enqueue(
      target,
      'team-a',
      msg('om_u2', 'newer-2', 'oc_restore_order'),
    );
    const d2 = batcher.drain(target)!;

    // M1 restores D1 first, then M2 restores D2 later -> chronological order MUST remain [om_u1, om_u2].
    batcher.restore(target, d1);
    batcher.restore(target, d2);
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(flushes).toHaveLength(1);
    expect(flushes[0]!.events.map((e) => e.messageId)).toEqual([
      'om_u1',
      'om_u2',
    ]);

    // With maxMessages=1, reverse-order restore still drops oldest (om_u3) and keeps newest (om_u4).
    const capFlushes: UnmentionedBatch[] = [];
    const capBatcher = new FeishuUnmentionedGroupBatcher({
      cooldownMs: 0,
      maxMessages: 1,
      onFlush: (b) => {
        capFlushes.push(b);
      },
    });
    capBatcher.enqueue(
      target,
      'team-a',
      msg('om_u3', 'older-3', 'oc_restore_order'),
    );
    const d3 = capBatcher.drain(target)!;
    capBatcher.enqueue(
      target,
      'team-a',
      msg('om_u4', 'newer-4', 'oc_restore_order'),
    );
    const d4 = capBatcher.drain(target)!;
    capBatcher.restore(target, d3);
    capBatcher.restore(target, d4);
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(capFlushes).toHaveLength(1);
    expect(capFlushes[0]!.events.map((e) => e.messageId)).toEqual(['om_u4']);
    expect(capFlushes[0]!.omittedCount).toBe(1);

    batcher.close();
    capBatcher.close();
  });
});
