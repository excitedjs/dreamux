/**
 * Feishu channel session — the inbound message handler, owned by `inbound/`
 * rather than by `session/session.ts` because delivery is Core-facing and
 * transport-shaped (a `FeishuInboundEvent` in, a Command outcome out) while
 * the session class owns bot lifecycle and construction.
 *
 * Owns the full onMessage flow: introduce/trusted-bot injection, the
 * access decisions and send-before-save pairing IO, and the delivery path.
 * Access policy decides whether a message may be interpreted at all; routing then decides where the interpreted message goes,
 * and the two stay separate — an allowed message with no route is not
 * delivered anywhere. `FeishuInboundHandle` is this module's own narrow view
 * of the session — the collaborators an inbound event actually reaches, not
 * the session's full internal bag — so this file is written once against a
 * stable, self-describing parameter instead of a session-shaped grab bag.
 */

import type { DreamuxLogger } from '@excitedjs/dreamux-types';
import type { TransactionalStore } from '@excitedjs/dreamux-utils';
import {
  isBotMentioned,
  isBotSenderType,
  type FeishuInboundEvent,
  type FeishuSendResult,
} from '@excitedjs/feishu-transport';
import type { FeishuBot } from '../bot.js';
import { CHANNEL_SENDER, type FeishuOutbound } from '../outbound/index.js';
import type { FeishuLifecycle } from '../session/lifecycle.js';
import { isFeishuOperationError } from '../feishu-bounded-operation.js';
import { createFeishuInboundWork, runFeishuInboundWork } from './work.js';
import type { FeishuInboundTargeting } from './target.js';
import {
  observeKnownBot,
  trustIntroducedBots,
  trustedBotIds,
  type ChatBotsState,
  type PeerBot,
} from '../chat-bots-store.js';
import {
  detectIntroduce,
  introduceAckText,
  introducedPeers,
} from '../introduce.js';
import {
  detectFeishuSlashCommand,
  type FeishuSlashCommandInvocation,
} from '../feishu-slash-commands.js';
import { PAIRING_TOKEN_REGEX } from '../access/state.js';
import type { GateInbound, GroupGateOverrides } from '../access/gate.js';
import type { FeishuAccess } from '../access/index.js';
import { buildPairingApprovalCard } from '../cards/pairing.js';
import {
  UNMENTIONED_GROUP_CHANNEL_REMINDER,
  describeSubmitOutcome,
  type FeishuExpectedRoute,
  type FeishuInboundDelivery,
  type FeishuSubmitOutcome,
  type SubmitOutcomeMessages,
} from '../feishu-submit.js';
import { messageTarget, type FeishuTarget } from '../routing/target.js';
import {
  buildBatchedSubmission,
  buildSubmission,
  buildVerifiedMentionSubmission,
} from './submission.js';
import type {
  DrainedUnmentionedMessages,
  FeishuUnmentionedGroupBatcher,
  UnmentionedBatch,
  UnmentionedFlushHandle,
} from './unmentioned-batcher.js';

/**
 * The collaborators one accepted inbound event needs, and no more: this is
 * the narrow, inbound-owned replacement for the deleted `SessionHandle` bag
 * (which also carried `askUser`/`extensionAction`, neither ever read on this
 * path). `delivery` is the one seam back into `session/` — routing plan +
 * submission — that this module never bypasses with a concrete session
 * reference, so the dependency direction (inbound → session) stays one way.
 */
export interface FeishuInboundHandle {
  readonly log: DreamuxLogger;
  readonly dispatcherId: string;
  readonly attachmentCacheDir: string;
  readonly bot: FeishuBot;
  readonly access: FeishuAccess;
  readonly groupAccessForTarget: (target: FeishuTarget) => GroupGateOverrides;
  readonly unmentionedBatcher: FeishuUnmentionedGroupBatcher;
  readonly chatBotsStore: TransactionalStore<ChatBotsState>;
  readonly botDisplayName: string;
  readonly targetRouter: FeishuInboundTargeting;
  readonly outbound: FeishuOutbound;
  readonly lifecycle: FeishuLifecycle;
  readonly delivery: FeishuInboundDelivery;
}

const log = (h: FeishuInboundHandle): DreamuxLogger => h.log;

type ClassifiedInbound =
  | { chatType: 'p2p' | 'group'; senderKind: 'human' | 'bot' }
  | { reason: 'unsupported_chat_type' | 'sender_unknown' };

function classifyInbound(event: FeishuInboundEvent): ClassifiedInbound {
  if (event.chatType !== 'p2p' && event.chatType !== 'group') {
    return { reason: 'unsupported_chat_type' };
  }
  if (event.senderType === 'user' && event.senderId !== '') {
    return { chatType: event.chatType, senderKind: 'human' };
  }
  if (isBotSenderType(event.senderType) && event.senderId !== '') {
    return { chatType: event.chatType, senderKind: 'bot' };
  }
  return { reason: 'sender_unknown' };
}

function pairingTokenLogFields(token: string): Record<string, unknown> {
  return {
    pairing_token_len: PAIRING_TOKEN_REGEX.test(token) ? 6 : token.length,
  };
}

/**
 * Best-effort acknowledgement that `/introduce` trusted one or more peer
 * bots. Its only caller is `onMessage` below, and every fact it needs
 * (`outbound`, `log`, `dispatcherId`) is already on this module's own handle,
 * so it stays inbound-local rather than a session method reached back into.
 * It answers the `/introduce` message, so it replies to it: an unaddressed send
 * into a topic chat would open a topic of its own.
 */
async function sendIntroduceAck(
  h: FeishuInboundHandle,
  event: FeishuInboundEvent,
  peers: PeerBot[],
): Promise<void> {
  const text = introduceAckText(peers);
  if (text === null) return;
  let result: FeishuSendResult;
  try {
    result = await h.outbound.sendText({
      chatId: event.chatId,
      text,
      messageId: event.messageId,
      sender: CHANNEL_SENDER,
    });
  } catch (err) {
    log(h).error(
      {
        dispatcher_id: h.dispatcherId,
        chat_id: event.chatId,
        message_id: event.messageId,
        peer_count: peers.length,
        err:
          err instanceof Error
            ? { message: err.message, stack: err.stack }
            : { message: String(err) },
      },
      'introduce ack failed',
    );
    return;
  }
  log(h).info(
    {
      dispatcher_id: h.dispatcherId,
      chat_id: event.chatId,
      message_id: event.messageId,
      peer_count: peers.length,
      message_ids: result.messages.map((m) => m.messageId),
    },
    'introduce ack sent',
  );
}

export async function onMessage(
  h: FeishuInboundHandle,
  event: FeishuInboundEvent,
): Promise<void> {
  // Classify once at the raw Channel boundary. Unknown chat/sender shapes must
  // not be projected into the public gate's `is_bot_sender: false` human
  // precondition, nor reach passive observation, /introduce, or pairing.
  const classification = classifyInbound(event);
  if ('reason' in classification) {
    log(h).info(
      {
        chat_id: event.chatId,
        chat_type: event.chatType,
        sender_id: event.senderId,
        message_id: event.messageId,
        reason: classification.reason,
      },
      'feishu inbound dropped',
    );
    return;
  }

  const inboundTarget = messageTarget({
    chatId: event.chatId,
    chatType: classification.chatType,
    threadId: event.threadId,
  });
  const groupOverrides =
    classification.chatType === 'group'
      ? h.groupAccessForTarget(inboundTarget)
      : undefined;

  const access = await h.access.inboundPolicy(
    {
      chatType: classification.chatType,
      chatId: event.chatId,
      senderId: event.senderId,
    },
    groupOverrides,
  );

  if (
    classification.chatType === 'group' &&
    classification.senderKind === 'bot' &&
    access.observeBots
  ) {
    await observeKnownBot(h.chatBotsStore, event.chatId, {
      openId: event.senderId,
      ...(event.senderName !== '' ? { name: event.senderName } : {}),
    });
  }
  if (detectIntroduce(event.messageType, event.rawContent, event.mentions)) {
    const denyReason = access.introduceDenyReason;
    if (denyReason === null) {
      const peers: PeerBot[] = introducedPeers(event.mentions, h.bot.botOpenId);
      if (peers.length > 0) {
        await trustIntroducedBots(h.chatBotsStore, event.chatId, peers);
        await sendIntroduceAck(h, event, peers);
      }
      log(h).info(
        {
          chat_id: event.chatId,
          sender_id: event.senderId,
          trusted_peers: peers.length,
        },
        'introduce consumed',
      );
      return;
    }
    log(h).info(
      {
        chat_id: event.chatId,
        sender_id: event.senderId,
        message_id: event.messageId,
        reason: denyReason,
      },
      'introduce detected but not authorized',
    );
  }

  const trustedBots =
    classification.chatType === 'group'
      ? await trustedBotIds(h.chatBotsStore, event.chatId)
      : undefined;

  const senderIsBot = classification.senderKind === 'bot';
  const botMentioned = isBotMentioned(event.mentions, h.bot.botOpenId);
  const inbound: GateInbound = {
    chat_type: classification.chatType,
    sender_id: event.senderId,
    chat_id: event.chatId,
    is_bot_sender: senderIsBot,
    trusted_bot:
      senderIsBot && classification.chatType === 'group'
        ? (trustedBots?.has(event.senderId) ?? false)
        : false,
    bot_mentioned: botMentioned,
  };

  const action = await h.access.gate(inbound, groupOverrides);

  if (action.action === 'drop') {
    log(h).info(
      {
        chat_id: event.chatId,
        chat_type: event.chatType,
        sender_id: event.senderId,
        ...(event.senderUnionId !== undefined && event.senderUnionId !== ''
          ? { sender_union_id: event.senderUnionId }
          : {}),
        message_id: event.messageId,
        reason: action.reason,
        context: action.context,
      },
      'feishu inbound dropped',
    );
    return;
  }

  if (action.action === 'pair') {
    const pairAction = action;
    if (pairAction.is_resend && pairAction.prompt_message_id !== undefined) {
      try {
        await h.outbound.sendText({
          chatId: inbound.chat_id,
          text:
            `<at user_id="${inbound.sender_id}"></at>\n` +
            '已有授权卡，请点击已发出的授权卡完成授权。\n' +
            'An approval card already exists. Please use the existing card to authorize access.',
          messageId: pairAction.prompt_message_id,
          sender: CHANNEL_SENDER,
        });
      } catch (err) {
        log(h).error(
          {
            err:
              err instanceof Error
                ? { message: err.message, stack: err.stack }
                : { message: String(err) },
            ...pairingTokenLogFields(pairAction.token),
            prompt_message_id: pairAction.prompt_message_id,
            kind: pairAction.kind,
            chat_id: inbound.chat_id,
          },
          '[feishu-pair] failed to reference existing pairing prompt',
        );
        return;
      }
      await h.access.refreshPairing(pairAction);
      return;
    }

    const card = buildPairingApprovalCard({
      token: pairAction.token,
      botDisplayName: h.botDisplayName,
      requesterOpenId: inbound.sender_id,
    });
    let sentCardMessageId: string | undefined;
    try {
      const sendResult = await h.outbound.sendCard({
        target: {
          chatId: inbound.chat_id,
          ...(event.messageId !== ''
            ? { replyToMessageId: event.messageId }
            : {}),
        },
        sender: CHANNEL_SENDER,
        card,
      });
      sentCardMessageId = sendResult.messages[0]?.messageId;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      log(h).error(
        {
          err: { message, stack },
          ...pairingTokenLogFields(pairAction.token),
          kind: pairAction.kind,
          chat_id: inbound.chat_id,
        },
        '[feishu-pair] failed to send pairing prompt, NOT saving pending entry',
      );
      return;
    }
    await h.access.recordPairingPrompt(inbound, pairAction, sentCardMessageId);
    return;
  }

  // deliver
  const command = detectFeishuSlashCommand({
    messageType: event.messageType,
    rawContent: event.rawContent,
    mentions: event.mentions,
    chatType: classification.chatType,
    botMentioned,
    senderKind: classification.senderKind,
  });
  await deliverAcceptedMessage(h, event, command, inbound, inboundTarget);
}

function unmentionedGroupInbound(event: FeishuInboundEvent): GateInbound {
  return {
    chat_type: 'group',
    sender_id: event.senderId,
    chat_id: event.chatId,
    is_bot_sender: false,
    trusted_bot: false,
    bot_mentioned: false,
  };
}

async function isCurrentlyAuthorized(
  h: FeishuInboundHandle,
  inbound: GateInbound,
  target: FeishuTarget,
): Promise<boolean> {
  const overrides =
    inbound.chat_type === 'group' ? h.groupAccessForTarget(target) : undefined;
  const decision = await h.access.decide(inbound, overrides);
  return decision.action === 'deliver';
}

async function filterAuthorizedUnmentioned(
  h: FeishuInboundHandle,
  events: readonly FeishuInboundEvent[],
  target: FeishuTarget,
): Promise<FeishuInboundEvent[]> {
  const allowed: FeishuInboundEvent[] = [];
  for (const event of events) {
    if (
      await isCurrentlyAuthorized(h, unmentionedGroupInbound(event), target)
    ) {
      allowed.push(event);
    }
  }
  return allowed;
}

/** Flush an aggregated batch of unmentioned human group messages as one turn. */
export async function deliverUnmentionedBatch(
  h: FeishuInboundHandle,
  batch: UnmentionedBatch,
  handle: UnmentionedFlushHandle,
): Promise<void> {
  if (batch.events.length === 0) return;
  const work = createFeishuInboundWork(h.lifecycle);
  const canDeliverBatch = (): boolean =>
    handle.isValid() &&
    (batch.target.kind !== 'topic' || h.delivery.isBoundTarget(batch.target)) &&
    h.delivery.boundTeamName(batch.target) === batch.expectedTeamName;
  try {
    work.assertSessionActive();
    if (!canDeliverBatch()) return;
    const authorized = await filterAuthorizedUnmentioned(
      h,
      batch.events,
      batch.target,
    );
    work.assertSessionActive();
    if (authorized.length === 0 || !canDeliverBatch()) return;
    const latestEvent = authorized[authorized.length - 1]!;
    const effectiveBatch: UnmentionedBatch = {
      ...batch,
      events: authorized,
    };
    const built =
      authorized.length === 1 && batch.omittedCount === 0
        ? await buildSubmission(
            h,
            latestEvent,
            work,
            batch.target,
            UNMENTIONED_GROUP_CHANNEL_REMINDER,
          )
        : await buildBatchedSubmission(h, effectiveBatch, work);
    work.assertSessionActive();
    if (!canDeliverBatch()) return;
    const stillAuthorized = await filterAuthorizedUnmentioned(
      h,
      authorized,
      batch.target,
    );
    // Final synchronous guard right after the last async auth check: no await
    // occurs between this check and `deliver` so route changes cannot race in.
    work.assertSessionActive();
    if (!canDeliverBatch() || stillAuthorized.length !== authorized.length) {
      return;
    }
    const outcome = await h.delivery.deliver({
      target: batch.target,
      canProvision: false,
      expectedRoute:
        batch.expectedTeamName === null
          ? { kind: 'dispatcher' }
          : { kind: 'bound', teamName: batch.expectedTeamName },
      allowDispatcherFallback: false,
      submission: built.submission,
    });
    reportDelivery(h, latestEvent, outcome);
    if (outcome.status === 'submitted' && built.clearBaseline !== null) {
      await built.clearBaseline();
    }
  } catch (error) {
    if (!isFeishuOperationError(error, 'aborted')) throw error;
  } finally {
    work.dispose();
  }
}

async function isGroupStillValid(
  h: FeishuInboundHandle,
  event: FeishuInboundEvent,
  inbound: GateInbound,
  target: FeishuTarget,
  canProvision: boolean,
  expectedRoute: FeishuExpectedRoute | undefined,
): Promise<boolean> {
  if (inbound.chat_type !== 'group') return true;
  if (
    !(await isCurrentlyAuthorized(h, inbound, target)) ||
    (expectedRoute !== undefined &&
      !h.delivery.matchesExpectedRoute(target, canProvision, expectedRoute))
  ) {
    log(h).info(
      {
        chat_id: event.chatId,
        sender_id: event.senderId,
        message_id: event.messageId,
        reason: 'authorization_changed_before_delivery',
      },
      'feishu inbound dropped',
    );
    return false;
  }
  return true;
}

async function restoreDrainedIfEligible(
  h: FeishuInboundHandle,
  target: FeishuTarget,
  drained: DrainedUnmentionedMessages | null,
): Promise<void> {
  if (drained === null || drained.events.length === 0) return;
  if (target.kind === 'topic' && !h.delivery.isBoundTarget(target)) return;
  if (h.delivery.boundTeamName(target) !== drained.expectedTeamName) return;
  const eligible = await filterAuthorizedUnmentioned(h, drained.events, target);
  if (eligible.length === 0) return;
  if (h.delivery.boundTeamName(target) !== drained.expectedTeamName) return;
  h.unmentionedBatcher.restore(target, {
    expectedTeamName: drained.expectedTeamName,
    events: eligible,
    ...(drained.entries !== undefined ? { entries: drained.entries } : {}),
    omittedCount: drained.omittedCount,
  });
}

async function deliverAcceptedMessage(
  h: FeishuInboundHandle,
  acceptedEvent: FeishuInboundEvent,
  command: FeishuSlashCommandInvocation | null,
  inbound: GateInbound,
  inboundTarget: FeishuTarget,
): Promise<void> {
  const work = createFeishuInboundWork(h.lifecycle);
  const isUnmentionedGroupMessage =
    command === null && inbound.chat_type === 'group' && !inbound.bot_mentioned;
  const releasePendingEnqueue = isUnmentionedGroupMessage
    ? h.unmentionedBatcher.beginPendingEnqueue(inboundTarget)
    : null;
  let drainedToRestore: DrainedUnmentionedMessages | null = null;
  let restoreTarget: FeishuTarget = inboundTarget;
  try {
    work.assertSessionActive();
    let drained: DrainedUnmentionedMessages | null = null;
    if (
      command === null &&
      inbound.chat_type === 'group' &&
      inbound.bot_mentioned
    ) {
      const earlierEnqueues =
        h.unmentionedBatcher.snapshotPendingEnqueues(inboundTarget);
      if (earlierEnqueues !== null) {
        await runFeishuInboundWork(work, () => earlierEnqueues);
        work.assertSessionActive();
      }
      drained = h.unmentionedBatcher.drain(inboundTarget);
      drainedToRestore = drained;
    }
    const route = await runFeishuInboundWork(work, () =>
      h.targetRouter.projectInbound(acceptedEvent, work.signal),
    );
    restoreTarget = route.target;
    work.assertSessionActive();
    if (
      isUnmentionedGroupMessage &&
      route.target.kind === 'topic' &&
      !h.delivery.isBoundTarget(route.target)
    ) {
      log(h).debug(
        {
          chat_id: acceptedEvent.chatId,
          thread_id: route.target.threadId,
          sender_id: acceptedEvent.senderId,
          message_id: acceptedEvent.messageId,
          reason: 'group_unbound_topic_not_mentioned',
        },
        'feishu inbound dropped',
      );
      return;
    }
    if (
      !(await isGroupStillValid(
        h,
        acceptedEvent,
        inbound,
        route.target,
        route.canProvision,
        undefined,
      ))
    ) {
      return;
    }
    work.assertSessionActive();
    const expectedRoute: FeishuExpectedRoute | undefined =
      inbound.chat_type === 'group'
        ? h.delivery.expectedRoute(route.target, route.canProvision)
        : undefined;
    await h.delivery.learnTopicRoot({
      target: route.target,
      messageId: acceptedEvent.messageId,
      rootId: acceptedEvent.rootId,
    });
    work.assertSessionActive();
    if (
      !(await isGroupStillValid(
        h,
        acceptedEvent,
        inbound,
        route.target,
        route.canProvision,
        expectedRoute,
      ))
    ) {
      return;
    }
    work.assertSessionActive();
    if (command !== null) {
      const reply = await h.delivery.command({
        command,
        target: route.target,
        canProvision: route.canProvision,
        messageId: acceptedEvent.messageId,
        ...(expectedRoute !== undefined ? { expectedRoute } : {}),
      });
      work.assertSessionActive();
      if (reply.kind === 'text') {
        await h.outbound.sendText({
          chatId: acceptedEvent.chatId,
          text: reply.text,
          messageId: acceptedEvent.messageId,
          sender: CHANNEL_SENDER,
        });
      } else if (reply.kind === 'card') {
        await h.outbound.sendCard({
          target: {
            chatId: acceptedEvent.chatId,
            replyToMessageId: acceptedEvent.messageId,
          },
          sender: CHANNEL_SENDER,
          card: reply.card,
          signal: work.signal,
        });
      }
      return;
    }
    if (isUnmentionedGroupMessage) {
      h.unmentionedBatcher.enqueue(
        route.target,
        h.delivery.boundTeamName(route.target),
        acceptedEvent,
      );
      return;
    }
    if (inbound.chat_type === 'group') {
      await runFeishuInboundWork(work, () =>
        h.unmentionedBatcher.waitForInFlight(route.target),
      );
      work.assertSessionActive();
      if (
        !(await isGroupStillValid(
          h,
          acceptedEvent,
          inbound,
          route.target,
          route.canProvision,
          expectedRoute,
        ))
      ) {
        return;
      }
      work.assertSessionActive();
    }
    const built = await buildVerifiedMentionSubmission({
      h,
      acceptedEvent,
      work,
      target: route.target,
      isGroup: inbound.chat_type === 'group',
      drained,
      currentTeam: h.delivery.boundTeamName(route.target),
      routeEpoch: () => h.unmentionedBatcher.routeEpoch(),
      filterAuthorized: (events) =>
        filterAuthorizedUnmentioned(h, events, route.target),
      isMentionStillValid: () =>
        isGroupStillValid(
          h,
          acceptedEvent,
          inbound,
          route.target,
          route.canProvision,
          expectedRoute,
        ),
    });
    if (built === null) return;
    drainedToRestore = null;
    const outcome = await h.delivery.deliver({
      target: route.target,
      canProvision: route.canProvision,
      ...(expectedRoute !== undefined ? { expectedRoute } : {}),
      ...(inbound.chat_type === 'group'
        ? {
            canFallbackToDispatcher: () =>
              isCurrentlyAuthorized(h, inbound, route.target),
          }
        : {}),
      submission: built.submission,
    });

    reportDelivery(h, acceptedEvent, outcome);
    if (outcome.status === 'unsubmitted' || outcome.status === 'rejected') {
      await h.outbound.sendText({
        chatId: acceptedEvent.chatId,
        text:
          'Could not start a Team for this conversation. ' +
          'The reason is in the Dreamux log.',
        messageId: acceptedEvent.messageId,
        sender: CHANNEL_SENDER,
      });
      return;
    }
    if (outcome.status === 'submitted' && built.clearBaseline !== null) {
      await built.clearBaseline();
    }
  } catch (error) {
    if (!isFeishuOperationError(error, 'aborted')) throw error;
  } finally {
    releasePendingEnqueue?.();
    if (drainedToRestore !== null && h.lifecycle.isLive()) {
      await restoreDrainedIfEligible(h, restoreTarget, drainedToRestore).catch(
        () => undefined,
      );
    }
    work.dispose();
  }
}

/**
 * What this Channel says about a message it accepted.
 *
 * Every non-provisioning plan is delivered to someone — a bound Team's
 * TeamLeader, or the Dispatcher Agent — so what is reported here is only how
 * Core answered, never whether the message found a recipient. A provisioning
 * run that produced no recipient is reported here with its reason; the caller
 * posts the fixed failure notice separately, without echoing that reason.
 */
function reportDelivery(
  h: FeishuInboundHandle,
  event: FeishuInboundEvent,
  outcome: FeishuSubmitOutcome,
): void {
  const scope = {
    dispatcher_id: h.dispatcherId,
    chat_id: event.chatId,
    sender_id: event.senderId,
    message_id: event.messageId,
  };
  const report = describeSubmitOutcome(outcome);
  log(h)[report.level](
    { ...scope, ...report.fields },
    INBOUND_DELIVERY_MESSAGES[report.kind],
  );
}

/** The chat path's words for each outcome. The classification is shared. */
const INBOUND_DELIVERY_MESSAGES: SubmitOutcomeMessages = {
  submitted: 'feishu inbound submitted',
  appended: 'feishu inbound was appended without opening a turn',
  not_admitted: 'feishu inbound not admitted',
  rejected: 'feishu inbound was rejected before admission',
  ambiguous: 'feishu inbound admission was ambiguous; not replaying',
  failed: 'failed to submit feishu inbound',
  not_attempted: 'feishu inbound was not attempted; the session closed',
};
