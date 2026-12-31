/**
 * The Feishu conversation-of-thought card contract.
 *
 * One recipient — a TeamLeader, or the Dispatcher Agent — owns one standing
 * anchor and at most one open card, whichever Feishu chat supplied that anchor.
 * These tests drive `FeishuCotAdapter` and its session seam directly against a
 * recording COT client and read the whole contract back off the cards that
 * client was asked to create, extend, and finish:
 *
 *  - single-card state and post-admission anchor replacement across any
 *    sequence of targets,
 *  - role parity: the Dispatcher runs the *same* anchor and card-transition
 *    assertions as a TeamLeader,
 *  - bind-card initialization for a TeamLeader that has no standing anchor, and
 *    no equivalent for the Dispatcher,
 *  - no-anchor suppression and the default-show policy for every message role,
 *  - the native turn end as the only terminal, and never as a reason to open a
 *    card,
 *  - a standing anchor outliving a failed card, so the next opening activity
 *    tries again there,
 *  - memory-only lifetime and stale lifecycle callbacks.
 *
 * Every identifier here is a placeholder; no real Feishu chat, message, or user
 * id appears in this file.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChannelCoreEvent,
  TeammateInputEvent,
} from '@excitedjs/dreamux-types';

import type { FeishuInboundEvent } from '@excitedjs/feishu-transport';
import { FeishuCotAdapter } from '../src/cot/adapter.js';
import { FEISHU_COT_OPENING_LABELS } from '../src/cot/card.js';
import type { VisibleMessageAnchor } from '../src/cot/recipients.js';
import {
  createFeishuLifecycle,
  type OwnedFeishuLifecycle,
} from '../src/session/lifecycle.js';
import { FeishuChannelSession } from '../src/session/session.js';
import { createFeishuBot } from '../src/bot.js';
import { defaultDispatcherAccessState } from '../src/access/state.js';
import { createFakeFeishuBot } from './helpers/fake-feishu-bot.js';
import { chatTarget, topicTarget } from '../src/routing/target.js';
import {
  DISPATCHER,
  LEADER,
  activity,
  anchorAt,
  cotTestClock,
  input,
  message,
  nativeEnd,
  reasoning,
  restoreCotClock,
  silentLog,
  submitInbound,
  teamState,
  toolCall,
  useCotClock,
  type Recipient,
} from './helpers/feishu-cot-fixtures.js';
import {
  cotReasoningBlocks,
  cotTerminalCount,
  cotTerminal,
  cotTexts,
  cotToolNames,
  cotToolResultCount,
  createFakeCotClient,
  type FakeCotCard,
  type FakeCotClient,
} from './helpers/fake-feishu-cot.js';

vi.mock('../src/bot.js', () => ({ createFeishuBot: vi.fn() }));
function expectOpeningTexts(
  card: FakeCotCard,
  expectedAfterOpening: readonly string[],
): void {
  const texts = cotTexts(card);
  expect(FEISHU_COT_OPENING_LABELS).toContain(texts[0]);
  expect(texts.slice(1)).toEqual(expectedAfterOpening);
}

const { settle, closeWithin } = cotTestClock({ settleMs: 5_000 });

beforeEach(useCotClock);
afterEach(restoreCotClock);

interface Harness {
  readonly adapter: FeishuCotAdapter;
  readonly cot: FakeCotClient;
}

function harness(): Harness {
  const cot = createFakeCotClient();
  const adapter = new FeishuCotAdapter({
    dispatcherId: 'disp-cot',
    channelId: 'chan-cot',
    log: silentLog,
    cotClient: cot,
    lifecycle: createFeishuLifecycle(),
    cotReasoning: false,
  });
  return { adapter, cot };
}

/**
 * The same anchor and card-transition contract, run once per recipient.
 *
 * Requirement item 10 is literal about this: "Dispatcher passes the same anchor
 * and card-transition contract tests as TeamLeader." So these are not two
 * similar suites — they are one suite, parameterized by identity alone.
 */
describe.each([LEADER, DISPATCHER])(
  '$label COT — one recipient, one anchor, one open card',
  (recipient) => {
    it('opens under the inbound, hides its body, and displays the reply', async () => {
      const { adapter, cot } = harness();

      submitInbound(
        adapter,
        recipient,
        'turn-1',
        anchorAt('oc_home', 'om_user_1'),
      );
      adapter.handle(message(recipient, 'working on it'));
      await settle();

      expect(cot.cards).toHaveLength(1);
      const card = cot.cards[0]!;
      expect(card.chatId).toBe('oc_home');
      expect(card.originMessageId).toBe('om_user_1');
      expectOpeningTexts(card, ['working on it']);

      await closeWithin(adapter);
    });

    it('follows the recipient across any sequence of targets without ever opening a second card at once', async () => {
      const { adapter, cot } = harness();
      const targets: VisibleMessageAnchor[] = [
        anchorAt('oc_direct', 'om_1', chatTarget('oc_direct', 'p2p')),
        anchorAt('oc_group', 'om_2'),
        anchorAt('oc_group', 'om_3', topicTarget('oc_group', 'thread_a')),
      ];

      for (const [index, anchor] of targets.entries()) {
        submitInbound(adapter, recipient, `turn-${index}`, anchor);
        adapter.handle(message(recipient, `reply ${index}`));
        await settle();
      }

      // A target is a property of the anchor, never a partition: the same one
      // presentation moved three times instead of three cards accumulating.
      expect(cot.cards).toHaveLength(3);
      expect(cot.cards.map((card) => card.originMessageId)).toEqual([
        'om_1',
        'om_2',
        'om_3',
      ]);
      // Every superseded card completed; exactly one is still open.
      expect(cot.cards.map(cotTerminal)).toEqual(['done', 'done', null]);

      await closeWithin(adapter);
    });

    it('replaces the anchor on submit, mid native turn, and keeps writing into the successor card', async () => {
      const { adapter, cot } = harness();
      submitInbound(
        adapter,
        recipient,
        'turn-a',
        anchorAt('oc_home', 'om_first'),
      );
      adapter.handle(message(recipient, 'first thought'));
      await settle();

      // The operator writes again before anything settled or ended.
      submitInbound(
        adapter,
        recipient,
        'turn-b',
        anchorAt('oc_other', 'om_second'),
      );
      adapter.handle(message(recipient, 'still the same native turn'));
      await settle();

      expect(cot.cards).toHaveLength(2);
      const [first, second] = cot.cards as [
        (typeof cot.cards)[0],
        (typeof cot.cards)[0],
      ];
      expect(cotTerminal(first)).toBe('done');
      expectOpeningTexts(first, ['first thought']);
      // The still-running native turn keeps producing, into the card the
      // operator is now looking at.
      expect(second.originMessageId).toBe('om_second');
      expectOpeningTexts(second, ['still the same native turn']);
      expect(cotTerminal(second)).toBeNull();

      await closeWithin(adapter);
    });

    it('closes the open card once on a completed native turn end, whatever it folded', async () => {
      const { adapter, cot } = harness();
      // Two logical submissions the provider folded into one native turn.
      submitInbound(adapter, recipient, 'turn-1', anchorAt('oc_home', 'om_1'));
      adapter.handle(message(recipient, 'part one'));
      adapter.handle(message(recipient, 'part two'));
      await settle();
      expect(cot.cards).toHaveLength(1);

      adapter.handle(nativeEnd(recipient, 'completed'));
      await settle();

      const card = cot.cards[0]!;
      expect(cotTerminal(card)).toBe('done');
      expect(cotTerminalCount(card)).toBe(1);
      // A second end is not a second terminal, and opens nothing.
      adapter.handle(nativeEnd(recipient, 'completed'));
      await settle();
      expect(cot.cards).toHaveLength(1);
      expect(cotTerminalCount(card)).toBe(1);

      await closeWithin(adapter);
    });

    it('ignores a native turn end while no card is open, and leaves the anchor able to open one', async () => {
      const { adapter, cot } = harness();
      submitInbound(adapter, recipient, 'turn-1', anchorAt('oc_home', 'om_1'));
      adapter.handle(nativeEnd(recipient, 'completed'));
      await settle();
      expect(cot.cards).toHaveLength(1);
      expect(cotTerminal(cot.cards[0]!)).toBe('done');
      expect(cot.cards[0]!.completeCalls).toEqual([]);

      // The anchor still stands, but nothing is open. A terminal has nothing to
      // finish, so it produces no card at all — not even one opened to close.
      adapter.handle(nativeEnd(recipient, 'interrupted'));
      adapter.handle(nativeEnd(recipient, 'completed'));
      await settle();
      expect(cot.cards).toHaveLength(1);

      // An opening activity, by contrast, does open one at that same anchor.
      adapter.handle(message(recipient, 'still talking'));
      await settle();
      expect(cot.cards).toHaveLength(2);
      expect(cot.cards[1]!.originMessageId).toBe('om_1');
      expect(cotTexts(cot.cards[1]!)).toEqual(['still talking']);

      await closeWithin(adapter);
    });

    it('closes the card as interrupted on an interrupted native turn end', async () => {
      const { adapter, cot } = harness();
      submitInbound(adapter, recipient, 'turn-1', anchorAt('oc_home', 'om_1'));
      await settle();

      adapter.handle(nativeEnd(recipient, 'interrupted'));
      await settle();

      expect(cotTerminal(cot.cards[0]!)).toBe('interrupted');
      expect(cot.cards[0]!.completedReason).toBeNull();
      expect(cot.cards[0]!.completeCalls).toEqual([]);
      await closeWithin(adapter);
    });

    it('ends the card as a failure on a failed native turn end', async () => {
      const { adapter, cot } = harness();
      submitInbound(adapter, recipient, 'turn-1', anchorAt('oc_home', 'om_1'));
      await settle();

      cot.stallNextAppendMs = 20;
      adapter.handle(nativeEnd(recipient, 'failed'));
      await settle();

      // AG-UI puts the failure terminal in its own event, and Feishu also
      // requires `completeCot(error)` strictly after `appendCot(RUN_ERROR)`
      // resolves to transition the rendered card to 任务失败.
      const card = cot.cards[0]!;
      expect(cotTerminal(card)).toBe('error');
      expect(card.events.at(-1)?.eventType).toBe('RUN_ERROR');
      expect(cotTerminalCount(card)).toBe(1);
      expect(card.completedReason).toBe('error');
      expect(card.completeCalls).toEqual([
        {
          messageId: card.messageId,
          reason: 'error',
          eventsBeforeComplete: card.events.length,
        },
      ]);
      // `code` alone: the client renders its own failure line and never the
      // supplied `message`, so nothing is sent in it.
      expect(card.events.at(-1)?.content).toEqual({ code: 'RUN_FAILED' });

      // Already ended: the session close that follows adds no second terminal.
      await closeWithin(adapter);
      expect(cotTerminalCount(card)).toBe(1);
      expect(card.completeCalls).toHaveLength(1);
    });

    it('calls completeCot(error) after RUN_ERROR when a pending failed card is quarantined before flush', async () => {
      let mode: 'verbose' | 'off' = 'verbose';
      const cot = createFakeCotClient();
      const adapter = new FeishuCotAdapter({
        dispatcherId: 'disp-cot',
        channelId: 'chan-cot',
        log: silentLog,
        cotClient: cot,
        lifecycle: createFeishuLifecycle(),
        cotReasoning: false,
        cotMode: () => mode,
      });
      submitInbound(adapter, recipient, 'turn-1', anchorAt('oc_home', 'om_1'));
      await settle();

      // Queue a failed terminal while the 500ms pacing window is active, then
      // disable COT before the flush runs so the presentation quarantines with
      // `terminalIntent === 'failed'`.
      adapter.handle(nativeEnd(recipient, 'failed', 'upstream 429'));
      mode = 'off';
      cot.stallNextAppendMs = 20;
      await settle();

      const card = cot.cards[0]!;
      expect(cotTerminal(card)).toBe('error');
      expect(card.events.at(-1)?.eventType).toBe('RUN_ERROR');
      expect(card.completeCalls).toEqual([
        {
          messageId: card.messageId,
          reason: 'error',
          eventsBeforeComplete: card.events.length,
        },
      ]);
      await closeWithin(adapter);
    });

    it('invalidates detached creating cards across policy flips and retires rejected anchors after on->verbose switch', async () => {
      let mode: 'verbose' | 'on' | 'off' = 'verbose';
      const cot = createFakeCotClient();
      const adapter = new FeishuCotAdapter({
        dispatcherId: 'disp-cot',
        channelId: 'chan-cot',
        log: silentLog,
        cotClient: cot,
        lifecycle: createFeishuLifecycle(),
        cotReasoning: false,
        cotMode: () => mode,
      });

      // 1. Stall createCot on card 1, enqueue verbose text, replace anchor with
      //    a second inbound (detaching card 1), flip verbose -> on -> verbose,
      //    then release createCot -> card 1 must NOT flush queued verbose text.
      let releaseFirstCreate!: () => void;
      let markFirstEntered!: () => void;
      const firstEntered = new Promise<void>((resolve) => {
        markFirstEntered = resolve;
      });
      const origCreate = cot.createCot.bind(cot);
      let stalled = false;
      const createSpy = vi
        .spyOn(cot, 'createCot')
        .mockImplementation(async (req) => {
          if (!stalled) {
            stalled = true;
            markFirstEntered();
            await new Promise<void>((resolve) => {
              releaseFirstCreate = resolve;
            });
          }
          return origCreate(req);
        });
      submitInbound(adapter, recipient, 'turn-1', anchorAt('oc_home', 'om_1'));
      await firstEntered;
      adapter.handle(message(recipient, 'SYNTH_DETACHED_VERBOSE_LEAK'));
      submitInbound(adapter, recipient, 'turn-2', anchorAt('oc_home', 'om_2'));
      mode = 'on';
      adapter.onCotModeChanged(recipient.teamName);
      mode = 'verbose';
      adapter.onCotModeChanged(recipient.teamName);
      createSpy.mockRestore();
      releaseFirstCreate();
      await settle();

      const card1 = cot.cards.find((c) => c.originMessageId === 'om_1');
      expect(card1).toBeDefined();
      expect(JSON.stringify(card1!.events)).not.toContain(
        'SYNTH_DETACHED_VERBOSE_LEAK',
      );
      expect(cotTerminal(card1!)).toBe('done');

      // 2. For a TeamLeader, releasing the route of a detached creating card
      //    after anchor moved to another chat must permanently quarantine it
      //    even if `team.state(running)` or `onRouteClaimed` lands before
      //    `createCot` resolves, while releasing an unrelated route leaves a
      //    detached valid card untouched.
      if (recipient.teamName !== null) {
        let releaseRouteCreate!: () => void;
        let markRouteEntered!: () => void;
        const routeEntered = new Promise<void>((resolve) => {
          markRouteEntered = resolve;
        });
        let stalledRoute = false;
        const routeSpy = vi
          .spyOn(cot, 'createCot')
          .mockImplementation(async (req) => {
            if (!stalledRoute) {
              stalledRoute = true;
              markRouteEntered();
              await new Promise<void>((resolve) => {
                releaseRouteCreate = resolve;
              });
            }
            return origCreate(req);
          });
        submitInbound(
          adapter,
          recipient,
          'turn-route-1',
          anchorAt('oc_released', 'om_rel_1'),
        );
        await routeEntered;
        adapter.handle(message(recipient, 'SYNTH_DETACHED_ROUTE_LEAK'));
        submitInbound(
          adapter,
          recipient,
          'turn-route-2',
          anchorAt('oc_other', 'om_other_1'),
        );
        adapter.onRouteReleased({
          teamName: recipient.teamName,
          target: chatTarget('oc_released', 'group'),
        });
        // Neither a normal running state event nor reclaiming the route may revive the detached card.
        adapter.handle(
          teamState(recipient.teamName, recipient.teammateName, 'running'),
        );
        adapter.onRouteClaimed({
          teamName: recipient.teamName,
          target: chatTarget('oc_released', 'group'),
        });
        routeSpy.mockRestore();
        releaseRouteCreate();
        await settle();

        const relCard = cot.cards.find((c) => c.originMessageId === 'om_rel_1');
        expect(relCard).toBeDefined();
        expect(JSON.stringify(relCard!.events)).not.toContain(
          'SYNTH_DETACHED_ROUTE_LEAK',
        );
        expect(cotTerminal(relCard!)).toBe('done');

        // Releasing an unrelated route B must NOT drop a valid detached card A.
        let releaseKeepCreate!: () => void;
        let markKeepEntered!: () => void;
        const keepEntered = new Promise<void>((resolve) => {
          markKeepEntered = resolve;
        });
        let stalledKeep = false;
        const keepSpy = vi
          .spyOn(cot, 'createCot')
          .mockImplementation(async (req) => {
            if (!stalledKeep) {
              stalledKeep = true;
              markKeepEntered();
              await new Promise<void>((resolve) => {
                releaseKeepCreate = resolve;
              });
            }
            return origCreate(req);
          });
        submitInbound(
          adapter,
          recipient,
          'turn-keep-a',
          anchorAt('oc_keep_a', 'om_keep_a'),
        );
        await keepEntered;
        adapter.handle(message(recipient, 'SYNTH_KEEP_VALID_DETACHED'));
        submitInbound(
          adapter,
          recipient,
          'turn-keep-b',
          anchorAt('oc_drop_b', 'om_drop_b'),
        );
        adapter.onRouteReleased({
          teamName: recipient.teamName,
          target: chatTarget('oc_drop_b', 'group'),
        });
        keepSpy.mockRestore();
        releaseKeepCreate();
        await settle();

        const keepCard = cot.cards.find(
          (c) => c.originMessageId === 'om_keep_a',
        );
        expect(keepCard).toBeDefined();
        expect(JSON.stringify(keepCard!.events)).toContain(
          'SYNTH_KEEP_VALID_DETACHED',
        );
      }

      // 3. Repeating an unchanged mode (`/cot verbose` while already verbose)
      //    must NOT drop queued failure reasons on a detached finishing card.
      {
        mode = 'verbose';
        let releaseFailCreate!: () => void;
        let markFailEntered!: () => void;
        const failEntered = new Promise<void>((resolve) => {
          markFailEntered = resolve;
        });
        let stalledFail = false;
        const failSpy = vi
          .spyOn(cot, 'createCot')
          .mockImplementation(async (req) => {
            if (!stalledFail) {
              stalledFail = true;
              markFailEntered();
              await new Promise<void>((resolve) => {
                releaseFailCreate = resolve;
              });
            }
            return origCreate(req);
          });
        submitInbound(
          adapter,
          recipient,
          'turn-fail-noop',
          anchorAt('oc_home', 'om_fail_noop'),
        );
        await failEntered;
        adapter.handle(
          nativeEnd(recipient, 'failed', 'SYNTH_PRESERVED_FAILURE_REASON'),
        );
        // No-op mode reconciliation while detached failed card is still creating.
        adapter.onCotModeChanged(recipient.teamName);
        failSpy.mockRestore();
        releaseFailCreate();
        await settle();

        const failCard = cot.cards.find(
          (c) => c.originMessageId === 'om_fail_noop',
        );
        expect(failCard).toBeDefined();
        expect(cotTerminal(failCard!)).toBe('error');
        expect(JSON.stringify(failCard!.events)).toContain(
          'SYNTH_PRESERVED_FAILURE_REASON',
        );
      }

      // 4. Switching on -> verbose while a submission is pending (never
      //    announced by Core) must leave no ghost card or anchor once released.
      mode = 'on';
      adapter.onCotModeChanged(recipient.teamName);
      const pending = adapter.beginInboundSubmission({
        teamName: recipient.teamName,
        anchor: anchorAt('oc_home', 'om_rejected'),
        sourceId: 'turn-rejected',
      });
      expect(pending).not.toBeNull();
      mode = 'verbose';
      adapter.onCotModeChanged(recipient.teamName);
      pending!.release();
      const cardsBeforeLateActivity = cot.cards.length;
      adapter.handle(
        input(recipient, 'late non-matching', 'feishu', 'turn-rejected'),
      );
      await settle();
      expect(
        cot.cards.some((card) => card.originMessageId === 'om_rejected'),
      ).toBe(false);
      expect(cot.cards.length).toBeGreaterThanOrEqual(cardsBeforeLateActivity);

      await closeWithin(adapter);
    });

    it('shows a tool row and its result on the open card', async () => {
      const { adapter, cot } = harness();
      submitInbound(adapter, recipient, 'turn-1', anchorAt('oc_home', 'om_1'));
      adapter.handle(toolCall(recipient, 'call-1', 'started'));
      adapter.handle(toolCall(recipient, 'call-1', 'completed'));
      await settle();

      const card = cot.cards[0]!;
      expect(cotToolNames(card)).toEqual(['Read']);
      expect(cotToolResultCount(card)).toBe(1);

      await closeWithin(adapter);
    });

    it('shows nothing at all until the recipient has an anchor', async () => {
      const { adapter, cot } = harness();

      // A task brief, a runtime answer, a tool row, and a native end, all
      // before any anchor exists. Nothing is filtered by source or kind —
      // there is simply nowhere to put a card.
      adapter.handle(input(recipient, 'a task brief', 'task'));
      adapter.handle(message(recipient, 'an answer'));
      adapter.handle(toolCall(recipient, 'call-0', 'started'));
      adapter.handle(nativeEnd(recipient, 'completed'));
      await settle();

      expect(cot.cards).toHaveLength(0);

      // And the moment an anchor exists, the very next fact is shown.
      submitInbound(adapter, recipient, 'turn-1', anchorAt('oc_home', 'om_1'));
      adapter.handle(message(recipient, 'now visible'));
      await settle();
      expectOpeningTexts(cot.cards[0]!, ['now visible']);

      await closeWithin(adapter);
    });

    it('prints an end reason on the card before ending it as a failure', async () => {
      const { adapter, cot } = harness();
      submitInbound(adapter, recipient, 'turn-1', anchorAt('oc_home', 'om_1'));
      // An input Core admitted but no runtime accepted ends its own card and
      // says why, because nothing else will ever close it.
      adapter.handle(
        nativeEnd(recipient, 'failed', 'the agent runtime is not running'),
      );
      await settle();

      const card = cot.cards[0]!;
      expect(cotTerminal(card)).toBe('error');
      // Printing is the only thing that puts the reason on the card: the
      // terminal itself carries none, and the client renders one of its own.
      expectOpeningTexts(card, ['the agent runtime is not running']);
      expect(card.events.at(-1)?.content).toEqual({ code: 'RUN_FAILED' });

      await closeWithin(adapter);
    });

    it('is memory-only: closing the session interrupts the card and loses every anchor', async () => {
      const { adapter, cot } = harness();
      submitInbound(adapter, recipient, 'turn-1', anchorAt('oc_home', 'om_1'));
      await settle();

      await closeWithin(adapter);
      expect(cotTerminal(cot.cards[0]!)).toBe('interrupted');

      // A restarted session is a new adapter with an empty memory: there is no
      // restore, replay, or backfill, so the same recipient starts anchorless.
      const restarted = new FeishuCotAdapter({
        dispatcherId: 'disp-cot',
        channelId: 'chan-cot',
        log: silentLog,
        cotClient: cot,
        lifecycle: createFeishuLifecycle(),
        cotReasoning: false,
      });
      restarted.handle(message(recipient, 'after the restart'));
      restarted.handle(nativeEnd(recipient, 'completed'));
      await settle();

      expect(cot.cards).toHaveLength(1);
      await closeWithin(restarted);
    });
  },
);

describe('Feishu COT — the two recipients are independent presentations', () => {
  it('a TeamLeader and the Dispatcher each own their own anchor and card', async () => {
    const { adapter, cot } = harness();

    submitInbound(
      adapter,
      LEADER,
      'turn-leader',
      anchorAt('oc_team', 'om_team_1'),
    );
    submitInbound(
      adapter,
      DISPATCHER,
      'turn-dispatcher',
      anchorAt('oc_dm', 'om_dm_1'),
    );
    adapter.handle(message(LEADER, 'leader says'));
    adapter.handle(message(DISPATCHER, 'dispatcher says'));
    await settle();

    expect(cot.cards).toHaveLength(2);
    expectOpeningTexts(cot.cards[0]!, ['leader says']);
    expectOpeningTexts(cot.cards[1]!, ['dispatcher says']);

    // One recipient's native turn ending closes only that recipient's card.
    adapter.handle(nativeEnd(LEADER, 'completed'));
    await settle();
    expect(cotTerminal(cot.cards[0]!)).toBe('done');
    expect(cotTerminal(cot.cards[1]!)).toBeNull();

    await closeWithin(adapter);
  });

  it('renders no card for a Team member, whose facts Core may still publish', async () => {
    const { adapter, cot } = harness();
    const member: Recipient = {
      label: 'member',
      teammateName: 'alpha-worker',
      role: 'teammate',
      teamName: 'alpha',
    };

    adapter.handle(input(member, 'member brief', 'task', 'other-source'));
    adapter.handle(message(member, 'member output'));
    await settle();

    expect(cot.cards).toHaveLength(0);
    await closeWithin(adapter);
  });
});

describe('Feishu COT — anchor initialization', () => {
  it('an anchorless Team may use its visible bind card as the leader’s first anchor', async () => {
    const { adapter, cot } = harness();

    adapter.setFallbackAnchorIfAbsent(
      'alpha',
      anchorAt('oc_team', 'om_bind_card'),
    );
    // No card yet: an anchor is a place, not a presentation.
    await settle();
    expect(cot.cards).toHaveLength(0);

    adapter.handle(message(LEADER, 'the Team speaks first'));
    await settle();

    expect(cot.cards).toHaveLength(1);
    expect(cot.cards[0]!.originMessageId).toBe('om_bind_card');
    expect(cotTexts(cot.cards[0]!)).toEqual(['the Team speaks first']);

    await closeWithin(adapter);
  });

  it('never displaces an anchor a Channel user message already established', async () => {
    const { adapter, cot } = harness();
    submitInbound(adapter, LEADER, 'turn-1', anchorAt('oc_team', 'om_user'));
    adapter.setFallbackAnchorIfAbsent(
      'alpha',
      anchorAt('oc_team', 'om_bind_card'),
    );
    adapter.handle(nativeEnd(LEADER, 'completed'));
    await settle();

    // The next card still hangs under the user's message, not the bind card.
    adapter.handle(message(LEADER, 'later output'));
    await settle();

    expect(cot.cards.map((card) => card.originMessageId)).toEqual([
      'om_user',
      'om_user',
    ]);
    await closeWithin(adapter);
  });

  it('gives the Dispatcher no installation or restart anchor: only a user message starts it', async () => {
    const { adapter, cot } = harness();

    // There is no Dispatcher equivalent of the bind card — the bind-card entry
    // point names a Team and a leader, and nothing else may seed an anchor.
    adapter.setFallbackAnchorIfAbsent(
      'alpha',
      anchorAt('oc_team', 'om_bind_card'),
    );
    // A restart notice reaching the Dispatcher before any user message is an
    // ordinary system input with nowhere to go.
    adapter.handle(input(DISPATCHER, 'the server restarted', 'system'));
    adapter.handle(message(DISPATCHER, 'acknowledged'));
    await settle();
    expect(cot.cards).toHaveLength(0);

    submitInbound(
      adapter,
      DISPATCHER,
      'turn-user',
      anchorAt('oc_dm', 'om_dm_1'),
    );
    await settle();
    expect(cot.cards).toHaveLength(1);
    expect(cot.cards[0]!.originMessageId).toBe('om_dm_1');

    await closeWithin(adapter);
  });
});

describe('Feishu COT — narrow Channel-body suppression', () => {
  it("hides this Channel's recognized turn body once and displays another turn", async () => {
    const { adapter, cot } = harness();
    submitInbound(adapter, LEADER, 'turn-channel', anchorAt('oc_team', 'om_1'));
    adapter.handle(input(LEADER, 'another producer body', 'task'));
    adapter.handle(message(LEADER, 'the projected answer'));
    await settle();

    expectOpeningTexts(cot.cards[0]!, [
      'another producer body',
      'the projected answer',
    ]);
    await closeWithin(adapter);
  });
});

describe('Feishu COT — stale lifecycle callbacks', () => {
  it('a closed Team interrupts its leader’s card and retires the anchor', async () => {
    const { adapter, cot } = harness();
    submitInbound(adapter, LEADER, 'turn-1', anchorAt('oc_team', 'om_1'));
    await settle();

    adapter.handle(teamState('alpha', 'alpha-leader', 'closed'));
    await settle();
    expect(cotTerminal(cot.cards[0]!)).toBe('interrupted');

    // Fenced: later facts, and even a fresh anchor, present nothing.
    adapter.handle(message(LEADER, 'too late'));
    submitInbound(adapter, LEADER, 'turn-2', anchorAt('oc_team', 'om_2'));
    await settle();
    expect(cot.cards).toHaveLength(1);

    await closeWithin(adapter);
  });

  it('leaves the Dispatcher untouched when a Team closes: it has no Team fence', async () => {
    const { adapter, cot } = harness();
    submitInbound(adapter, DISPATCHER, 'turn-1', anchorAt('oc_dm', 'om_1'));
    await settle();

    adapter.handle(teamState('alpha', 'alpha-leader', 'closed'));
    adapter.handle(message(DISPATCHER, 'still going'));
    await settle();

    expect(cot.cards).toHaveLength(1);
    expect(cotTerminal(cot.cards[0]!)).toBeNull();
    expectOpeningTexts(cot.cards[0]!, ['still going']);

    await closeWithin(adapter);
  });

  it('a removed route interrupts the card anchored in it, and a re-claimed route restores presentation', async () => {
    const { adapter, cot } = harness();
    const target = chatTarget('oc_team', 'group');
    submitInbound(
      adapter,
      LEADER,
      'turn-1',
      anchorAt('oc_team', 'om_1', target),
    );
    await settle();

    adapter.onRouteReleased({ teamName: 'alpha', target });
    await settle();
    expect(cotTerminal(cot.cards[0]!)).toBe('interrupted');

    // While unbound, that target may not anchor this Team again.
    submitInbound(
      adapter,
      LEADER,
      'turn-2',
      anchorAt('oc_team', 'om_2', target),
    );
    await settle();
    expect(cot.cards).toHaveLength(1);

    adapter.onRouteClaimed({ teamName: 'alpha', target });
    submitInbound(
      adapter,
      LEADER,
      'turn-3',
      anchorAt('oc_team', 'om_3', target),
    );
    await settle();
    expect(cot.cards).toHaveLength(2);
    expect(cot.cards[1]!.originMessageId).toBe('om_3');

    await closeWithin(adapter);
  });

  it('drops a presentation whose card could not be created, without failing anything', async () => {
    const { adapter, cot } = harness();
    cot.createError = new Error('platform refused');

    submitInbound(adapter, LEADER, 'turn-1', anchorAt('oc_team', 'om_1'));
    adapter.handle(message(LEADER, 'never displayed'));
    await settle();
    expect(cot.cards).toHaveLength(0);

    await closeWithin(adapter);
  });
});

/**
 * A card can fail; the place it hung from does not.
 *
 * The anchor is standing state a Channel user message established, and the card
 * is one attempt to present at it. So a create or append that the platform
 * refuses costs exactly that attempt: the recipient keeps its anchor, and the
 * next activity that can open a card opens one there — without waiting for a
 * new inbound message to arrive.
 */
describe('Feishu COT — a failed card leaves the standing anchor alone', () => {
  it('opens a card at the same anchor on the next activity after a create failed', async () => {
    const { adapter, cot } = harness();
    cot.createError = new Error('platform refused');

    submitInbound(adapter, LEADER, 'turn-1', anchorAt('oc_team', 'om_1'));
    await settle();
    expect(cot.cards).toHaveLength(0);

    // No new inbound, no new anchor — just the next thing the runtime says.
    cot.createError = null;
    adapter.handle(message(LEADER, 'after the failure'));
    await settle();

    expect(cot.cards).toHaveLength(1);
    expect(cot.cards[0]!.originMessageId).toBe('om_1');
    expect(cotTexts(cot.cards[0]!)).toEqual(['after the failure']);

    await closeWithin(adapter);
  });

  it('opens a card at the same anchor on the next activity after an append failed', async () => {
    const { adapter, cot } = harness();
    cot.appendError = new Error('append refused');

    submitInbound(adapter, LEADER, 'turn-1', anchorAt('oc_team', 'om_1'));
    await settle();
    // The card was created, then abandoned when its first append failed.
    expect(cot.cards).toHaveLength(1);
    expect(cotTexts(cot.cards[0]!)).toEqual([]);

    cot.appendError = null;
    adapter.handle(message(LEADER, 'after the failure'));
    await settle();

    expect(cot.cards).toHaveLength(2);
    expect(cot.cards[1]!.originMessageId).toBe('om_1');
    expect(cotTexts(cot.cards[1]!)).toEqual(['after the failure']);

    await closeWithin(adapter);
  });

  it('still opens nothing for a native end, which is a terminal and not an opening activity', async () => {
    const { adapter, cot } = harness();
    cot.createError = new Error('platform refused');

    submitInbound(adapter, LEADER, 'turn-1', anchorAt('oc_team', 'om_1'));
    await settle();
    expect(cot.cards).toHaveLength(0);

    cot.createError = null;
    adapter.handle(nativeEnd(LEADER, 'completed'));
    await settle();
    expect(cot.cards).toHaveLength(0);

    await closeWithin(adapter);
  });
});

/** The seam is the only thing that decides which Core facts reach a card. */
describe('Feishu COT adapter — default-show, without a source whitelist', () => {
  function adapterHarness(cotReasoning = false): {
    seam: FeishuCotAdapter;
    cot: FakeCotClient;
    lifecycle: OwnedFeishuLifecycle;
  } {
    const cot = createFakeCotClient();
    const lifecycle = createFeishuLifecycle();
    const seam = new FeishuCotAdapter({
      dispatcherId: 'disp-cot',
      channelId: 'chan-cot',
      log: silentLog,
      cotClient: cot,
      lifecycle,
      cotReasoning,
    });
    return { seam, cot, lifecycle };
  }

  it.each(['task', 'task-notification', 'a-future-source'])(
    'shows a %s input body once the recipient has an anchor',
    async (source) => {
      const { seam, cot } = adapterHarness();
      submitInbound(seam, LEADER, 'turn-channel', anchorAt('oc_team', 'om_1'));
      await settle();

      // Another producer submits to the same recipient, and no source whitelist
      // stands between either input and the card.
      seam.handle(input(LEADER, `${source} input`, source));
      seam.handle(message(LEADER, `${source} answer`));
      await settle();

      expectOpeningTexts(cot.cards[0]!, [
        `${source} input`,
        `${source} answer`,
      ]);
      await closeWithin(seam);
    },
  );

  /**
   * An automated push-back is news about work, not a message anyone wrote, and
   * its body is a paragraph of instructions addressed to the model. The card
   * shows the one line that says which producer reported, and the model still
   * receives the whole body — the two are different consumers of one input.
   */
  it.each([
    {
      what: 'a cron fire',
      event: (): TeammateInputEvent =>
        input(LEADER, 'Your scheduled job "nightly" is due …', 'cron'),
      shown: 'CRON TRIGGERED',
    },
    {
      what: 'a restart notice',
      event: (): TeammateInputEvent =>
        input(
          LEADER,
          'The Dreamux dispatcher restarted; your session …',
          'system',
        ),
      shown: 'SYSTEM RESTARTED',
    },
    {
      what: 'a TeamMate completion',
      event: (): TeammateInputEvent =>
        input(
          LEADER,
          'TeamMate tm-scout has finished its task. This is an automated notification …',
          'task-notification',
          null,
          { kind: 'teammate_completion', producer: 'tm-scout' },
        ),
      shown: 'TEAMMATE CALLBACK · tm-scout',
    },
    {
      what: 'a Workflow completion',
      event: (): TeammateInputEvent =>
        input(
          LEADER,
          'Workflow wf_abc123 has completed. This is an automated notification …',
          'task-notification',
          null,
          { kind: 'workflow_completion' },
        ),
      shown: 'WORKFLOW FINISHED',
    },
    {
      what: "a member's message to its leader",
      event: (): TeammateInputEvent =>
        input(
          LEADER,
          'Please review the draft before the handoff.',
          'teammate-message',
          null,
          { kind: 'teammate_message', producer: 'tm-scout' },
        ),
      shown: 'TEAMMATE MESSAGE FROM tm-scout',
    },
  ])('reduces $what to one line on the card', async ({ event, shown }) => {
    const { seam, cot } = adapterHarness();
    submitInbound(seam, LEADER, 'turn-channel', anchorAt('oc_team', 'om_1'));
    await settle();

    seam.handle(event());
    seam.handle(message(LEADER, 'on it'));
    await settle();

    expectOpeningTexts(cot.cards[0]!, [shown, 'on it']);
    await closeWithin(seam);
  });

  /**
   * The label names a direction, not a message kind: only a TeamLeader reads a
   * member's send as a message from that member. Any other recipient sees the
   * body as it was written, exactly as it did before the label existed.
   */
  it('shows a member-message body to a recipient the label does not address', async () => {
    const { seam, cot } = adapterHarness();
    submitInbound(
      seam,
      DISPATCHER,
      'turn-dispatcher',
      anchorAt('oc_dm', 'om_1', chatTarget('oc_dm', 'p2p')),
    );
    await settle();

    seam.handle(
      input(
        DISPATCHER,
        'Please review the draft before the handoff.',
        'teammate-message',
        null,
        { kind: 'teammate_message', producer: 'tm-scout' },
      ),
    );
    await settle();

    expectOpeningTexts(cot.cards[0]!, [
      'Please review the draft before the handoff.',
    ]);
    await closeWithin(seam);
  });

  it('forwards the turn end, which is the only terminal a card has', async () => {
    const { seam, cot } = adapterHarness();
    submitInbound(seam, LEADER, 'turn-1', anchorAt('oc_team', 'om_1'));
    await settle();

    seam.handle(message(LEADER, 'still working'));
    await settle();
    expect(cotTerminal(cot.cards[0]!)).toBeNull();

    seam.handle(nativeEnd(LEADER, 'completed'));
    await settle();
    expect(cotTerminal(cot.cards[0]!)).toBe('done');

    await closeWithin(seam);
  });

  it('keeps the open card alive on continues: true turn.ended while rendering verbose failure reasons and clearing open tool calls', async () => {
    const { seam, cot } = adapterHarness();
    submitInbound(seam, LEADER, 'turn-1', anchorAt('oc_team', 'om_1'));
    await settle();

    // (a) completed + continues: true does NOT close the card.
    seam.handle(nativeEnd(LEADER, 'completed', null, true));
    await settle();
    expect(cot.cards).toHaveLength(1);
    expect(cotTerminal(cot.cards[0]!)).toBeNull();

    // (b) failed + reason + continues: true prints the reason in verbose mode,
    // clears open tool calls, and still keeps the card open.
    seam.handle(toolCall(LEADER, 'call-stale', 'started'));
    await settle();
    expect(cotToolResultCount(cot.cards[0]!)).toBe(0);

    seam.handle(nativeEnd(LEADER, 'failed', 'upstream rate limit', true));
    await settle();
    expect(cot.cards).toHaveLength(1);
    expect(cotTerminal(cot.cards[0]!)).toBeNull();
    expectOpeningTexts(cot.cards[0]!, ['upstream rate limit']);

    // Stale completion for a tool call from the ended turn is dropped after openCalls.clear().
    seam.handle(toolCall(LEADER, 'call-stale', 'completed'));
    await settle();
    expect(cotToolResultCount(cot.cards[0]!)).toBe(0);

    // (c) Subsequent replacement activity lands on the SAME card and a final
    // non-continues turn.ended cleanly closes it.
    seam.handle(message(LEADER, 'replacement turn answer'));
    seam.handle(nativeEnd(LEADER, 'completed'));
    await settle();
    expect(cot.cards).toHaveLength(1);
    expectOpeningTexts(cot.cards[0]!, [
      'upstream rate limit',
      'replacement turn answer',
    ]);
    expect(cotTerminal(cot.cards[0]!)).toBe('done');

    // Also verify a final failed non-continues turn.ended closes a continued card as error.
    submitInbound(seam, LEADER, 'turn-2', anchorAt('oc_team', 'om_2'));
    await settle();
    seam.handle(nativeEnd(LEADER, 'completed', null, true));
    await settle();
    expect(cot.cards).toHaveLength(2);
    expect(cotTerminal(cot.cards[1]!)).toBeNull();

    seam.handle(nativeEnd(LEADER, 'failed', 'gen2 boot failed'));
    await settle();
    expect(cot.cards).toHaveLength(2);
    expectOpeningTexts(cot.cards[1]!, ['gen2 boot failed']);
    expect(cotTerminal(cot.cards[1]!)).toBe('error');

    await closeWithin(seam);
  });

  it('closes open reasoning blocks across continues: true and keeps two runtime generations distinct on one open card', async () => {
    const { seam, cot } = adapterHarness(true);
    submitInbound(seam, LEADER, 'turn-1', anchorAt('oc_team', 'om_1'));
    await settle();

    // Generation 1 emits process-local unique native ids and leaves a
    // reasoning block open when its turn ends with `continues: true`.
    seam.handle(
      reasoning(LEADER, 'pi-gen1-msg-1', 0, 'gen1 thought', 'streaming'),
    );
    seam.handle(toolCall(LEADER, 'call-gen1-1', 'started'));
    seam.handle(toolCall(LEADER, 'call-gen1-1', 'completed'));
    seam.handle(
      activity(LEADER, {
        kind: 'assistant.message',
        occurredAt: 1,
        id: 'pi-gen1-msg-1',
        text: 'gen1 answer',
      }),
    );
    seam.handle(
      activity(LEADER, {
        kind: 'token.usage',
        occurredAt: 1,
        id: 'pi-gen1-turn-1',
        inputTokens: 100,
        outputTokens: 20,
        context: null,
      }),
    );
    // Gen 1 finishes with continues: true — must close Gen 1's unfinished
    // reasoning block without closing the card.
    seam.handle(nativeEnd(LEADER, 'completed', null, true));
    await settle();

    expect(cot.cards).toHaveLength(1);
    expect(cotTerminal(cot.cards[0]!)).toBeNull();
    const eventsAfterGen1 = [...cot.cards[0]!.events];
    const gen1ReasoningStart = eventsAfterGen1.find(
      (event) => event.eventType === 'REASONING_START',
    );
    const gen1ReasoningEnd = eventsAfterGen1.find(
      (event) => event.eventType === 'REASONING_END',
    );
    expect(gen1ReasoningStart).toBeDefined();
    expect(gen1ReasoningEnd).toBeDefined();
    expect(
      (gen1ReasoningEnd!.content as Record<string, unknown>)['messageId'],
    ).toBe(
      (gen1ReasoningStart!.content as Record<string, unknown>)['messageId'],
    );

    // Generation 2 emits its own process-local unique native ids on the same
    // continued card: synthetic live ids (`pi-*`, `unagent-*`, `acp-*`) are
    // instance-scoped per `NativeActivity.id`, while native `toolCallId`
    // cross-generation uniqueness is guaranteed by upstream runtime/model protocols.
    seam.handle(
      reasoning(LEADER, 'pi-gen2-msg-1', 0, 'gen2 thought', 'completed'),
    );
    seam.handle(toolCall(LEADER, 'call-gen2-1', 'started'));
    seam.handle(toolCall(LEADER, 'call-gen2-1', 'completed'));
    seam.handle(
      activity(LEADER, {
        kind: 'assistant.message',
        occurredAt: 2,
        id: 'pi-gen2-msg-1',
        text: 'gen2 answer',
      }),
    );
    seam.handle(
      activity(LEADER, {
        kind: 'token.usage',
        occurredAt: 2,
        id: 'pi-gen2-turn-1',
        inputTokens: 200,
        outputTokens: 40,
        context: null,
      }),
    );
    seam.handle(nativeEnd(LEADER, 'completed'));
    await settle();

    expect(cot.cards).toHaveLength(1);
    const card = cot.cards[0]!;
    expect(cotTerminal(card)).toBe('done');

    const textStartIds = card.events
      .filter((event) => event.eventType === 'TEXT_MESSAGE_START')
      .map(
        (event) =>
          (event.content as Record<string, unknown>)['messageId'] as string,
      );
    expect(textStartIds).toHaveLength(5);
    expect(new Set(textStartIds).size).toBe(textStartIds.length);

    expectOpeningTexts(card, [
      'gen1 answer',
      'ctx n/a | total=120 in=100 out=20',
      'gen2 answer',
      'ctx n/a | total=240 in=200 out=40',
    ]);

    const reasoningStartIds = card.events
      .filter((event) => event.eventType === 'REASONING_START')
      .map(
        (event) =>
          (event.content as Record<string, unknown>)['messageId'] as string,
      );
    expect(reasoningStartIds).toHaveLength(2);
    expect(new Set(reasoningStartIds).size).toBe(2);
    expect(cotReasoningBlocks(card).map((block) => block.text)).toEqual([
      'Thinking...\n\ngen1 thought',
      'Thinking...\n\ngen2 thought',
    ]);

    const toolStartIds = card.events
      .filter((event) => event.eventType === 'TOOL_CALL_START')
      .map(
        (event) =>
          (event.content as Record<string, unknown>)['toolCallId'] as string,
      );
    const toolResults = card.events
      .filter((event) => event.eventType === 'TOOL_CALL_RESULT')
      .map((event) => ({
        messageId: (event.content as Record<string, unknown>)[
          'messageId'
        ] as string,
        toolCallId: (event.content as Record<string, unknown>)[
          'toolCallId'
        ] as string,
      }));
    expect(toolStartIds).toHaveLength(2);
    expect(new Set(toolStartIds).size).toBe(2);
    expect(toolResults.map((result) => result.toolCallId)).toEqual(
      toolStartIds,
    );
    expect(new Set(toolResults.map((result) => result.messageId)).size).toBe(2);

    await closeWithin(seam);
  });

  it('does not disturb an open card when a concurrent inbound registers before Core announces teammate.input', async () => {
    const { seam, cot } = adapterHarness();

    // Turn B is open on Card B (`om_B`).
    submitInbound(seam, LEADER, 'turn-B', anchorAt('oc_team', 'om_B'));
    seam.handle(message(LEADER, 'B answer'));
    await settle();
    expect(cot.cards).toHaveLength(1);
    expect(cot.cards[0]!.originMessageId).toBe('om_B');
    expect(cotTerminal(cot.cards[0]!)).toBeNull();

    // Concurrent inbound C registers its pending anchor (e.g. while Core is
    // still in async transport or `leaderInput` hook). Card B stays active and
    // Card C has NOT opened yet!
    const leaseC = seam.beginInboundSubmission({
      teamName: 'alpha',
      anchor: anchorAt('oc_team', 'om_C'),
      sourceId: 'message-turn-C',
    });
    expect(leaseC).not.toBeNull();
    await settle();
    expect(cot.cards).toHaveLength(1);
    expect(cotTerminal(cot.cards[0]!)).toBeNull();

    // Turn B finishes BEFORE Core announces C -> closes Card B cleanly as done.
    seam.handle(nativeEnd(LEADER, 'completed'));
    await settle();
    expect(cot.cards).toHaveLength(1);
    expect(cotTerminal(cot.cards[0]!)).toBe('done');
    expectOpeningTexts(cot.cards[0]!, ['B answer']);

    // Now Core announces `teammate.input` for C -> Card C opens cleanly under
    // `om_C`, runs C's activity, and finishes cleanly without cross-talk.
    seam.handle(input(LEADER, 'user message C', 'feishu', 'message-turn-C'));
    leaseC!.release();
    seam.handle(message(LEADER, 'C answer'));
    seam.handle(nativeEnd(LEADER, 'completed'));
    await settle();

    expect(cot.cards).toHaveLength(2);
    expect(cot.cards[1]!.originMessageId).toBe('om_C');
    expectOpeningTexts(cot.cards[1]!, ['C answer']);
    expect(cotTerminal(cot.cards[1]!)).toBe('done');

    await closeWithin(seam);
  });

  it('shows an input body whose sourceId this session did not send', async () => {
    const { seam, cot } = adapterHarness();
    submitInbound(seam, LEADER, 'turn-anchor', anchorAt('oc_team', 'om_1'));
    const lease = seam.beginInboundSubmission({
      teamName: 'alpha',
      anchor: anchorAt('oc_team', 'om_2'),
      sourceId: 'message-own',
    });
    seam.handle(
      input(LEADER, 'another producer body', 'task', 'message-other'),
    );
    lease?.release();
    await settle();
    expect(cot.cards).toHaveLength(1);
    expectOpeningTexts(cot.cards[0]!, ['another producer body']);

    await closeWithin(seam);
  });

  it('presents nothing once the session fence is no longer current', async () => {
    const { seam, cot, lifecycle } = adapterHarness();
    submitInbound(seam, LEADER, 'turn-1', anchorAt('oc_team', 'om_1'));
    await settle();

    lifecycle.abort();
    seam.handle(message(LEADER, 'after the fence'));
    seam.handle(nativeEnd(LEADER, 'completed'));
    await settle();

    expectOpeningTexts(cot.cards[0]!, []);
    await closeWithin(seam);
  });

  it('is inert before start and after close', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dreamux-cot-state-'));
    const attachmentCacheDir = await mkdtemp(
      join(tmpdir(), 'dreamux-cot-cache-'),
    );
    const cot = createFakeCotClient();
    const bot = createFakeFeishuBot('cot-lifecycle');
    bot.setCot(cot);
    vi.mocked(createFeishuBot).mockReturnValueOnce(bot);
    const session = new FeishuChannelSession({
      dispatcherId: 'disp-cot',
      channelId: 'chan-cot',
      appId: 'app',
      appSecret: '',
      stateDir,
      attachmentCacheDir,
      log: silentLog,
    });
    let publish: (event: ChannelCoreEvent) => void | Promise<void> = () =>
      undefined;
    let closed = false;
    const inbound: FeishuInboundEvent = {
      messageId: 'om_1',
      chatId: 'oc_team',
      chatType: 'group',
      senderId: 'ou_human',
      senderType: 'user',
      senderName: 'Human',
      messageType: 'text',
      rawContent: JSON.stringify({ text: '@_user_1 hello' }),
      text: '@_user_1 hello',
      resources: [],
      mentions: [
        { key: '@_user_1', name: 'Dreamux', id: { open_id: bot.botOpenId! } },
      ],
      createTime: '1',
      raw: {},
    };
    try {
      await writeFile(
        join(stateDir, 'access.json'),
        JSON.stringify({
          ...defaultDispatcherAccessState(),
          allow_users: ['ou_human'],
          group: {
            policy: 'allowlist',
            allow_chats: ['oc_team'],
            require_mention: true,
          },
        }),
      );
      await session.initialize({
        invoke: {
          invoke: async (command, payload) => {
            if (command !== 'team.submit')
              throw new Error(`unexpected ${command}`);
            const obj = (payload ?? {}) as Record<string, unknown>;
            await publish(
              input(
                LEADER,
                String(obj['text'] ?? ''),
                'feishu',
                typeof obj['source_id'] === 'string' ? obj['source_id'] : null,
              ),
            );
            return { status: 'submitted', turn_id: 'turn-live' };
          },
        },
        events: {
          subscribe(listener) {
            publish = listener;
            return { unsubscribe: () => undefined };
          },
        },
      });
      await session.routing.bind({
        target: chatTarget('oc_team', 'group'),
        teamName: 'alpha',
        display: null,
        spaceId: null,
        rootMessageId: null,
      });
      await expect(bot.inject(inbound)).rejects.toThrow('fake bot not started');
      await publish(message(LEADER, 'before start'));
      await settle();
      expect(cot.cards).toHaveLength(0);
      await session.start();
      await bot.inject({ ...inbound, messageId: 'om_2' });
      // The route acknowledges the event and hands the work to the session.
      await session.lifecycle.drain();
      await settle();
      expect(cot.cards).toHaveLength(1);
      expect(cot.cards[0]!.originMessageId).toBe('om_2');
      await closeWithin(session);
      closed = true;
      expect(cotTerminal(cot.cards[0]!)).toBe('interrupted');
      const eventCount = cot.cards[0]!.events.length;
      await publish(message(LEADER, 'after close'));
      await expect(
        bot.inject({ ...inbound, messageId: 'om_3' }),
      ).rejects.toThrow('fake bot not started');
      await settle();
      expect(cot.cards).toHaveLength(1);
      expect(cot.cards[0]!.events).toHaveLength(eventCount);
    } finally {
      if (!closed) await closeWithin(session);
      await Promise.all([
        rm(stateDir, { recursive: true, force: true }),
        rm(attachmentCacheDir, { recursive: true, force: true }),
      ]);
    }
  });
});
