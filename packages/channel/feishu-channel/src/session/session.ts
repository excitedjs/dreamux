/**
 * The live Feishu session: this Channel's whole authority, in one object.
 *
 * It owns external transport, message interpretation, access and trust policy,
 * its own routing document, its own Collaboration Space policy, the automatic
 * provisioning it runs in memory, and the visible-message anchors its cards
 * hang under. What it hands Core is a body and, when its own routing chose a
 * Team, that Team's name; what it takes from Core is an admission result and a
 * live event stream.
 *
 * The lifecycle is deliberately three calls. `initialize` loads durable state
 * and subscribes without opening the platform, which is what makes
 * "subscribed before anything is admitted" provable rather than hopeful.
 * `start` opens the platform and lets messages in. `close` fences, drains this
 * Channel's own commit queue, and releases the bot.
 *
 * This object composes and closes collaborators. The submitter owns the
 * liveness/anchor/Core admission operation; the inbound router owns delivery
 * and slash-command routing. Card actions own ask-user IO and observe registry
 * expiry. MCP tools receive a single view of those actual owners.
 */
import { FeishuInboundRouter } from '../inbound/router.js';
import { FeishuTeamSubmitter } from './submitter.js';
import { join } from 'node:path';

import type {
  ChannelCorePort,
  ChannelEventSubscription,
  DreamuxLogger,
} from '@excitedjs/dreamux-types';
import { errorInfo, TransactionalStore } from '@excitedjs/dreamux-utils';
import { FeishuAccess } from '../access/index.js';
import {
  createAskUserRegistry,
  type AskUserRegistry,
} from '../ask-user/registry.js';
import type { FeishuBot, FeishuInboundRoutes } from '../bot.js';
import { createFeishuBot } from '../bot.js';
import {
  CHAT_BOTS_FILENAME,
  loadChatBots,
  recordBotAdded,
  type ChatBotsState,
} from '../chat-bots-store.js';
import { FeishuCotAdapter, type FeishuTeamCotMode } from '../cot/adapter.js';
import { FeishuCoreCommands } from '../feishu-core-commands.js';
import { FeishuDocumentComments } from '../feishu-document-comments.js';
import {
  buildInstanceApi,
  FeishuExtensionRegistry,
  FeishuSessionExtensions,
} from '../feishu-extensions.js';
import { FeishuProvisioning } from '../feishu-provisioning.js';
import { errorMessage } from '../feishu-submit.js';
import type { FeishuCotControl } from '../feishu-slash-commands.js';
import {
  deliverUnmentionedBatch,
  onMessage,
  type FeishuInboundHandle,
} from '../inbound/pipeline.js';
import { FeishuInboundReactions } from '../inbound/reactions.js';
import { FeishuInboundTargeting } from '../inbound/target.js';
import { FeishuUnmentionedGroupBatcher } from '../inbound/unmentioned-batcher.js';
import { FeishuOutbound } from '../outbound/index.js';
import { FeishuRouting } from '../routing/index.js';
import { FeishuBindingOperations } from '../routing/operations.js';
import type {
  FeishuListChatBotsResult,
  FeishuToolSession,
  WireChatBot,
} from '../tools/types.js';
import { FeishuCardActions } from './card-actions.js';
import {
  createFeishuLifecycle,
  type OwnedFeishuLifecycle,
} from './lifecycle.js';

/**
 * Logger shape used throughout the Feishu channel session — pino-style,
 * fields-first, matching the neutral `DreamuxLogger` contract from the host.
 */
export type ChannelLogger = DreamuxLogger;
export type { FeishuListChatBotsResult, WireChatBot };

export interface FeishuChannelSessionOptions {
  cardMode?: import('../provider.js').FeishuCardMode;
  /**
   * The owning dispatcher id — used for log fields, and, for an extension's
   * state root only, as a path segment under the Feishu plugin's own state
   * directory (that directory is plugin-scoped, not dispatcher-scoped, so
   * Feishu supplies the dispatcher scoping under it itself).
   */
  dispatcherId: string;
  /** This session's dispatcher-local channel id; its routing document's key. */
  channelId: string;
  /** Feishu bot app id (host resolves it from config). */
  appId: string;
  /** Feishu bot app secret (empty string skips auth in tests). */
  appSecret: string;
  /**
   * The dispatcher's durable state directory. The session derives its access,
   * chat-bots, and routing files under it — supplied by the host so the package
   * owns no Dreamux state-layout contract.
   */
  stateDir: string;
  /** The dispatcher's inbound-attachment cache directory (host-supplied). */
  attachmentCacheDir: string;
  /** The host's neutral logger, handed straight to the transport. */
  log: DreamuxLogger;
  /**
   * Whether native reasoning reaches this channel's COT cards. The provider
   * normalizes the operator's `cot.reasoning`; a direct constructor that omits
   * it gets the product default, which is off.
   */
  cotReasoning?: boolean;
  /** Minimum interval (ms) between consecutive unmentioned group flushes per conversation. */
  unmentionedCooldownMs?: number;
  /** The Feishu extensions this session runs; none when omitted. */
  extensions?: FeishuExtensionRegistry;
}

export class FeishuChannelSession {
  readonly bot: FeishuBot;
  readonly routing: FeishuRouting;
  private readonly targetRouter: FeishuInboundTargeting;
  private readonly outbound: FeishuOutbound;
  private readonly cot: FeishuCotAdapter;
  private readonly inboundReactions: FeishuInboundReactions;
  private readonly bindings: FeishuBindingOperations;
  private readonly commands: FeishuCoreCommands;
  private readonly provisioning: FeishuProvisioning;
  private readonly docComments: FeishuDocumentComments;
  readonly extensions: FeishuSessionExtensions;
  private readonly cardActions: FeishuCardActions;
  private readonly _chatBotsStore: TransactionalStore<ChatBotsState>;
  private readonly access: FeishuAccess;
  /**
   * This session's one liveness value, built once here rather than lazily at
   * `initialize()`: every collaborator built in this constructor closes over
   * it directly, so nothing needs a null-object stand-in for "not started
   * yet" — `initialized` below is the only phase flag this class keeps.
   */
  readonly lifecycle: OwnedFeishuLifecycle;
  private readonly askUser: AskUserRegistry;
  private initialized = false;
  private subscription: ChannelEventSubscription | undefined;
  private readonly router: FeishuInboundRouter;
  private readonly unmentionedBatcher: FeishuUnmentionedGroupBatcher;
  readonly tools: FeishuToolSession;

  constructor(private readonly opts: FeishuChannelSessionOptions) {
    this.lifecycle = createFeishuLifecycle();
    this.askUser = createAskUserRegistry();
    this.bot = createFeishuBot({
      appId: opts.appId,
      appSecret: opts.appSecret,
      logger: opts.log,
    });
    this.targetRouter = new FeishuInboundTargeting({
      chatModes: this.bot,
      log: opts.log,
    });
    // Loaded at the first peer-bot operation, not here — a corrupt or
    // unreadable file is not security-critical, so nothing about session
    // start depends on this store's first read.
    this._chatBotsStore = new TransactionalStore({
      path: join(opts.stateDir, CHAT_BOTS_FILENAME),
      load: () => loadChatBots(opts.stateDir),
    });
    // Like `_chatBotsStore`, not loaded here — `FeishuAccess` defers its own
    // first read (see its constructor).
    this.access = new FeishuAccess({
      stateDir: opts.stateDir,
      dispatcherId: opts.dispatcherId,
      log: opts.log,
    });
    this.routing = new FeishuRouting({
      dispatcherId: opts.dispatcherId,
      channelId: opts.channelId,
      stateDir: opts.stateDir,
    });
    this.inboundReactions = new FeishuInboundReactions({
      bot: this.bot,
      log: opts.log,
      dispatcherId: opts.dispatcherId,
    });
    this.outbound = new FeishuOutbound({
      channelId: opts.channelId,
      bot: this.bot,
      log: opts.log,
      dispatcherId: opts.dispatcherId,
      lifecycle: this.lifecycle,
      routing: this.routing,
      onReplySent: (notice) => {
        if (notice.replyToMessageId !== undefined) {
          this.inboundReactions.clearMessage(notice.replyToMessageId);
        }
        if (!notice.explicitReply && notice.teamName !== null) {
          this.inboundReactions.clearTeamChatInProgress(
            notice.teamName,
            notice.chatId,
          );
        }
      },
    });
    this.cot = new FeishuCotAdapter({
      dispatcherId: opts.dispatcherId,
      channelId: opts.channelId,
      log: opts.log,
      cotClient: this.bot.cot,
      lifecycle: this.lifecycle,
      cotReasoning: opts.cotReasoning === true,
      teamCotMode: (teamName, chatId) => this.teamCotMode(teamName, chatId),
    });
    this.commands = new FeishuCoreCommands();
    const submitter = new FeishuTeamSubmitter({
      lifecycle: this.lifecycle,
      cot: this.cot,
      commands: this.commands,
      reactions: this.inboundReactions,
      isCotOff: (teamName, chatId) =>
        this.teamCotMode(teamName, chatId) === 'off',
    });
    this.unmentionedBatcher = new FeishuUnmentionedGroupBatcher({
      ...(opts.unmentionedCooldownMs !== undefined
        ? { cooldownMs: opts.unmentionedCooldownMs }
        : {}),
      onFlush: (batch, handle) => {
        if (!this.lifecycle.isLive()) return;
        const last = batch.events[batch.events.length - 1];
        return this.runDetachedInbound(
          this.resolveIdentityThen(() =>
            deliverUnmentionedBatch(this.inboundHandle(), batch, handle),
          ),
          {
            chat_id: batch.target.chatId,
            message_id: last?.messageId,
            batched_messages: batch.events.length,
          },
        );
      },
    });
    this.bindings = new FeishuBindingOperations({
      dispatcherId: opts.dispatcherId,
      channelId: opts.channelId,
      log: opts.log,
      routing: this.routing,
      cot: this.cot,
      commands: this.commands,
      access: this.access,
      ...(opts.unmentionedCooldownMs !== undefined
        ? { defaultUnmentionedCooldownMs: opts.unmentionedCooldownMs }
        : {}),
      onRouteChanged: (chatId) => this.unmentionedBatcher.clearChat(chatId),
      onCooldownChanged: (chatId, teamName, effectiveCooldownMs) =>
        this.unmentionedBatcher.updateChatCooldown(
          chatId,
          teamName,
          effectiveCooldownMs,
        ),
      outbound: this.outbound,
    });
    this.provisioning = new FeishuProvisioning({
      dispatcherId: opts.dispatcherId,
      channelId: opts.channelId,
      log: opts.log,
      routing: this.routing,
      submitter,
      commands: this.commands,
      bindings: this.bindings,
    });
    this.docComments = new FeishuDocumentComments({
      dispatcherId: opts.dispatcherId,
      channelId: opts.channelId,
      log: opts.log,
      routing: this.routing,
      submitter,
      bot: this.bot,
      access: this.access,
    });
    this.extensions = new FeishuSessionExtensions(opts.extensions, opts.log);
    const cotControl = this.buildCotControl();
    this.router = new FeishuInboundRouter({
      log: opts.log,
      routing: this.routing,
      bindings: this.bindings,
      provisioning: this.provisioning,
      submitter,
      commands: this.commands,
      bot: this.bot,
      cotControl,
    });
    this.cardActions = new FeishuCardActions({
      dispatcherId: opts.dispatcherId,
      log: opts.log,
      bot: this.bot,
      access: this.access,
      groupAccessForTarget: (target) =>
        this.routing.groupAccessForTarget(target),
      hasExactTopicBindingsInChat: (chatId) =>
        this.routing.hasExactTopicBindingsInChat(chatId),
      extensions: this.extensions,
      askUser: this.askUser,
      targetRouter: this.targetRouter,
      outbound: this.outbound,
      router: this.router,
    });
    this.tools = {
      cardMode: opts.cardMode ?? 'interactive',
      logger: opts.log,
      channelId: opts.channelId,
      outbound: this.outbound,
      cardActions: this.cardActions,
      chatBotsStore: this._chatBotsStore,
      bindings: this.bindings,
      routing: this.routing,
      docComments: this.docComments,
    };
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────

  async initialize(port: ChannelCorePort): Promise<void> {
    if (this.initialized) {
      throw new Error('Feishu channel session is already initialized');
    }
    this.initialized = true;
    await this.routing.initialize();
    this.commands.initialize(port.invoke);
    // The single subscription, demultiplexed here because this session owns
    // both consumers. Nothing awaits: the COT seam projects synchronously, and
    // a closed Team's routes are removed through the store's ordinary commit,
    // queued rather than waited on, because the event stream must not stall
    // behind a disk write. Until that commit lands one more message can still
    // route to the closed Team — Core rejects it before admission, and the
    // fallback removes the route again on its way to the Dispatcher Agent.
    this.subscription = port.events.subscribe((event) => {
      try {
        this.cot.handle(event);
        if (event.kind !== 'team.state' || event.status !== 'closed') return;
        this.inboundReactions.clearTeam(event.teamName);
        void this.bindings.forgetTeamRoutes(event.teamName, 'team_closed');
      } catch (error) {
        this.opts.log.warn(
          {
            dispatcher_id: this.opts.dispatcherId,
            channel_id: this.opts.channelId,
            event_kind: event.kind,
            err: { message: errorMessage(error) },
          },
          'Feishu core-event listener failed',
        );
      }
    });
    // Last, so a failing extension tears down a fully initialized session.
    try {
      await this.extensions.initialize({
        dispatcherId: this.opts.dispatcherId,
        channelId: this.opts.channelId,
        signal: this.lifecycle.signal,
        api: buildInstanceApi({
          lifecycle: this.lifecycle,
          outbound: this.outbound,
          bot: this.bot,
          routing: this.routing,
          bindings: this.bindings,
          commands: this.commands,
        }),
      });
    } catch (error) {
      await this.teardown();
      throw error;
    }
  }

  async start(): Promise<void> {
    if (!this.initialized) {
      throw new Error('Feishu channel session was started before initialize');
    }
    if (!this.lifecycle.isLive()) {
      throw new Error(
        'Feishu channel session was closed before it could start',
      );
    }
    try {
      await this.bot.start(this.inboundRoutes());
      // Tracked so a close landing mid-start waits, then closes what it opened.
      if (this.lifecycle.isLive()) {
        await this.lifecycle.track(this.extensions.start());
      }
      if (!this.lifecycle.isLive()) {
        await this.bot.close();
        throw new Error('Feishu channel session was closed during startup');
      }
    } catch (error) {
      await this.teardown();
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.initialized) {
      await this.teardown();
    } else {
      // `initialize()` never ran: nothing was subscribed and nothing is
      // tracked, but the lifecycle still aborts here regardless of whether
      // `start()` ever ran, so a caller holding this session's lifecycle sees
      // it end even on this early-close path.
      this.lifecycle.abort();
      this.unmentionedBatcher.close();
      await this.cot.close();
      await this.inboundReactions.close();
    }
    await this.bot.close();
  }

  private async teardown(): Promise<void> {
    this.lifecycle.abort();
    this.unmentionedBatcher.close();
    this.subscription?.unsubscribe();
    this.subscription = undefined;
    this.askUser.abandonAll();
    // Interrupt every live card before the bot goes away. The adapter fences
    // itself first and drains within a bounded window, so a slow Feishu can
    // never hold session shutdown open.
    await this.cot.close();
    await this.inboundReactions.close();
    await this.lifecycle.drain();
    // Extension calls are fenced and settled now; no handler holds their state.
    await this.extensions.close();
    // Only now is the Channel's own commit queue empty: a listener that
    // removed a binding queued its commit without awaiting it.
    await this.routing.close();
    await this.access.close();
  }

  // ── Inbound ────────────────────────────────────────────────────────────

  /**
   * The inbound route table this session hands its bot.
   *
   * Every route checks the lifecycle first, so closing the session refuses new
   * events. What each route then does with its work depends on whether the
   * platform is waiting for an answer: a card action answers its own callback
   * and must do it quickly, while a message and a document comment are long
   * unbounded submissions that Feishu would otherwise hold the acknowledgement
   * for. Those two hand their work to the lifecycle and return, so the platform
   * sees the event handled within its window instead of re-pushing it; the
   * lifecycle still owns the work, and `close` drains it.
   */
  private inboundRoutes(): FeishuInboundRoutes {
    return {
      onBotMemberAdded: async (added) => {
        if (!this.lifecycle.isLive()) return;
        await this.lifecycle.track(
          recordBotAdded(this._chatBotsStore, added.chatId, added.eventId),
        );
      },
      onMessage: (event) => {
        if (!this.lifecycle.isLive()) return;
        this.runDetachedInbound(
          this.resolveIdentityThen(() =>
            onMessage(this.inboundHandle(), event),
          ),
          { chat_id: event.chatId, message_id: event.messageId },
        );
      },
      onCardAction: async (event) => {
        if (!this.lifecycle.isLive()) return {};
        return this.lifecycle.track(this.cardActions.handle(event));
      },
      onDocComment: (event) => {
        if (!this.lifecycle.isLive()) return;
        this.runDetachedInbound(this.docComments.deliver(event), {
          file_token: event.fileToken,
          comment_id: event.commentId,
          reply_id: event.replyId,
        });
      },
    };
  }

  /**
   * Retry this bot's identity, then run the message that arrived.
   *
   * `start` resolves identity before the socket opens, so this is a no-op on
   * the ordinary path. It matters for the start whose lookup failed: without an
   * open_id every mention-gated group message is dropped, so the first inbound
   * afterwards retries — and a success applies to that same message, before its
   * gate reads `botOpenId`. It runs inside the message's own work, never on the
   * acknowledgement path, because the lookup can outlast the platform's window.
   */
  private async resolveIdentityThen(work: () => Promise<void>): Promise<void> {
    await this.bot.ensureSelfIdentity();
    await work();
  }

  /**
   * Own one inbound's work after the platform has been answered.
   *
   * Nothing awaits this promise any more, so its rejection has to land
   * somewhere: this Dispatcher failing to handle an event it already told
   * Feishu it had. The platform's acknowledgement is not a retry contract for
   * our own failures, so this log line is the whole of the record — which is
   * why it carries the ids that address the event.
   *
   * There is no abort branch here: an abort caused by this session's own
   * teardown never arrives. The chat path swallows it in its own delivery
   * (`inbound/pipeline.ts`), the document-comment path turns a stop into a
   * `not_attempted` outcome reported at `info` rather than rejecting with an
   * abort, and identity resolution reports rather than rejects. Filtering it
   * here would be a branch no path can reach.
   */
  private runDetachedInbound(
    work: Promise<void>,
    scope: Record<string, unknown>,
  ): Promise<void> {
    return this.lifecycle.track(work).catch((error: unknown) => {
      this.opts.log.error(
        {
          dispatcher_id: this.opts.dispatcherId,
          channel_id: this.opts.channelId,
          ...scope,
          err: errorInfo(error),
        },
        'feishu inbound failed after the event was acknowledged',
      );
    });
  }

  /**
   * The narrow view `inbound/pipeline.ts` needs for one accepted event. Built
   * fresh per event rather than cached, because `botDisplayName` resolves
   * from the live transport and may not be known yet the first time this is
   * called — every other field is a stable collaborator, so this costs one
   * cheap object literal, not a lookup.
   */
  private teamCotMode(teamName: string, chatId?: string): FeishuTeamCotMode {
    const explicit = this.routing.cotPreference(teamName);
    if (explicit === false) return 'off';
    if (explicit === true) return 'public_progress';
    const globalMention = this.access.groupRequireMentionIfLoaded();
    if (this.routing.hasNoMentionBindingForTeam(teamName, globalMention)) {
      return 'off';
    }
    if (this.routing.hasTrustedGroupBindingForTeam(teamName)) {
      return 'public_progress';
    }
    if (
      chatId !== undefined &&
      this.routing.groupAccessForChat(chatId).trustGroup === true
    ) {
      return 'public_progress';
    }
    return 'standard';
  }

  private buildCotControl(): FeishuCotControl {
    const getTeamCotStatus: FeishuCotControl['getTeamCotStatus'] = async (
      teamName,
    ) => {
      const explicit = this.routing.cotPreference(teamName);
      if (explicit !== undefined) {
        return { enabled: explicit, source: 'explicit' };
      }
      const globalMention = await this.access.groupRequireMention();
      if (this.routing.hasNoMentionBindingForTeam(teamName, globalMention)) {
        return { enabled: false, source: 'default_no_mention' };
      }
      return { enabled: true, source: 'default' };
    };
    return {
      getTeamCotStatus,
      setTeamCotEnabled: async (teamName, enabled, chatId) => {
        const before = await getTeamCotStatus(teamName, chatId);
        const beforeMode = this.teamCotMode(teamName, chatId);
        await this.routing.setCotPreference(teamName, enabled);
        const afterMode = this.teamCotMode(teamName, chatId);
        if (!enabled) {
          this.cot.onCotPolicyChanged({ teamName, retireAnchor: true });
        } else {
          this.inboundReactions.clearTeam(teamName);
          if (beforeMode !== afterMode) {
            this.cot.onCotPolicyChanged({ teamName });
          }
        }
        return {
          enabled,
          changed: before.enabled !== enabled || beforeMode !== afterMode,
          ...(before.enabled === enabled && beforeMode !== afterMode
            ? { modeChangedOnly: true }
            : {}),
        };
      },
    };
  }

  private inboundHandle(): FeishuInboundHandle {
    return {
      log: this.opts.log,
      dispatcherId: this.opts.dispatcherId,
      attachmentCacheDir: this.opts.attachmentCacheDir,
      bot: this.bot,
      access: this.access,
      groupAccessForTarget: (target) =>
        this.routing.groupAccessForTarget(target),
      unmentionedCooldownMsForTarget: (target) =>
        this.routing.unmentionedCooldownMsForTarget(target),
      unmentionedBatcher: this.unmentionedBatcher,
      chatBotsStore: this._chatBotsStore,
      botDisplayName: this.bot.botDisplayName ?? 'Dreamux bot',
      targetRouter: this.targetRouter,
      outbound: this.outbound,
      lifecycle: this.lifecycle,
      delivery: this.router,
    };
  }
}
