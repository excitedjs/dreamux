import { describe, expect, it } from 'vitest';
import type { DreamuxLogger } from '@excitedjs/dreamux-types';

import {
  FeishuInboundReactions,
  IN_PROGRESS_REACTION_EMOJI,
  MAX_ACTIVE_REACTION_TRACKS,
  RECEIVED_REACTION_EMOJI,
} from '../src/inbound/reactions.js';

const silentLog: DreamuxLogger = {
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
  trace: () => undefined,
  child: () => silentLog,
};

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Op =
  | { op: 'add'; messageId: string; emoji: string; reactionId: string }
  | { op: 'remove'; messageId: string; reactionId: string };

describe('FeishuInboundReactions', () => {
  it('transitions Get -> OnIt using add-then-cancel and clears on reply', async () => {
    const ops: Op[] = [];
    let seq = 0;
    const reactions = new FeishuInboundReactions({
      bot: {
        async addReaction(messageId, emoji) {
          const reactionId = `rx-${++seq}`;
          ops.push({ op: 'add', messageId, emoji, reactionId });
          return reactionId;
        },
        async removeReaction(messageId, reactionId) {
          ops.push({ op: 'remove', messageId, reactionId });
        },
      },
      log: silentLog,
      dispatcherId: 'disp-1',
    });

    reactions.markReceived('om_1', 'team-a');
    await reactions.drain();
    expect(ops).toEqual([
      {
        op: 'add',
        messageId: 'om_1',
        emoji: RECEIVED_REACTION_EMOJI,
        reactionId: 'rx-1',
      },
    ]);

    reactions.markInProgress('om_1');
    await reactions.drain();
    // Add OnIt FIRST, then remove Get (no zero-reaction window).
    expect(ops).toEqual([
      {
        op: 'add',
        messageId: 'om_1',
        emoji: RECEIVED_REACTION_EMOJI,
        reactionId: 'rx-1',
      },
      {
        op: 'add',
        messageId: 'om_1',
        emoji: IN_PROGRESS_REACTION_EMOJI,
        reactionId: 'rx-2',
      },
      { op: 'remove', messageId: 'om_1', reactionId: 'rx-1' },
    ]);

    reactions.clearMessage('om_1');
    await reactions.drain();
    expect(ops.at(-1)).toEqual({
      op: 'remove',
      messageId: 'om_1',
      reactionId: 'rx-2',
    });
  });

  it('keeps Get intact when adding OnIt fails or returns empty id', async () => {
    const ops: Op[] = [];
    let onItBehavior: 'throw' | 'empty' | 'ok' = 'throw';
    const reactions = new FeishuInboundReactions({
      bot: {
        async addReaction(messageId, emoji) {
          if (emoji === IN_PROGRESS_REACTION_EMOJI) {
            if (onItBehavior === 'throw') throw new Error('rate limited');
            if (onItBehavior === 'empty') return '';
          }
          const reactionId = `rx-${messageId}-${emoji}`;
          ops.push({ op: 'add', messageId, emoji, reactionId });
          return reactionId;
        },
        async removeReaction(messageId, reactionId) {
          ops.push({ op: 'remove', messageId, reactionId });
        },
      },
      log: silentLog,
      dispatcherId: 'disp-1',
    });

    // Case 1: thrown error keeps Get.
    reactions.markReceived('om_1', 'team-a');
    await reactions.drain();
    reactions.markInProgress('om_1');
    await reactions.drain();
    expect(ops).toEqual([
      {
        op: 'add',
        messageId: 'om_1',
        emoji: RECEIVED_REACTION_EMOJI,
        reactionId: 'rx-om_1-Get',
      },
    ]);

    // Case 2: empty reaction_id keeps Get too.
    onItBehavior = 'empty';
    reactions.markReceived('om_2', 'team-a');
    await reactions.drain();
    reactions.markInProgress('om_2');
    await reactions.drain();
    expect(ops.filter((o) => o.messageId === 'om_2')).toEqual([
      {
        op: 'add',
        messageId: 'om_2',
        emoji: RECEIVED_REACTION_EMOJI,
        reactionId: 'rx-om_2-Get',
      },
    ]);

    onItBehavior = 'ok';
    reactions.clearMessage('om_1');
    reactions.clearMessage('om_2');
    await reactions.drain();
    expect(ops.filter((o) => o.op === 'remove')).toEqual([
      { op: 'remove', messageId: 'om_1', reactionId: 'rx-om_1-Get' },
      { op: 'remove', messageId: 'om_2', reactionId: 'rx-om_2-Get' },
    ]);
  });

  it('abortMessage allows valid retry, duplicate markReceived returns false, top-level chat reply clears only in_progress in that chat, and double-fail releases track', async () => {
    const ops: Op[] = [];
    let seq = 0;
    let failAllAdds = false;
    const reactions = new FeishuInboundReactions({
      bot: {
        async addReaction(messageId, emoji) {
          if (failAllAdds) throw new Error('network down');
          const reactionId = `rx-${++seq}`;
          ops.push({ op: 'add', messageId, emoji, reactionId });
          return reactionId;
        },
        async removeReaction(messageId, reactionId) {
          ops.push({ op: 'remove', messageId, reactionId });
        },
      },
      log: silentLog,
      dispatcherId: 'disp-1',
    });

    // Failed submit aborts Get without poisoning retry.
    expect(reactions.markReceived('om_retry', 'team-a', 'oc_chat1')).toBe(true);
    await reactions.drain();
    reactions.abortMessage('om_retry');
    await reactions.drain();
    expect(reactions.markReceived('om_retry', 'team-a', 'oc_chat1')).toBe(true);
    expect(reactions.markReceived('om_retry', 'team-a', 'oc_chat1')).toBe(
      false,
    );
    reactions.markInProgress('om_retry');
    await reactions.drain();
    expect(ops.at(-2)).toEqual({
      op: 'add',
      messageId: 'om_retry',
      emoji: IN_PROGRESS_REACTION_EMOJI,
      reactionId: 'rx-3',
    });

    // Concurrent Turn B pre-admission Get in same chat AND Turn C in another chat survive
    // a top-level reply in oc_chat1 (which clears only om_retry's in_progress OnIt).
    expect(reactions.markReceived('om_next', 'team-a', 'oc_chat1')).toBe(true);
    expect(reactions.markReceived('om_other_chat', 'team-a', 'oc_chat2')).toBe(
      true,
    );
    reactions.markInProgress('om_other_chat');
    await reactions.drain();
    reactions.clearRecipientChatInProgress('team-a', 'oc_chat1');
    await reactions.drain();
    expect(
      ops.some(
        (o) =>
          o.op === 'remove' &&
          o.messageId === 'om_retry' &&
          o.reactionId === 'rx-3',
      ),
    ).toBe(true);
    expect(
      ops.some((o) => o.op === 'remove' && o.messageId === 'om_next'),
    ).toBe(false);
    expect(
      ops.some(
        (o) =>
          o.op === 'remove' &&
          o.messageId === 'om_other_chat' &&
          o.reactionId !== 'rx-5',
      ),
    ).toBe(false);
    reactions.markInProgress('om_next');
    await reactions.drain();
    expect(
      ops.some(
        (o) =>
          o.op === 'add' &&
          o.messageId === 'om_next' &&
          o.emoji === IN_PROGRESS_REACTION_EMOJI,
      ),
    ).toBe(true);
    reactions.clearRecipient('team-a');
    await reactions.drain();

    // Fast reply before markInProgress latches reply-wins and suppresses late OnIt!
    expect(reactions.markReceived('om_fast', 'team-a', 'oc_chat1')).toBe(true);
    await reactions.drain();
    reactions.clearMessage('om_fast');
    reactions.markInProgress('om_fast');
    await reactions.drain();
    const fastOps = ops.filter((o) => o.messageId === 'om_fast');
    expect(
      fastOps.map((o) => ({
        op: o.op,
        emoji: o.op === 'add' ? o.emoji : undefined,
      })),
    ).toEqual([
      { op: 'add', emoji: RECEIVED_REACTION_EMOJI },
      { op: 'remove', emoji: undefined },
    ]);

    // When both Get and OnIt fail, track is released immediately (no leak).
    failAllAdds = true;
    reactions.markReceived('om_leak', 'team-a', 'oc_chat1');
    reactions.markInProgress('om_leak');
    await reactions.drain();
    expect(reactions.trackedCount()).toBe(0);
  });

  it('revives an aborting track on concurrent retry and removes active reaction on overflow eviction', async () => {
    const ops: Op[] = [];
    const removeGate = deferred<void>();
    let holdFirstRemove = true;
    let seq = 0;
    const reactions = new FeishuInboundReactions({
      bot: {
        async addReaction(messageId, emoji) {
          const reactionId = `rx-${++seq}`;
          ops.push({ op: 'add', messageId, emoji, reactionId });
          return reactionId;
        },
        async removeReaction(messageId, reactionId) {
          if (holdFirstRemove && messageId === 'om_conc_retry') {
            holdFirstRemove = false;
            await removeGate.promise;
          }
          ops.push({ op: 'remove', messageId, reactionId });
        },
      },
      log: silentLog,
      dispatcherId: 'disp-1',
    });

    // Abort starts async removeReaction(Get); while it is still blocked, retry arrives and succeeds!
    expect(reactions.markReceived('om_conc_retry', 'team-a')).toBe(true);
    await reactions.drain();
    reactions.abortMessage('om_conc_retry');
    expect(reactions.markReceived('om_conc_retry', 'team-a')).toBe(true);
    reactions.markInProgress('om_conc_retry');
    removeGate.resolve();
    await reactions.drain();
    expect(
      ops.some(
        (o) =>
          o.op === 'add' &&
          o.messageId === 'om_conc_retry' &&
          o.emoji === IN_PROGRESS_REACTION_EMOJI,
      ),
    ).toBe(true);
    reactions.clearMessage('om_conc_retry');
    await reactions.drain();

    // Overflow eviction (> MAX_ACTIVE_REACTION_TRACKS) cleans up the evicted message's active reaction!
    const active = new Map<string, string>();
    const overflow = new FeishuInboundReactions({
      bot: {
        async addReaction(messageId, emoji) {
          const id = `ov-${messageId}-${emoji}`;
          active.set(`${messageId}:${id}`, emoji);
          return id;
        },
        async removeReaction(messageId, reactionId) {
          active.delete(`${messageId}:${reactionId}`);
        },
      },
      log: silentLog,
      dispatcherId: 'disp-1',
    });
    for (let i = 0; i < MAX_ACTIVE_REACTION_TRACKS; i += 1) {
      overflow.markReceived(`om_ov_${i}`, 'team-a');
      overflow.markInProgress(`om_ov_${i}`);
    }
    await overflow.drain();
    expect(active.has('om_ov_0:ov-om_ov_0-OnIt')).toBe(true);
    // 1025th entry evicts om_ov_0 while its OnIt is live and removes it!
    overflow.markReceived(`om_ov_${MAX_ACTIVE_REACTION_TRACKS}`, 'team-a');
    overflow.markInProgress(`om_ov_${MAX_ACTIVE_REACTION_TRACKS}`);
    await overflow.drain();
    expect([...active.keys()].some((k) => k.startsWith('om_ov_0:'))).toBe(
      false,
    );
    await overflow.close();
    expect(active.size).toBe(0);
  });

  it('enforces reply-wins when clear arrives during in-flight Get add', async () => {
    const ops: Op[] = [];
    const getGate = deferred<string>();
    const reactions = new FeishuInboundReactions({
      bot: {
        async addReaction(messageId, emoji) {
          if (emoji === RECEIVED_REACTION_EMOJI) {
            const id = await getGate.promise;
            ops.push({ op: 'add', messageId, emoji, reactionId: id });
            return id;
          }
          ops.push({
            op: 'add',
            messageId,
            emoji,
            reactionId: 'rx-unexpected',
          });
          return 'rx-unexpected';
        },
        async removeReaction(messageId, reactionId) {
          ops.push({ op: 'remove', messageId, reactionId });
        },
      },
      log: silentLog,
      dispatcherId: 'disp-1',
    });

    reactions.markReceived('om_race', 'team-a');
    // Reply lands before Get finishes; markInProgress also races late.
    reactions.clearMessage('om_race');
    reactions.markInProgress('om_race');
    getGate.resolve('rx-late-get');
    await reactions.drain();

    expect(ops).toEqual([
      {
        op: 'add',
        messageId: 'om_race',
        emoji: RECEIVED_REACTION_EMOJI,
        reactionId: 'rx-late-get',
      },
      { op: 'remove', messageId: 'om_race', reactionId: 'rx-late-get' },
    ]);
  });

  it('enforces reply-wins when clear arrives mid Get -> OnIt replacement', async () => {
    const ops: Op[] = [];
    const onItGate = deferred<string>();
    const reactions = new FeishuInboundReactions({
      bot: {
        async addReaction(messageId, emoji) {
          if (emoji === RECEIVED_REACTION_EMOJI) {
            ops.push({ op: 'add', messageId, emoji, reactionId: 'rx-get' });
            return 'rx-get';
          }
          const id = await onItGate.promise;
          ops.push({ op: 'add', messageId, emoji, reactionId: id });
          return id;
        },
        async removeReaction(messageId, reactionId) {
          ops.push({ op: 'remove', messageId, reactionId });
        },
      },
      log: silentLog,
      dispatcherId: 'disp-1',
    });

    reactions.markReceived('om_rep', 'team-a');
    await reactions.drain();
    reactions.markInProgress('om_rep');
    // Clear lands while OnIt add is still in flight.
    reactions.clearMessage('om_rep');
    onItGate.resolve('rx-onit');
    await reactions.drain();

    // Both the late OnIt AND the previous Get are removed.
    expect(ops).toEqual([
      {
        op: 'add',
        messageId: 'om_rep',
        emoji: RECEIVED_REACTION_EMOJI,
        reactionId: 'rx-get',
      },
      {
        op: 'add',
        messageId: 'om_rep',
        emoji: IN_PROGRESS_REACTION_EMOJI,
        reactionId: 'rx-onit',
      },
      { op: 'remove', messageId: 'om_rep', reactionId: 'rx-onit' },
      { op: 'remove', messageId: 'om_rep', reactionId: 'rx-get' },
    ]);
  });

  it('clearRecipient removes only that recipient’s tracked reactions (Team or Dispatcher) and degrades fail-open without removeReaction', async () => {
    const ops: Op[] = [];
    let seq = 0;
    const reactions = new FeishuInboundReactions({
      bot: {
        async addReaction(messageId, emoji) {
          const reactionId = `rx-${++seq}`;
          ops.push({ op: 'add', messageId, emoji, reactionId });
          return reactionId;
        },
        async removeReaction(messageId, reactionId) {
          ops.push({ op: 'remove', messageId, reactionId });
        },
      },
      log: silentLog,
      dispatcherId: 'disp-1',
    });

    reactions.markReceived('om_a', 'team-a');
    reactions.markReceived('om_b', 'team-b');
    reactions.markReceived('om_d', null, 'oc_dm');
    await reactions.drain();

    reactions.clearRecipient('team-a');
    await reactions.drain();
    expect(ops.filter((o) => o.op === 'remove')).toEqual([
      { op: 'remove', messageId: 'om_a', reactionId: 'rx-1' },
    ]);

    reactions.clearRecipient(null);
    await reactions.drain();
    expect(ops.filter((o) => o.op === 'remove')).toEqual([
      { op: 'remove', messageId: 'om_a', reactionId: 'rx-1' },
      { op: 'remove', messageId: 'om_d', reactionId: 'rx-3' },
    ]);

    await reactions.close();
    expect(ops.filter((o) => o.op === 'remove')).toEqual([
      { op: 'remove', messageId: 'om_a', reactionId: 'rx-1' },
      { op: 'remove', messageId: 'om_d', reactionId: 'rx-3' },
      { op: 'remove', messageId: 'om_b', reactionId: 'rx-2' },
    ]);

    // Custom transport without removeReaction does not throw.
    const noRemove = new FeishuInboundReactions({
      bot: {
        async addReaction() {
          return 'rx-only';
        },
      },
      log: silentLog,
      dispatcherId: 'disp-1',
    });
    noRemove.markReceived('om_x', 'team-x');
    noRemove.markInProgress('om_x');
    await noRemove.drain();
    noRemove.clearMessage('om_x');
    await expect(noRemove.close()).resolves.toBeUndefined();
  });

  it('reviving cleared -> received while OnIt is active removes the prior OnIt without stranding it', async () => {
    const active = new Map<string, string>();
    const getRemoveGate = deferred<void>();
    let seq = 0;
    const reactions = new FeishuInboundReactions({
      bot: {
        async addReaction(messageId, emoji) {
          const id = `rx-${++seq}-${emoji}`;
          active.set(id, `${messageId}:${emoji}`);
          return id;
        },
        async removeReaction(_messageId, reactionId) {
          if (reactionId === 'rx-1-Get') {
            await getRemoveGate.promise;
          }
          active.delete(reactionId);
        },
      },
      log: silentLog,
      dispatcherId: 'disp-1',
    });

    // Add Get, upgrade to OnIt (blocks while removing rx-1-Get with rx-2-OnIt already in track.active).
    reactions.markReceived('om_revive', 'team-a', 'oc_g');
    await reactions.drain();
    reactions.markInProgress('om_revive');
    // Wait a microtask so OnIt has been added and pump is blocked awaiting rx-1-Get removal.
    await Promise.resolve();
    await Promise.resolve();
    expect(active.has('rx-2-OnIt')).toBe(true);

    // Clear (abort) then revive to received while rx-1-Get removal is still in flight.
    reactions.abortMessage('om_revive');
    expect(reactions.markReceived('om_revive', 'team-a', 'oc_g')).toBe(true);

    getRemoveGate.resolve();
    await reactions.drain();

    // Old Get AND old OnIt must both be removed; only the fresh Get remains!
    expect([...active.values()]).toEqual(['om_revive:Get']);

    reactions.clearMessage('om_revive');
    await reactions.drain();
    expect(active.size).toBe(0);
  });

  it('markUncertain keeps Get visible and allows top-level clearRecipientChatInProgress while preserving in-flight Get', async () => {
    const active = new Map<string, string>();
    let seq = 0;
    const reactions = new FeishuInboundReactions({
      bot: {
        async addReaction(messageId, emoji) {
          const id = `rx-${++seq}`;
          active.set(id, `${messageId}:${emoji}`);
          return id;
        },
        async removeReaction(_messageId, reactionId) {
          active.delete(reactionId);
        },
      },
      log: silentLog,
      dispatcherId: 'disp-1',
    });

    reactions.markReceived('om_uncertain', 'team-a', 'oc_g');
    reactions.markUncertain('om_uncertain');
    reactions.markReceived('om_inflight', 'team-a', 'oc_g');
    await reactions.drain();
    expect([...active.values()].sort()).toEqual([
      'om_inflight:Get',
      'om_uncertain:Get',
    ]);

    reactions.clearRecipientChatInProgress('team-a', 'oc_g');
    await reactions.drain();
    expect([...active.values()]).toEqual(['om_inflight:Get']);

    await reactions.close();
    expect(active.size).toBe(0);
  });
});
