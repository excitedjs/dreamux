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

  it('supports per-target cooldown overrides shorter/longer than global default and when global cooldown is 0', () => {
    // Global cooldown is 60s; Group A overrides to 10s, Group B overrides to 120s, Group C overrides to 0ms.
    const flushes: UnmentionedBatch[] = [];
    const batcher = new FeishuUnmentionedGroupBatcher({
      cooldownMs: 60_000,
      onFlush: (batch) => {
        flushes.push(batch);
      },
    });
    const groupA = chatTarget('oc_cd_a', 'group');
    const groupB = chatTarget('oc_cd_b', 'group');
    const groupC = chatTarget('oc_cd_c', 'group');

    // First flush for all three after 5s debounce.
    batcher.enqueue(groupA, 'team-a', msg('om_a1', 'a1', 'oc_cd_a'), 10_000);
    batcher.enqueue(groupB, 'team-b', msg('om_b1', 'b1', 'oc_cd_b'), 120_000);
    batcher.enqueue(groupC, 'team-c', msg('om_c1', 'c1', 'oc_cd_c'), 0);
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(flushes).toHaveLength(3);

    // Enqueue second messages immediately at t=5s.
    batcher.enqueue(groupA, 'team-a', msg('om_a2', 'a2', 'oc_cd_a'), 10_000);
    batcher.enqueue(groupB, 'team-b', msg('om_b2', 'b2', 'oc_cd_b'), 120_000);
    batcher.enqueue(groupC, 'team-c', msg('om_c2', 'c2', 'oc_cd_c'), 0);

    // At +5s (t=10s): Group C (cooldown=0) flushes on debounce; A (10s) and B (120s) wait.
    vi.advanceTimersByTime(5_000);
    expect(flushes.map((f) => f.target.chatId)).toEqual([
      'oc_cd_a',
      'oc_cd_b',
      'oc_cd_c',
      'oc_cd_c',
    ]);

    // At +5s more (t=15s, 10s after Group A's first flush): Group A flushes.
    vi.advanceTimersByTime(5_000);
    expect(flushes.map((f) => f.target.chatId)).toEqual([
      'oc_cd_a',
      'oc_cd_b',
      'oc_cd_c',
      'oc_cd_c',
      'oc_cd_a',
    ]);

    // At +60s more (t=75s, past global 60s!): Group B (120s override) must NOT be pruned or flushed early.
    // Enqueueing another message in Group A triggers pruneExpiredFlushes(now), and a fresh message in
    // Group B at t=75s must STILL wait until t=125s (not flush at t=80s after 5s debounce)!
    vi.advanceTimersByTime(60_000);
    batcher.enqueue(groupA, 'team-a', msg('om_a3', 'a3', 'oc_cd_a'), 10_000);
    batcher.enqueue(groupB, 'team-b', msg('om_b3', 'b3', 'oc_cd_b'), 120_000);
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(flushes.filter((f) => f.target.chatId === 'oc_cd_b')).toHaveLength(
      1,
    );

    // At +45s more (t=125s, 120s after Group B's t=5s flush): Group B flushes [om_b2, om_b3]!
    vi.advanceTimersByTime(45_000);
    const groupBFlushes = flushes.filter((f) => f.target.chatId === 'oc_cd_b');
    expect(groupBFlushes).toHaveLength(2);
    expect(groupBFlushes[1]!.events.map((e) => e.messageId)).toEqual([
      'om_b2',
      'om_b3',
    ]);
    batcher.close();

    // Global cooldown = 0, but per-target override = 30s still enforces 30s cooldown (including across drain + restore).
    const zeroGlobalFlushes: UnmentionedBatch[] = [];
    const zeroGlobal = new FeishuUnmentionedGroupBatcher({
      cooldownMs: 0,
      onFlush: (batch) => {
        zeroGlobalFlushes.push(batch);
      },
    });
    const groupD = chatTarget('oc_cd_d', 'group');
    zeroGlobal.enqueue(groupD, 'team-d', msg('om_d1', 'd1', 'oc_cd_d'), 30_000);
    const drained = zeroGlobal.drain(groupD)!;
    expect(drained.cooldownMs).toBe(30_000);
    zeroGlobal.restore(groupD, drained);
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(zeroGlobalFlushes).toHaveLength(1);

    // Second message immediately after restore flush must wait 30s, not 5s!
    zeroGlobal.enqueue(groupD, 'team-d', msg('om_d2', 'd2', 'oc_cd_d'), 30_000);
    vi.advanceTimersByTime(29_999);
    expect(zeroGlobalFlushes).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(zeroGlobalFlushes).toHaveLength(2);

    // Failed drain after a real automatic flush MUST honor the original flush's cooldown deadline on restore!
    // Group E flushes U1 at t=5s with 120s cooldown (deadline t=125s); U2 arrives at t=6s and is drained,
    // then restored at t=66s -> U2 must NOT flush at t=71s, must wait until t=125s!
    const restoreCooldownFlushes: UnmentionedBatch[] = [];
    const restoreBatcher = new FeishuUnmentionedGroupBatcher({
      cooldownMs: 0,
      onFlush: (batch) => {
        restoreCooldownFlushes.push(batch);
      },
    });
    const groupE = chatTarget('oc_cd_e', 'group');
    restoreBatcher.enqueue(
      groupE,
      'team-e',
      msg('om_e1', 'e1', 'oc_cd_e'),
      120_000,
    );
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(restoreCooldownFlushes).toHaveLength(1);

    vi.advanceTimersByTime(1_000); // t=6s
    restoreBatcher.enqueue(
      groupE,
      'team-e',
      msg('om_e2', 'e2', 'oc_cd_e'),
      120_000,
    );
    const drainedAfterFlush = restoreBatcher.drain(groupE)!;
    expect(drainedAfterFlush.previousFlushAt).toBeDefined();

    vi.advanceTimersByTime(60_000); // t=66s
    restoreBatcher.restore(groupE, drainedAfterFlush);
    // At t=71s (5s after restore, only 66s after U1): must STILL wait!
    vi.advanceTimersByTime(5_000);
    expect(restoreCooldownFlushes).toHaveLength(1);
    // At t=124.999s: still waiting; at t=125s (120s after U1): flushes!
    vi.advanceTimersByTime(53_999);
    expect(restoreCooldownFlushes).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(restoreCooldownFlushes).toHaveLength(2);

    // Interleaved newer real flush: U1 flushes at t=5s (45s cooldown -> t=50s); U2 drained at t=6s;
    // U3 arrives later and automatically flushes at t=51s (new deadline t=96s); at t=66s the failed
    // mention restores U2 -> MUST NOT clobber U3's t=96s deadline and must wait until t=96s!
    const interleavedFlushes: UnmentionedBatch[] = [];
    const interleaved = new FeishuUnmentionedGroupBatcher({
      cooldownMs: 0,
      onFlush: (batch) => {
        interleavedFlushes.push(batch);
      },
    });
    const groupF = chatTarget('oc_cd_f', 'group');
    interleaved.enqueue(
      groupF,
      'team-f',
      msg('om_f1', 'f1', 'oc_cd_f'),
      45_000,
    );
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS); // t=5s
    expect(interleavedFlushes).toHaveLength(1);

    vi.advanceTimersByTime(1_000); // t=6s
    interleaved.enqueue(
      groupF,
      'team-f',
      msg('om_f2', 'f2', 'oc_cd_f'),
      45_000,
    );
    const drainedF2 = interleaved.drain(groupF)!;

    vi.advanceTimersByTime(40_000); // t=46s -> U3 arrives, waits for t=51s (45s after t=6s drain)
    interleaved.enqueue(
      groupF,
      'team-f',
      msg('om_f3', 'f3', 'oc_cd_f'),
      45_000,
    );
    vi.advanceTimersByTime(5_000); // t=51s -> U3 flushes, new deadline t=96s!
    expect(interleavedFlushes).toHaveLength(2);

    vi.advanceTimersByTime(15_000); // t=66s -> U2 restored; must honor U3's t=96s deadline!
    interleaved.restore(groupF, drainedF2);
    vi.advanceTimersByTime(29_999); // t=95.999s
    expect(interleavedFlushes).toHaveLength(2);
    vi.advanceTimersByTime(1); // t=96s
    expect(interleavedFlushes).toHaveLength(3);

    zeroGlobal.close();
    restoreBatcher.close();
    interleaved.close();
  });

  it('uses unique drainId so same-millisecond failed drain restore never clobbers a newer drain cooldown', () => {
    let now = 10_000;
    const flushes: UnmentionedBatch[] = [];
    const batcher = new FeishuUnmentionedGroupBatcher({
      cooldownMs: 0,
      now: () => now,
      onFlush: (batch) => {
        flushes.push(batch);
      },
    });
    const group = chatTarget('oc_same_ms', 'group');

    // First mention drains U1 at t=10_000ms.
    batcher.enqueue(group, 'team-a', msg('om_u1', 'u1', 'oc_same_ms'), 30_000);
    const drained1 = batcher.drain(group)!;
    expect(drained1.drainId).toBeDefined();

    // Second mention arrives in the EXACT same millisecond (now === 10_000) and drains U2 (and succeeds).
    batcher.enqueue(group, 'team-a', msg('om_u2', 'u2', 'oc_same_ms'), 30_000);
    const drained2 = batcher.drain(group)!;
    expect(drained2.drainId).not.toBe(drained1.drainId);

    // First mention fails and restores U1; must NOT roll back or delete drained2's 30s cooldown!
    batcher.restore(group, drained1);

    // At t=15_000ms (debounce only): must STILL wait for drained2's 30s cooldown (t=40_000ms).
    now = 15_000;
    vi.advanceTimersByTime(5_000);
    expect(flushes).toHaveLength(0);

    now = 39_999;
    vi.advanceTimersByTime(24_999);
    expect(flushes).toHaveLength(0);

    now = 40_000;
    vi.advanceTimersByTime(1);
    expect(flushes).toHaveLength(1);
    expect(flushes[0]!.events.map((e) => e.messageId)).toEqual(['om_u1']);
    batcher.close();
  });

  it('updateChatCooldown preserves pending entries and reschedules timers for that Team only without touching other Teams’ exact topics', () => {
    const flushes: UnmentionedBatch[] = [];
    const batcher = new FeishuUnmentionedGroupBatcher({
      cooldownMs: 60_000,
      onFlush: (batch) => {
        flushes.push(batch);
      },
    });
    const group = chatTarget('oc_upd_cd', 'group');
    const otherTopic = topicTarget('oc_upd_cd', 'omt_other');

    // Both group (team-a) and exact topic (team-b) flush at t=5s with 60s cooldown (next eligible t=65s).
    batcher.enqueue(group, 'team-a', msg('om_a1', 'a1', 'oc_upd_cd'), 60_000);
    batcher.enqueue(
      otherTopic,
      'team-b',
      msg('om_b1', 'b1', 'oc_upd_cd', 'omt_other'),
      60_000,
    );
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(flushes).toHaveLength(2);

    // At t=10s, buffer U2 for both; both wait until t=65s.
    vi.advanceTimersByTime(5_000);
    batcher.enqueue(group, 'team-a', msg('om_a2', 'a2', 'oc_upd_cd'), 60_000);
    batcher.enqueue(
      otherTopic,
      'team-b',
      msg('om_b2', 'b2', 'oc_upd_cd', 'omt_other'),
      60_000,
    );

    // At t=20s, shorten team-a's cooldown to 15s (5s + 15s <= 20s, debounce 10s + 5s <= 20s -> flushes immediately).
    vi.advanceTimersByTime(10_000);
    batcher.updateChatCooldown('oc_upd_cd', 'team-a', 15_000);
    vi.advanceTimersByTime(0);
    expect(flushes).toHaveLength(3);
    expect(flushes[2]!.expectedTeamName).toBe('team-a');
    expect(flushes[2]!.events.map((e) => e.messageId)).toEqual(['om_a2']);

    // At t=22s, buffer U3 for team-a (scheduled for t=35s = 20s + 15s), then at t=25s raise cooldown to 45s -> reschedules to t=65s!
    vi.advanceTimersByTime(2_000);
    batcher.enqueue(group, 'team-a', msg('om_a3', 'a3', 'oc_upd_cd'), 15_000);
    vi.advanceTimersByTime(3_000); // t=25s
    batcher.updateChatCooldown('oc_upd_cd', 'team-a', 45_000);
    vi.advanceTimersByTime(15_000); // t=40s (past old 35s deadline, before new 65s deadline)
    expect(flushes).toHaveLength(3);

    // At t=65s: both team-b's untouched exact topic AND team-a's rescheduled U3 flush!
    vi.advanceTimersByTime(25_000);
    expect(flushes).toHaveLength(5);
    expect(
      flushes
        .slice(3)
        .map((f) => f.events[0]!.messageId)
        .sort(),
    ).toEqual(['om_a3', 'om_b2']);
    batcher.close();
  });
});
