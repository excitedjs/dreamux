import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FeishuInboundEvent } from '@excitedjs/feishu-transport';

import {
  DEFAULT_UNMENTIONED_COOLDOWN_MS,
  DEFAULT_UNMENTIONED_DEBOUNCE_MS,
  DEFAULT_UNMENTIONED_MAX_WAIT_MS,
  FeishuUnmentionedGroupBatcher,
  type UnmentionedBatch,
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
      onFlush: (b) => flushes.push(b),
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
      onFlush: (b) => flushes.push(b),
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
      onFlush: (b) => flushes.push(b),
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
      onFlush: (b) => fastFlushes.push(b),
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
      onFlush: (b) => flushes.push(b),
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
      onFlush: (b) => charFlushes.push(b),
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
      onFlush: (b) => flushes.push(b),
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
      onFlush: (b) => flushes.push(b),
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
});
