/**
 * Session-owned visible-message COT state machine.
 *
 * One recipient owns one standing anchor and at most one open card. Three
 * facts move it, and nothing else does:
 *
 * - A Channel user message registers its visible anchor under its caller-owned
 *   `sourceId` before Core is invoked. When Core publishes `teammate.input`
 *   for that `(sourceId, recipient)`, the adapter claims that anchor, moves
 *   the recipient onto it, opens the receipt card, and hides the already
 *   visible user body; refused or deduplicated submissions never open a card
 *   or disturb an open one.
 * - Everything else Core projects for that recipient is shown once it has an
 *   anchor.
 * - A `turn.ended` activity closes the card unless tagged `continues: true`
 *   (Core already has queued follow-up work for the recipient, so open
 *   reasoning blocks close and any failure reason is rendered while the card
 *   stays open). It is the only terminal a card has, and it names no
 *   submission on purpose: a provider folds any number of submissions into one
 *   native turn, so nothing per-submission could say whether the card the
 *   operator is watching has finished.
 *
 * The standing anchor outlives every card. A create or append that fails
 * abandons that one presentation and nothing else: the anchor stays, and the
 * next opening activity tries to open a card there again.
 *
 * One more thing can give a TeamLeader an anchor, and it initializes without
 * ever moving one: a bind card that was actually sent, while the leader has
 * none (`setFallbackAnchorIfAbsent`). Nothing else is durable or restored, so
 * a leader whose session restarted stays anchorless until a user message.
 *
 * This is also the whole fail-open seam between the live Feishu session and
 * this state machine: every entry point a session subscription or a routing
 * decision reaches (`handle`, `beginInboundSubmission`,
 * `setFallbackAnchorIfAbsent`, `onRouteReleased`, `onRouteClaimed`) is gated
 * on the session's own liveness and wrapped so a bug here degrades to "no
 * card", never to a failed Reply or a stuck close.
 * `start`/`close` are the only two calls a session makes outside that gate.
 */
import type { FeishuLifecycle } from '../session/lifecycle.js';
import { randomUUID } from 'node:crypto';

import type {
  ChannelCoreEvent,
  DreamuxLogger,
  RuntimeActivity,
  TeamStateEvent,
  TeammateActivityEvent,
  TeammateInputEvent,
} from '@excitedjs/dreamux-types';
import type {
  FeishuCotClient,
  FeishuCotEventInput,
} from '@excitedjs/feishu-transport';

import type { FeishuCotMode } from '../routing/document.js';
import type { FeishuTarget } from '../routing/target.js';
import {
  COT_CONTEXT_COMPACTED_LABEL,
  COT_TURN_INTERRUPTED_LABEL,
  inputDisplayContent,
  mergeAdjacentReasoningDelta,
  openingReceiptEvents,
  projectToolCallResult,
  projectToolCallStart,
  runStartedEvent,
  textMessageEvents,
  tokenUsageSummary,
  type CotReasoningActivity,
  type CotToolCallActivity,
  type FeishuCotTerminal,
} from './card.js';
import {
  cotErrorCategory,
  cotLogScope,
  type CotLogScope,
} from './diagnostics.js';
import { FeishuInboundCorrelations } from './inbound-correlations.js';
import {
  closeReasoningParts,
  commitReasoningProjection,
  planReasoningActivity,
} from './reasoning.js';
import {
  CotState,
  LeaderLifecycleFence,
  cotRecipientKey,
  cotRecipientOf,
  createCotPresentation,
  ensureCotState,
  inboundRecipient,
  matchesReleasedTarget,
  prepareVisibleAnchor,
  type CotAdjacentMerge,
  type CotPresentation,
  type CotPresentationMode,
  type CotRecipientIdentity,
  type VisibleMessageAnchor,
} from './recipients.js';
import { CotCardWriter } from './writer.js';

const FEISHU_COT_OPEN_TOOL_CALLS_MAX = 512;
const FEISHU_COT_CLOSE_DRAIN_MS = 5_000;

export interface FeishuCotAdapterOptions {
  readonly dispatcherId: string;
  readonly channelId: string | undefined;
  readonly log: DreamuxLogger;
  readonly cotClient: FeishuCotClient | undefined;
  readonly lifecycle: FeishuLifecycle;
  /** Whether native reasoning reaches the card in `verbose` mode. Off when omitted. */
  readonly cotReasoning: boolean;
  /**
   * Optional per-recipient display mode resolver (`string` = TeamLeader,
   * `null` = Dispatcher). Defaults to `'verbose'` for all recipients when omitted.
   */
  readonly cotMode?: (teamName: string | null) => FeishuCotMode;
}

function recipientTeamName(identity: CotRecipientIdentity): string | null {
  return identity.kind === 'leader' ? identity.teamName : null;
}

/** One pending inbound anchor registration, released once Core invoke settles. */
export interface FeishuCotInboundSubmission {
  /** Release the caller-owned pending anchor if no `teammate.input` consumed it. */
  release(): void;
}

export class FeishuCotAdapter {
  private readonly states = new Map<string, CotState>();
  private readonly inboundCorrelations = new FeishuInboundCorrelations();
  private readonly leaderFence = new LeaderLifecycleFence();
  private readonly controller = new AbortController();
  private readonly writer: CotCardWriter;
  private closed = false;

  constructor(private readonly opts: FeishuCotAdapterOptions) {
    this.writer = new CotCardWriter({
      dispatcherId: opts.dispatcherId,
      channelId: opts.channelId,
      log: opts.log,
      cotClient: opts.cotClient,
      signal: this.controller.signal,
      canDeliver: (state, presentation) =>
        this.canDeliverPresentation(state, presentation),
      onSettled: (key, state) => this.reapState(key, state),
    });
  }

  /**
   * One subscription, demultiplexed here.
   *
   * Two facts carry the whole conversation, split by producer: Core says what
   * it admitted, and the runtime says what it did. When an input echoes a
   * pending inbound `(sourceId, recipient)` registered by this session,
   * claiming it moves the recipient onto that inbound anchor, opens its
   * receipt card, and suppresses echoing the already-visible user body.
   */
  handle(event: ChannelCoreEvent): void {
    this.guardLive(
      'listener failed; display only',
      () => {
        switch (event.kind) {
          case 'teammate.input':
            this.onInput(event);
            return;
          case 'teammate.activity':
            this.onActivity(event);
            return;
          case 'team.state':
            this.onTeamState(event);
            return;
          default:
            return;
        }
      },
      undefined,
    );
  }

  /**
   * Register the Channel's visible message anchor under its caller-owned
   * `sourceId` before invoking Core.
   *
   * Nothing on screen moves yet: the recipient switches to this anchor and
   * opens its receipt card only when Core publishes `teammate.input` for this
   * `(sourceId, recipient)`, hiding the already-visible user body. Refused or
   * deduplicated submissions never emit `teammate.input` and simply release
   * this pending entry without opening a card or disturbing an open one.
   */
  beginInboundSubmission(input: {
    readonly teamName: string | null;
    readonly anchor: VisibleMessageAnchor;
    readonly sourceId: string;
  }): FeishuCotInboundSubmission | null {
    return this.guardLive(
      'inbound anchor failed; display only',
      () => this.beginInboundSubmissionUnguarded(input),
      null,
    );
  }

  /**
   * A Team's bind card is on screen, offered as its leader's first anchor.
   *
   * It is the one anchor a recipient may take without a Channel user message,
   * and only while it has none: a leader with no conversation yet has nowhere
   * else to present, and the card announcing the binding is a visible message
   * in the chat it will answer. It only ever initializes. A leader that
   * already holds an anchor keeps it, and that includes an inbound message
   * that arrived while this card was still being sent, so the offer is judged
   * here, when the send has finished, and not when the bind committed. A leader
   * whose Team closed takes nothing. Whether the route still serves the card's
   * conversation is the caller's to check against the routing document: the
   * fence remembers a released target only for a leader that already had COT
   * state. The Dispatcher has no equivalent: its first anchor is always a user
   * message.
   */
  setFallbackAnchorIfAbsent(
    teamName: string,
    anchor: VisibleMessageAnchor,
  ): void {
    this.guardLive(
      'binding fallback anchor failed; notification unchanged',
      () => {
        if (this.cotMode(teamName) === 'off') return;
        const identity = inboundRecipient(teamName);
        const prepared = prepareVisibleAnchor(anchor);
        if (identity === null || prepared === null) return;
        const key = cotRecipientKey(identity);
        if (this.leaderFence.blocksAnchor(key, prepared)) return;
        const state = ensureCotState(this.states, identity);
        if (state.anchor !== null) return;
        state.anchor = prepared;
      },
      undefined,
    );
  }

  /** This Channel removed or moved a binding away from a Team. */
  onRouteReleased(input: { teamName: string; target: FeishuTarget }): void {
    this.guardLive(
      'route release failed; display only',
      () => this.onRouteReleasedUnguarded(input),
      undefined,
    );
  }

  /** This Channel installed a binding, so the Team may present there again. */
  onRouteClaimed(input: { teamName: string; target: FeishuTarget }): void {
    this.guardLive(
      'route claim failed; display only',
      () => this.onRouteClaimedUnguarded(input),
      undefined,
    );
  }

  /**
   * Reconcile a recipient's live COT presentation after a `/cot` mode change
   * or whole-group binding policy change: close any open card whose mode no
   * longer matches (discarding stale queued events), and retire the standing
   * anchor when switching to `off`.
   */
  onCotModeChanged(teamName: string | null): void {
    this.guardLive(
      'COT mode change failed; display only',
      () => {
        if (this.closed) return;
        const identity: CotRecipientIdentity =
          teamName === null
            ? { kind: 'dispatcher' }
            : { kind: 'leader', teamName };
        const key = cotRecipientKey(identity);
        const state = this.states.get(key);
        if (state === undefined) return;
        const liveMode = this.cotMode(teamName);
        for (const presentation of state.detached) {
          if (liveMode === 'off' || presentation.mode !== liveMode) {
            presentation.quarantined = true;
            presentation.outbox.clear();
          }
        }
        if (
          liveMode === 'off' ||
          (state.active !== null && state.active.mode !== liveMode)
        ) {
          this.quarantineState(key, state, 'completed', liveMode === 'off');
        }
      },
      undefined,
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      this.closed = true;
      for (const [key, state] of [...this.states]) {
        state.generation += 1;
        state.anchor = null;
        state.openCalls.clear();
        this.detach(key, state, 'interrupted');
      }
      await this.writer.drain(FEISHU_COT_CLOSE_DRAIN_MS);
      this.controller.abort();
      this.inboundCorrelations.clear();
      this.states.clear();
      this.leaderFence.clear();
    } catch (err) {
      this.logSeamFailure('adapter close failed', err);
    }
  }

  /**
   * The fail-open seam every live entry point runs through: no-op once the
   * session is not live, and a thrown error degrades to a logged warning
   * rather than a failed Reply or a stuck close.
   */
  private guardLive<T>(what: string, run: () => T, fallback: T): T {
    if (this.closed || !this.opts.lifecycle.isLive()) return fallback;
    try {
      return run();
    } catch (err) {
      this.logSeamFailure(what, err);
      return fallback;
    }
  }

  private logSeamFailure(what: string, err: unknown): void {
    try {
      this.opts.log.warn(
        { dispatcher_id: this.opts.dispatcherId, ...cotErrorCategory(err) },
        `Feishu COT ${what}`,
      );
    } catch {
      // Diagnostics are part of the fail-open seam too. A hostile or broken
      // logger must not leak a display-only failure back into Reply or
      // teardown.
    }
  }

  private cotMode(teamName: string | null): FeishuCotMode {
    return this.opts.cotMode?.(teamName) ?? 'verbose';
  }

  private canDeliverPresentation(
    state: CotState,
    presentation: CotPresentation,
  ): boolean {
    if (presentation.quarantined || presentation.closed) return false;
    return (
      this.cotMode(recipientTeamName(state.identity)) === presentation.mode
    );
  }

  private quarantineState(
    key: string,
    state: CotState,
    terminal: FeishuCotTerminal,
    retireAnchor: boolean,
  ): void {
    state.generation += 1;
    if (state.active !== null) {
      state.active.quarantined = true;
      state.active.outbox.clear();
    }
    this.detach(key, state, terminal);
    if (retireAnchor) state.anchor = null;
    state.openCalls.clear();
    this.reapState(key, state);
  }

  private beginInboundSubmissionUnguarded(input: {
    readonly teamName: string | null;
    readonly anchor: VisibleMessageAnchor;
    readonly sourceId: string;
  }): FeishuCotInboundSubmission | null {
    if (this.closed) return null;
    const anchor = prepareVisibleAnchor(input.anchor);
    if (anchor === null) return null;
    if (this.cotMode(input.teamName) === 'off') return null;
    const identity = inboundRecipient(input.teamName);
    if (identity === null) return null;
    const key = cotRecipientKey(identity);
    if (
      identity.kind === 'leader' &&
      this.leaderFence.blocksAnchor(key, anchor)
    ) {
      return null;
    }
    const release = this.inboundCorrelations.begin(input.sourceId, {
      recipientKey: key,
      anchor,
    });
    return { release };
  }

  /**
   * Core announced one admitted input for this recipient.
   *
   * When `(event.sourceId, recipientKey)` matches a pending inbound submission
   * from this session, claim its visible anchor, switch the recipient to that
   * anchor, open the receipt card, and suppress echoing the user body that is
   * already visible in Feishu. Every other input (cron, teammate callback,
   * workflow, restart notice, or non-Channel producer) displays on the
   * recipient's standing anchor as before.
   */
  private onInput(event: TeammateInputEvent): void {
    if (this.closed) return;
    const identity = cotRecipientOf(event);
    if (identity === null) return;
    const key = cotRecipientKey(identity);
    const claimedAnchor = this.inboundCorrelations.consume(event.sourceId, key);
    if (claimedAnchor !== null) {
      const liveMode = this.cotMode(recipientTeamName(identity));
      if (liveMode === 'off') return;
      if (
        identity.kind === 'leader' &&
        this.leaderFence.blocksAnchor(key, claimedAnchor)
      ) {
        return;
      }
      const state = ensureCotState(this.states, identity);
      this.advanceAnchor(key, state, claimedAnchor);
      this.acceptOpeningActivityForState(
        key,
        state,
        openingReceiptEvents(),
        liveMode,
      );
      return;
    }
    const found = this.stateFor(event);
    if (found === null) return;
    const content = inputDisplayContent(event, found.mode);
    if (content === null) return;
    this.acceptDisplayText(
      found.key,
      found.state,
      'user',
      randomUUID(),
      content,
      'input',
      found.mode,
    );
  }

  private onActivity(event: TeammateActivityEvent): void {
    const found = this.stateFor(event);
    if (found === null) return;
    switch (event.activity.kind) {
      case 'context.compacted':
        this.acceptDisplayText(
          found.key,
          found.state,
          'assistant',
          event.activity.id,
          COT_CONTEXT_COMPACTED_LABEL,
          'compacted',
          found.mode,
        );
        return;
      case 'turn.interrupted':
        this.acceptDisplayText(
          found.key,
          found.state,
          'assistant',
          event.activity.id,
          COT_TURN_INTERRUPTED_LABEL,
          'interrupted',
          found.mode,
        );
        return;
      case 'assistant.message':
        if (found.mode === 'on') return;
        this.acceptDisplayText(
          found.key,
          found.state,
          'assistant',
          event.activity.id,
          event.activity.text,
          'message',
          found.mode,
        );
        return;
      case 'assistant.reasoning':
        if (found.mode === 'on') return;
        this.acceptReasoningActivity(found.key, found.state, event.activity);
        return;
      case 'tool.call':
        this.acceptToolCallActivity(
          found.key,
          found.state,
          event.activity,
          found.mode,
        );
        return;
      case 'token.usage':
        this.acceptDisplayText(
          found.key,
          found.state,
          'assistant',
          event.activity.id,
          tokenUsageSummary(event.activity),
          'usage',
          found.mode,
        );
        return;
      case 'turn.ended':
        this.finishCard(
          found.key,
          found.state,
          event.activity,
          found.mode,
          event.continues === true,
        );
        return;
      default: {
        // Compile-time exhaustiveness: every projected activity kind needs a
        // dispatch arm, or its fact silently never reaches a card.
        const exhaustive: never = event.activity;
        void exhaustive;
        return;
      }
    }
  }

  /** One tool call, opening a row and later filling in its result. */
  private acceptToolCallActivity(
    key: string,
    state: CotState,
    event: CotToolCallActivity,
    mode: CotPresentationMode,
  ): void {
    if (state.anchor === null) return;
    if (event.status === 'started') {
      const events = projectToolCallStart(event, mode);
      if (events.length === 0) return;
      const accepted = this.acceptOpeningActivityForState(
        key,
        state,
        events,
        mode,
      );
      if (accepted) {
        state.rememberOpenCall(event.id, FEISHU_COT_OPEN_TOOL_CALLS_MAX);
      }
      return;
    }
    const opened = state.openCalls.get(event.id);
    if (opened === undefined) return;
    if (opened.generation !== state.generation) {
      state.openCalls.delete(event.id);
      return;
    }
    const presentation = state.active;
    if (
      presentation === null ||
      presentation.closed ||
      presentation.terminalIntent !== null
    ) {
      state.openCalls.delete(event.id);
      return;
    }
    const events = projectToolCallResult(event, mode);
    state.openCalls.delete(event.id);
    if (events.length === 0) return;
    if (
      this.writer.admit(state, presentation, events) &&
      presentation.phase === 'writing'
    ) {
      this.writer.schedule(key, state, presentation);
    }
  }

  /** One line of assistant- or user-attributed text, if this recipient can show anything at all. */
  private acceptDisplayText(
    key: string,
    state: CotState,
    role: 'user' | 'assistant',
    displayId: string,
    content: string,
    namespace: string,
    mode: CotPresentationMode,
  ): void {
    if (state.anchor === null) return;
    const events = textMessageEvents({
      namespace,
      sourceId: displayId,
      role,
      content,
    });
    if (events.length === 0) {
      this.opts.log.debug(
        {
          ...this.logScope(state),
          activity: role,
          reason: 'empty_after_projection',
        },
        'Feishu COT dropped activity with no safe display content',
      );
      return;
    }
    this.acceptOpeningActivityForState(key, state, events, mode);
  }

  /**
   * One native reasoning increment, when the operator enabled reasoning.
   *
   * The projection decides what the increment adds against the parts this
   * card has open; its state is committed only after admission, so a dropped
   * increment never makes the next one believe the prefix was already shown.
   * See `./reasoning.js` for the block and section rules.
   */
  private acceptReasoningActivity(
    key: string,
    state: CotState,
    activity: CotReasoningActivity,
  ): void {
    if (!this.opts.cotReasoning) return;
    if (state.anchor === null) return;
    const projection = planReasoningActivity(
      activity,
      state.active?.reasoningParts,
    );
    if (projection === null) return;
    const accepted = this.acceptOpeningActivityForState(
      key,
      state,
      projection.events,
      'verbose',
      projection.coalescible ? mergeAdjacentReasoningDelta : undefined,
    );
    const parts = state.active?.reasoningParts;
    if (accepted && parts !== undefined) {
      commitReasoningProjection(parts, projection);
    }
  }

  /**
   * The producer stopped, so the card it was writing is finished.
   *
   * This is the only terminal a card has. It names no logical turn — a provider
   * folded whatever it folded — so it closes whatever this recipient currently
   * has open, which is exactly the one card the operator is watching. A reason
   * is printed on that card before it closes, because an operator reading a
   * card that just stopped needs to know why. Printing is the only way it gets
   * there: the failure terminal's own message field is not rendered by the
   * client, so this text is load-bearing rather than a second copy.
   *
   * It is a terminal and never an opening activity: with no card open there is
   * nothing to finish, so the fact is ignored rather than turned into a card
   * that exists only to be closed. That also makes a repeated end harmless.
   *
   * When `continues` is `true`, Core has already queued follow-up work on this
   * open card (such as a pending launch refresh or session handoff): close any
   * open reasoning blocks, print any terminal reason, and clear open tool
   * calls while keeping the card open for the continuation.
   */
  private finishCard(
    key: string,
    state: CotState,
    end: Extract<RuntimeActivity, { kind: 'turn.ended' }>,
    mode: CotPresentationMode,
    continues: boolean,
  ): void {
    const presentation = state.active;
    if (presentation === null) return;
    if (
      continues &&
      this.closeOpenReasoning(state, presentation) &&
      presentation.phase === 'writing'
    ) {
      this.writer.schedule(key, state, presentation);
    }
    if (mode === 'verbose' && end.reason !== null) {
      this.acceptDisplayText(
        key,
        state,
        'assistant',
        randomUUID(),
        end.reason,
        'end',
        mode,
      );
    }
    state.openCalls.clear();
    if (continues) return;
    this.detach(key, state, end.status);
    this.reapState(key, state);
  }

  private onTeamState(event: TeamStateEvent): void {
    if (this.closed) return;
    this.leaderFence.onTeamState(event, this.states, (key, state) =>
      this.advanceAnchor(key, state, null),
    );
  }

  private onRouteReleasedUnguarded(input: {
    teamName: string;
    target: FeishuTarget;
  }): void {
    if (this.closed) return;
    const leaderKey = cotRecipientKey({
      kind: 'leader',
      teamName: input.teamName,
    });
    this.inboundCorrelations.dropForTarget(leaderKey, input.target);
    const leaderState = this.states.get(leaderKey);
    if (leaderState !== undefined) {
      for (const presentation of leaderState.detached) {
        if (matchesReleasedTarget(presentation.anchor, input.target)) {
          presentation.quarantined = true;
          presentation.outbox.clear();
        }
      }
    }
    this.leaderFence.onRouteReleased(input, this.states, (key, state) =>
      this.quarantineState(key, state, 'interrupted', true),
    );
  }

  private onRouteClaimedUnguarded(input: {
    teamName: string;
    target: FeishuTarget;
  }): void {
    if (this.closed) return;
    this.leaderFence.onRouteClaimed(input);
  }

  private stateFor(event: {
    role: string;
    teamName: string | null;
    teammateName: string;
  }): { key: string; state: CotState; mode: CotPresentationMode } | null {
    if (this.closed) return null;
    const identity = cotRecipientOf(event);
    if (identity === null) return null;
    const key = cotRecipientKey(identity);
    const state = this.states.get(key);
    if (state === undefined) return null;
    const liveMode = this.cotMode(recipientTeamName(identity));
    if (liveMode === 'off') return null;
    if (state.active !== null && state.active.mode !== liveMode) {
      this.quarantineState(key, state, 'completed', false);
    }
    return { key, state, mode: liveMode };
  }

  /**
   * Replace this recipient's anchor, closing whatever it currently shows.
   *
   * Whoever calls this has already earned the transition — the Channel is
   * submitting its own inbound, or a lifecycle fence is retiring it — so there
   * is nothing left to decide here.
   * A native turn still running keeps producing into the successor card,
   * because the operator's newest message is where they are now looking; a
   * `null` anchor is the fence retiring the recipient's presentation entirely.
   */
  private advanceAnchor(
    key: string,
    state: CotState,
    anchor: VisibleMessageAnchor | null,
  ): void {
    state.generation += 1;
    this.detach(key, state, anchor === null ? 'interrupted' : 'completed');
    state.anchor = anchor;
    if (anchor === null) {
      state.openCalls.clear();
    }
    this.reapState(key, state);
  }

  /**
   * Stop writing to this card and record how it ends. Anchor replacement
   * completes the old card; retirement and session closure interrupt it.
   */
  private detach(
    key: string,
    state: CotState,
    terminal: FeishuCotTerminal,
  ): void {
    const presentation = state.active;
    state.active = null;
    if (presentation !== null && !presentation.closed) {
      state.detached.add(presentation);
    }
    if (
      presentation === null ||
      presentation.terminalIntent !== null ||
      presentation.closed
    ) {
      return;
    }
    // A block still open when the card stops would otherwise leave the stream
    // without its message end; the close events are queued ahead of the
    // terminal, so the card ends in the order it was written.
    this.closeOpenReasoning(state, presentation);
    presentation.terminalIntent = terminal;
    if (presentation.phase === 'writing') {
      this.writer.schedule(key, state, presentation);
    }
  }

  private closeOpenReasoning(
    state: CotState,
    presentation: CotPresentation,
  ): boolean {
    const events = closeReasoningParts(presentation.reasoningParts);
    return events.length > 0 && this.writer.admit(state, presentation, events);
  }

  /**
   * Put displayable events on this recipient's card, opening one if needed.
   *
   * Opening is retried freely: the anchor is standing state and a card that
   * failed is gone, so the next activity simply tries again there. Repeated
   * failure costs one create attempt per activity, which is the price of not
   * letting a transient platform error silence a live conversation.
   */
  private acceptOpeningActivityForState(
    key: string,
    state: CotState,
    events: FeishuCotEventInput[],
    mode: CotPresentationMode,
    mergeAdjacent?: CotAdjacentMerge,
  ): boolean {
    const presentation = state.active;
    if (presentation === null) {
      const anchor = state.anchor;
      if (anchor === null) return false;
      const created = createCotPresentation({
        id: randomUUID(),
        anchor,
        mode,
      });
      if (
        !this.writer.admit(state, created, [
          runStartedEvent(created.id),
          ...events,
        ])
      ) {
        return false;
      }
      state.active = created;
      this.writer.open(key, state, created);
      return true;
    }
    if (presentation.closed || presentation.terminalIntent !== null) {
      return false;
    }
    const accepted = this.writer.admit(
      state,
      presentation,
      events,
      mergeAdjacent,
    );
    if (accepted && presentation.phase === 'writing') {
      this.writer.schedule(key, state, presentation);
    }
    return accepted;
  }

  private reapState(key: string, state: CotState): void {
    for (const presentation of state.detached) {
      if (presentation.closed) state.detached.delete(presentation);
    }
    if (state.isReapable(this.closed) && this.states.get(key) === state) {
      this.states.delete(key);
    }
  }

  private logScope(state: CotState | undefined): CotLogScope {
    return cotLogScope({
      dispatcherId: this.opts.dispatcherId,
      channelId: this.opts.channelId,
      recipient: state?.identity,
    });
  }
}
