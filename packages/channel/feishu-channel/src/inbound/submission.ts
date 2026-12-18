/**
 * Builds structured Feishu chat submissions from accepted inbound events
 * (single messages, drained `<recent-group-messages>` context, and aggregated
 * unmentioned batches), handling sender-name enrichment, message reread,
 * attachment downloads, and one-shot trusted-bot baselines.
 */
import type { DreamuxLogger } from '@excitedjs/dreamux-types';
import type { TransactionalStore } from '@excitedjs/dreamux-utils';
import {
  isBotSenderType,
  type FeishuInboundEvent,
} from '@excitedjs/feishu-transport';

import type { FeishuBot } from '../bot.js';
import {
  clearBaselineIfCurrent,
  listChatBots,
  pendingBaseline,
  type ChatBotsState,
  type PeerBot,
} from '../chat-bots-store.js';
import { isFeishuOperationError } from '../feishu-bounded-operation.js';
import {
  CHANNEL_REMINDER,
  UNMENTIONED_GROUP_CHANNEL_REMINDER,
  chatSubmission,
  describeSubmitOutcome,
  type FeishuChatSubmission,
  type FeishuSubmitOutcome,
  type SubmitOutcomeMessages,
} from '../feishu-submit.js';
import type { FeishuTarget } from '../routing/target.js';
import { formatFeishuMessageForRuntime } from './attachments.js';
import { enrichFeishuInbound } from './enrich.js';
import {
  formatBatchedMessageBlock,
  renderCappedBatchBlocks,
  type DrainedUnmentionedMessages,
  type UnmentionedBatch,
} from './unmentioned-batcher.js';
import { runFeishuInboundWork, type FeishuInboundWorkContext } from './work.js';

const FEISHU_USER_NAME_LOOKUP_TIMEOUT_MS = 2_000;

export interface FeishuSubmissionBuilderHandle {
  readonly log: DreamuxLogger;
  readonly attachmentCacheDir: string;
  readonly bot: FeishuBot;
  readonly chatBotsStore: TransactionalStore<ChatBotsState>;
}

export interface BuiltFeishuSubmission {
  readonly submission: FeishuChatSubmission;
  readonly clearBaseline: (() => Promise<void>) | null;
}

async function enrichSenderName(
  h: FeishuSubmissionBuilderHandle,
  event: FeishuInboundEvent,
  work: FeishuInboundWorkContext,
): Promise<FeishuInboundEvent> {
  work.assertSessionActive();
  if (event.senderName !== '') return event;

  if (isBotSenderType(event.senderType)) {
    const listing = await listChatBots(h.chatBotsStore, event.chatId);
    work.assertSessionActive();
    const known = [...listing.trusted, ...listing.known].find(
      (bot) => bot.openId === event.senderId && bot.name !== undefined,
    );
    return known?.name === undefined
      ? event
      : { ...event, senderName: known.name };
  }

  if (event.senderId === '' || h.bot.resolveUserName === undefined)
    return event;
  const remaining = work.remainingTimeMs();
  if (remaining === 0) return event;
  try {
    const name = await runFeishuInboundWork(
      work,
      () =>
        h.bot.resolveUserName?.(event.senderId) ?? Promise.resolve(undefined),
      Date.now() + Math.min(FEISHU_USER_NAME_LOOKUP_TIMEOUT_MS, remaining),
    );
    return name === undefined || name === ''
      ? event
      : { ...event, senderName: name };
  } catch (error) {
    if (isFeishuOperationError(error, 'aborted')) throw error;
    return event;
  }
}

async function formatEventEntry(
  h: FeishuSubmissionBuilderHandle,
  rawEvent: FeishuInboundEvent,
  work: FeishuInboundWorkContext,
  trustedBots?: PeerBot[],
): Promise<{
  event: FeishuInboundEvent;
  attrs: Record<string, string>;
  body: string;
  groupBotsRendered: boolean;
}> {
  const namedEvent = await enrichSenderName(h, rawEvent, work);
  const event = await enrichFeishuInbound(namedEvent, h.bot, work, h.log);
  work.assertSessionActive();
  const formatted = await formatFeishuMessageForRuntime(event, {
    cacheDir: h.attachmentCacheDir,
    resourceFetcher: h.bot,
    work,
    ...(trustedBots !== undefined ? { trustedBots } : {}),
  });
  work.assertSessionActive();
  return {
    event,
    attrs: Object.fromEntries(formatted.attrs),
    body: formatted.body,
    groupBotsRendered: formatted.groupBotsRendered,
  };
}

export async function buildBatchedSubmission(
  h: FeishuSubmissionBuilderHandle,
  batch: UnmentionedBatch,
  work: FeishuInboundWorkContext,
): Promise<BuiltFeishuSubmission> {
  const latestRaw = batch.events[batch.events.length - 1]!;
  const pending = await pendingBaseline(h.chatBotsStore, latestRaw.chatId);
  const injectBots = pending.needsBaseline && pending.trusted.length > 0;
  const blocks: string[] = [];
  let latestFormatted!: Awaited<ReturnType<typeof formatEventEntry>>;
  for (let i = 0; i < batch.events.length; i += 1) {
    const isLast = i === batch.events.length - 1;
    const entry = await formatEventEntry(
      h,
      batch.events[i]!,
      work,
      isLast && injectBots ? pending.trusted : undefined,
    );
    blocks.push(formatBatchedMessageBlock(entry.attrs, entry.body));
    if (isLast) latestFormatted = entry;
  }
  const rendered = renderCappedBatchBlocks(blocks, batch.omittedCount);
  const clearBaseline =
    injectBots && latestFormatted.groupBotsRendered
      ? async (): Promise<void> =>
          clearBaselineIfCurrent(
            h.chatBotsStore,
            latestRaw.chatId,
            pending.generation,
          )
      : null;
  return {
    submission: chatSubmission({
      attrs: {
        ...latestFormatted.attrs,
        batched_messages: String(rendered.keptCount),
      },
      text: rendered.text,
      sourceId: latestFormatted.event.messageId,
      reminder: UNMENTIONED_GROUP_CHANNEL_REMINDER,
      anchor: {
        chatId: latestFormatted.event.chatId,
        messageId: latestFormatted.event.messageId,
        target: batch.target,
      },
    }),
    clearBaseline,
  };
}

export async function buildVerifiedMentionSubmission(input: {
  h: FeishuSubmissionBuilderHandle;
  acceptedEvent: FeishuInboundEvent;
  work: FeishuInboundWorkContext;
  target: FeishuTarget;
  isGroup: boolean;
  mentioned?: boolean;
  drained: DrainedUnmentionedMessages | null;
  currentTeam: string | null;
  routeEpoch: () => number;
  filterAuthorized: (
    events: readonly FeishuInboundEvent[],
  ) => Promise<FeishuInboundEvent[]>;
  isMentionStillValid: () => Promise<boolean>;
}): Promise<BuiltFeishuSubmission | null> {
  const { h, acceptedEvent, work, target, drained, currentTeam } = input;
  const mentioned = input.mentioned === true;
  let validDrained: DrainedUnmentionedMessages | null =
    drained !== null && drained.expectedTeamName === currentTeam
      ? {
          expectedTeamName: drained.expectedTeamName,
          events: await input.filterAuthorized(drained.events),
          omittedCount: drained.omittedCount,
        }
      : null;
  if (validDrained !== null && validDrained.events.length === 0) {
    validDrained = null;
  }
  let built = await buildSubmission(
    h,
    acceptedEvent,
    work,
    target,
    CHANNEL_REMINDER,
    validDrained,
    mentioned,
  );
  work.assertSessionActive();
  let verifiedAtEpoch = input.routeEpoch();
  if (
    input.isGroup &&
    validDrained !== null &&
    validDrained.events.length > 0
  ) {
    verifiedAtEpoch = input.routeEpoch();
    const still = await input.filterAuthorized(validDrained.events);
    work.assertSessionActive();
    if (
      still.length !== validDrained.events.length ||
      input.routeEpoch() !== verifiedAtEpoch
    ) {
      validDrained =
        still.length > 0 ? { ...validDrained, events: still } : null;
      built = await buildSubmission(
        h,
        acceptedEvent,
        work,
        target,
        CHANNEL_REMINDER,
        validDrained,
        mentioned,
      );
      work.assertSessionActive();
      if (validDrained !== null && validDrained.events.length > 0) {
        verifiedAtEpoch = input.routeEpoch();
        const rechecked = await input.filterAuthorized(validDrained.events);
        work.assertSessionActive();
        if (
          rechecked.length !== validDrained.events.length ||
          input.routeEpoch() !== verifiedAtEpoch
        ) {
          validDrained = null;
          built = await buildSubmission(
            h,
            acceptedEvent,
            work,
            target,
            CHANNEL_REMINDER,
            null,
            mentioned,
          );
          work.assertSessionActive();
          verifiedAtEpoch = input.routeEpoch();
        }
      }
    }
  }
  if (!(await input.isMentionStillValid())) return null;
  // Synchronous epoch check right after the final mention auth await: if a
  // same-Team trust/access policy change landed during that await, strip the
  // stale drained prefix rather than delivering unverified drained content.
  if (
    input.isGroup &&
    validDrained !== null &&
    validDrained.events.length > 0 &&
    input.routeEpoch() !== verifiedAtEpoch
  ) {
    built = await buildSubmission(
      h,
      acceptedEvent,
      work,
      target,
      CHANNEL_REMINDER,
      null,
      mentioned,
    );
    work.assertSessionActive();
    if (!(await input.isMentionStillValid())) return null;
  }
  return built;
}

export async function buildSubmission(
  h: FeishuSubmissionBuilderHandle,
  acceptedEvent: FeishuInboundEvent,
  work: FeishuInboundWorkContext,
  target: FeishuTarget,
  reminder: string = CHANNEL_REMINDER,
  drained?: DrainedUnmentionedMessages | null,
  mentioned: boolean = false,
): Promise<BuiltFeishuSubmission> {
  const pending =
    acceptedEvent.chatType === 'group'
      ? await pendingBaseline(h.chatBotsStore, acceptedEvent.chatId)
      : null;
  const injectBots =
    pending !== null && pending.needsBaseline && pending.trusted.length > 0;
  let prefix = '';
  if (drained !== null && drained !== undefined && drained.events.length > 0) {
    const recentBlocks: string[] = [];
    for (const recentEvent of drained.events) {
      const recentEntry = await formatEventEntry(h, recentEvent, work);
      recentBlocks.push(
        formatBatchedMessageBlock(recentEntry.attrs, recentEntry.body),
      );
    }
    const capped = renderCappedBatchBlocks(recentBlocks, drained.omittedCount);
    prefix = `<recent-group-messages>\n${capped.text}\n</recent-group-messages>\n\n`;
  }
  const entry = await formatEventEntry(
    h,
    acceptedEvent,
    work,
    injectBots ? pending.trusted : undefined,
  );
  const clearBaseline =
    injectBots && pending !== null && entry.groupBotsRendered
      ? async (): Promise<void> =>
          clearBaselineIfCurrent(
            h.chatBotsStore,
            entry.event.chatId,
            pending.generation,
          )
      : null;
  return {
    submission: chatSubmission({
      attrs: entry.attrs,
      text: `${prefix}${entry.body}`,
      sourceId: entry.event.messageId,
      reminder,
      ...(mentioned ? { mentioned: true } : {}),
      anchor: {
        chatId: entry.event.chatId,
        messageId: entry.event.messageId,
        target,
      },
    }),
    clearBaseline,
  };
}

const INBOUND_DELIVERY_MESSAGES: SubmitOutcomeMessages = {
  submitted: 'feishu inbound submitted',
  appended: 'feishu inbound was appended without opening a turn',
  not_admitted: 'feishu inbound not admitted',
  rejected: 'feishu inbound was rejected before admission',
  ambiguous: 'feishu inbound admission was ambiguous; not replaying',
  failed: 'failed to submit feishu inbound',
  not_attempted: 'feishu inbound was not attempted; the session closed',
};

export function reportInboundDelivery(
  h: Pick<FeishuSubmissionBuilderHandle, 'log'> & {
    readonly dispatcherId: string;
  },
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
  h.log[report.level](
    { ...scope, ...report.fields },
    INBOUND_DELIVERY_MESSAGES[report.kind],
  );
}
