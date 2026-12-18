/**
 * Feishu's authoritative answer to "where does this message go".
 *
 * This is the whole of what Core gave up. Core used to hold a binding store, a
 * target resolver, a fallback rule, a route-owner index, and a Collaboration
 * Space entity — all of them Core re-deriving facts only Feishu could state.
 * Here they are one small service over one document, and what leaves it is a
 * `team_name`.
 *
 * Every read is synchronous, against the last committed document; every write
 * is a commit, and a caller told that a route now exists or is gone is being
 * told what disk says. Nothing in progress lives here: automatic provisioning
 * is process-local work, and it reaches this service only as the final binding
 * it installs.
 */
import {
  PublicInvokeFailure,
  TransactionalStore,
} from '@excitedjs/dreamux-utils';

import type { GroupGateOverrides } from '../access/gate.js';
import type { FeishuGroupAccessPatch } from '../access/index.js';
import {
  updateRoutingDocument,
  readRoutingDocument,
  routingDocumentPath,
  type FeishuRoutingDocumentOptions,
} from './store.js';
import type {
  FeishuBindingRecord,
  FeishuDocSubscriptionRecord,
  FeishuRoutingDocument,
  FeishuSpaceRecord,
  FeishuSpaceRepoPolicy,
  FeishuTargetRecord,
} from './document.js';
import { spaceId as deriveSpaceId } from './naming.js';
import {
  containingChat,
  isBindableTarget,
  resolutionChain,
  targetKey,
  type FeishuTarget,
} from './target.js';

export interface FeishuRoutingPlanBound {
  readonly kind: 'bound';
  readonly teamName: string;
  /** The row that answered, which may be the parent group of a topic. */
  readonly matched: FeishuTarget;
}

export interface FeishuRoutingPlanProvision {
  readonly kind: 'provision';
  /**
   * The policy snapshot this provisioning runs under. It is the record as it
   * was committed when the plan was made, and a later policy update publishes
   * a new record rather than changing this one.
   */
  readonly space: FeishuSpaceRecord;
}

/**
 * Nothing this Channel routes to a Team answers here.
 *
 * It is a decision, not a gap: the message still reaches the Dispatcher Agent,
 * which is the recipient for every conversation an operator has not handed to
 * a Team — a direct chat with the bot, and a group nobody has bound.
 */
export interface FeishuRoutingPlanDispatcher {
  readonly kind: 'dispatcher';
  readonly reason: 'no_binding' | 'not_bindable';
}

export type FeishuRoutingPlan =
  | FeishuRoutingPlanBound
  | FeishuRoutingPlanProvision
  | FeishuRoutingPlanDispatcher;

/**
 * One subscription as its owner may see it. `team_name` is absent because the
 * read is already scoped to one recipient: every row it can return is its own.
 */
export interface FeishuDocumentSubscriptionView {
  readonly file_token: string;
  readonly file_type: string;
  readonly created_at: number;
}

export interface FeishuBindingView {
  readonly target_kind: FeishuTargetRecord['kind'];
  readonly chat_id: string;
  readonly thread_id: string | null;
  readonly display: string | null;
  readonly team_name: string;
  readonly space_name: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

/**
 * A route that no longer exists, in the terms its removal is announced in.
 *
 * The row is gone from disk, so its display and root can no longer be read
 * back; both travel with the target because a caller telling a conversation
 * it was released names it, and replies under it, the way the bind did.
 */
export interface FeishuRemovedRoute {
  readonly target: FeishuTarget;
  readonly display: string | null;
  readonly rootMessageId: string | null;
}

export class FeishuRouting {
  private readonly store: TransactionalStore<FeishuRoutingDocument>;

  constructor(private readonly opts: FeishuRoutingDocumentOptions) {
    this.store = new TransactionalStore({
      path: routingDocumentPath(opts),
      load: () => readRoutingDocument(opts),
    });
  }

  /** Load before the session admits commands or subscribes to Core events. */
  async initialize(): Promise<void> {
    await this.store.load();
  }

  /** Drain after the session has stopped every routing writer. */
  async close(): Promise<void> {
    await this.store.drain();
  }

  // ── Resolution ─────────────────────────────────────────────────────────

  /**
   * Where an inbound message goes, decided entirely from local state.
   *
   * The order is the product rule: an exact binding wins, a topic's parent
   * group answers next, and only a still-unbound topic that may provision —
   * one whose projection observed the topic message format — may receive a
   * new Team. A message that reaches none of those goes to the Dispatcher
   * Agent, which is what an unbound conversation with this bot has always
   * been talking to — including after a restart, when provisioning that never
   * finished has simply left no binding behind.
   *
   * `canProvision` is permission, not identity: the topic-kind check beside it
   * is this owner's per-topic provisioning invariant, so even a caller that
   * claims permission for a chat-level target cannot open a Team for one.
   */
  plan(target: FeishuTarget, canProvision: boolean): FeishuRoutingPlan {
    const bound = boundPlan(this.store.current.bindings, target);
    if (bound !== null) return bound;
    if (!isBindableTarget(target)) {
      return { kind: 'dispatcher', reason: 'not_bindable' };
    }
    if (!canProvision || target.kind !== 'topic') {
      return { kind: 'dispatcher', reason: 'no_binding' };
    }
    const space = this.spaceForContainer(target.chatId);
    return space === undefined
      ? { kind: 'dispatcher', reason: 'no_binding' }
      : { kind: 'provision', space };
  }

  bindingFor(target: FeishuTarget): FeishuBindingRecord | undefined {
    const key = targetKey(target);
    return this.store.current.bindings.find(
      (row) => targetKey(fromRecord(row.target)) === key,
    );
  }

  spaceForContainer(chatId: string): FeishuSpaceRecord | undefined {
    return this.store.current.spaces.find(
      (row) => row.container_chat_id === chatId,
    );
  }

  /**
   * This Team's own topic-kind bindings inside one Collaboration Space
   * container — the row a `reply` call with no `message_id` inside that
   * container may fall back to. A `null` team name — the Dispatcher Agent,
   * which owns no Team — matches nothing by construction: no row's
   * `team_name` is ever `null`.
   */
  topicBindingsFor(
    containerChatId: string,
    teamName: string | null,
  ): readonly FeishuBindingRecord[] {
    return this.store.current.bindings.filter(
      (row) =>
        row.target.kind === 'topic' &&
        row.target.chat_id === containerChatId &&
        row.team_name === teamName,
    );
  }

  spaceByName(spaceName: string): FeishuSpaceRecord | undefined {
    return this.store.current.spaces.find(
      (row) => row.space_name === spaceName,
    );
  }

  /** Whole-group binding access overrides for `chatId`, if any. */
  groupAccessForChat(chatId: string): GroupGateOverrides {
    const row = this.store.current.bindings.find(
      (candidate) =>
        candidate.target.kind === 'group' &&
        candidate.target.chat_id === chatId,
    );
    if (row === undefined) return {};
    return {
      ...(row.trust_group === true ? { trustGroup: true } : {}),
      ...(row.require_mention !== undefined
        ? { requireMention: row.require_mention }
        : {}),
    };
  }

  /**
   * Binding-level group access overrides that apply to `target`.
   *
   * Whole-group `trust_group` and `require_mention` apply when `target`
   * resolves to the whole-group binding itself (the group or an inherited
   * topic) OR when `target` is an exact topic binding owned by the **same**
   * Team as the parent whole-group binding. Exact topic bindings owned by a
   * different Team stay strictly isolated and never inherit parent overrides.
   */
  groupAccessForTarget(target: FeishuTarget): GroupGateOverrides {
    const plan = this.plan(target, false);
    if (plan.kind !== 'bound') return {};
    if (plan.matched.kind === 'group') {
      return this.groupAccessForChat(plan.matched.chatId);
    }
    const parent = this.bindingFor(containingChat(target));
    if (parent !== undefined && parent.team_name === plan.teamName) {
      return this.groupAccessForChat(parent.target.chat_id);
    }
    return {};
  }

  /** Whether any exact topic binding exists in `chatId`. */
  hasExactTopicBindingsInChat(chatId: string): boolean {
    return this.store.current.bindings.some(
      (row) => row.target.kind === 'topic' && row.target.chat_id === chatId,
    );
  }

  /**
   * Whether any binding owned by `teamName` currently has effective
   * `require_mention === false`. Only whole-group rows carry a per-binding
   * override; exact topic rows always inherit `globalRequireMention`.
   */
  hasNoMentionBindingForTeam(
    teamName: string,
    globalRequireMention: boolean,
  ): boolean {
    for (const row of this.store.current.bindings) {
      if (row.team_name !== teamName) continue;
      const effective =
        row.target.kind === 'group'
          ? (row.require_mention ?? globalRequireMention)
          : globalRequireMention;
      if (!effective) return true;
    }
    return false;
  }

  /** Whether `teamName` owns any whole-group binding with `trust_group: true`. */
  hasTrustedGroupBindingForTeam(teamName: string): boolean {
    return this.store.current.bindings.some(
      (row) =>
        row.team_name === teamName &&
        row.target.kind === 'group' &&
        row.trust_group === true,
    );
  }

  /** Explicit per-Team COT preference (`true`/`false`), or `undefined` when using default. */
  cotPreference(teamName: string): boolean | undefined {
    const prefs = this.store.current.cot_preferences;
    return prefs !== undefined && Object.hasOwn(prefs, teamName)
      ? prefs[teamName]
      : undefined;
  }

  /** Persist an explicit per-Team COT preference atomically; idempotent repeats skip disk writes. */
  async setCotPreference(
    teamName: string,
    enabled: boolean,
  ): Promise<{ enabled: boolean; changed: boolean }> {
    let changed = false;
    await updateRoutingDocument(this.store, this.opts.stateDir, (document) => {
      const prefs = document.cot_preferences;
      const prev =
        prefs !== undefined && Object.hasOwn(prefs, teamName)
          ? prefs[teamName]
          : undefined;
      if (prev === enabled) return false;
      document.cot_preferences = { ...(prefs ?? {}), [teamName]: enabled };
      changed = true;
      return true;
    });
    return { enabled, changed };
  }

  // ── Bindings ───────────────────────────────────────────────────────────

  /**
   * Install or move one route, and report what it displaced.
   *
   * The previous team is read inside the change rather than before it, because
   * the change is what the commit serializes: reading first would answer from
   * a document another commit may already have replaced. `requireOwner` and
   * the Collaboration Space refusal are checked in the same place and for the
   * same reason — a precondition read outside the commit is a precondition
   * about a document that has moved on.
   */
  async bind(input: {
    target: FeishuTarget;
    teamName: string;
    display: string | null;
    spaceId: string | null;
    rootMessageId: string | null;
    requireOwner?: string;
    forbidOtherTeamTopicsInChat?: boolean;
    groupAccess?: FeishuGroupAccessPatch;
  }): Promise<{
    previousTeamName: string | null;
    previousServingTeamName: string | null;
    rootMessageId: string | null;
    groupAccessTransition?: {
      previous: GroupGateOverrides;
      next: GroupGateOverrides;
    };
  }> {
    if (input.groupAccess !== undefined && input.target.kind !== 'group') {
      throw new PublicInvokeFailure(
        'trust_group and require_mention apply only to whole-group bindings (omit thread_id).',
      );
    }
    const displaced: {
      teamName: string | null;
      servingTeamName: string | null;
    } = { teamName: null, servingTeamName: null };
    const committed: {
      rootMessageId: string | null;
      groupAccessTransition?: {
        previous: GroupGateOverrides;
        next: GroupGateOverrides;
      };
    } = {
      rootMessageId: null,
    };
    await updateRoutingDocument(this.store, this.opts.stateDir, (document) => {
      const key = targetKey(input.target);
      displaced.servingTeamName =
        boundPlan(document.bindings, input.target)?.teamName ?? null;
      const now = Date.now();
      if (
        input.target.kind === 'group' &&
        document.spaces.some(
          (row) => row.container_chat_id === input.target.chatId,
        )
      ) {
        throw new PublicInvokeFailure(
          'This Feishu chat is a Collaboration Space, which gives each of ' +
            'its topics its own Team. Binding the chat itself would take ' +
            'over every topic in it and stop new ones from getting a Team. ' +
            'Bind a chat that is not a Collaboration Space.',
        );
      }
      if (
        input.forbidOtherTeamTopicsInChat === true &&
        input.target.kind === 'group' &&
        document.bindings.some(
          (row) =>
            row.target.kind === 'topic' &&
            row.target.chat_id === input.target.chatId &&
            row.team_name !== input.teamName,
        )
      ) {
        throw new PublicInvokeFailure(
          'This Feishu chat has topic bindings owned by another Team. ' +
            'Ask the Dispatcher to apply whole-group access options here.',
        );
      }
      const existing = document.bindings.find(
        (row) => targetKey(fromRecord(row.target)) === key,
      );
      if (
        input.requireOwner !== undefined &&
        ((existing !== undefined &&
          existing.team_name !== input.requireOwner) ||
          (displaced.servingTeamName !== null &&
            displaced.servingTeamName !== input.requireOwner))
      ) {
        throw new PublicInvokeFailure(
          'This Feishu conversation is already routed to another Team. ' +
            'Ask the Dispatcher to move it.',
        );
      }
      const prevAccess: GroupGateOverrides =
        input.target.kind === 'group' && existing !== undefined
          ? {
              ...(existing.trust_group === true ? { trustGroup: true } : {}),
              ...(existing.require_mention !== undefined
                ? { requireMention: existing.require_mention }
                : {}),
            }
          : {};
      if (existing !== undefined) {
        displaced.teamName = existing.team_name;
        const rootMessageId = input.rootMessageId ?? existing.root_message_id;
        const sameTeam = existing.team_name === input.teamName;
        const nextAccess = resolveBindingGroupAccess(
          sameTeam ? existing : undefined,
          input.groupAccess,
        );
        if (
          input.target.kind === 'group' &&
          ((prevAccess.trustGroup === true) !==
            (nextAccess.trustGroup === true) ||
            prevAccess.requireMention !== nextAccess.requireMention)
        ) {
          committed.groupAccessTransition = {
            previous: prevAccess,
            next: nextAccess,
          };
        }
        committed.rootMessageId = rootMessageId;
        const nextTrust = nextAccess.trustGroup === true ? true : undefined;
        const nextMention = nextAccess.requireMention;
        if (
          existing.team_name === input.teamName &&
          existing.display === input.display &&
          existing.space_id === input.spaceId &&
          existing.root_message_id === rootMessageId &&
          existing.trust_group === nextTrust &&
          existing.require_mention === nextMention
        ) {
          return false;
        }
        existing.team_name = input.teamName;
        existing.display = input.display;
        existing.space_id = input.spaceId;
        existing.root_message_id = rootMessageId;
        if (nextTrust === true) existing.trust_group = true;
        else delete existing.trust_group;
        if (nextMention !== undefined) existing.require_mention = nextMention;
        else delete existing.require_mention;
        existing.updated_at = now;
        return true;
      }
      const nextAccess = resolveBindingGroupAccess(
        undefined,
        input.groupAccess,
      );
      if (
        input.target.kind === 'group' &&
        (nextAccess.trustGroup === true ||
          nextAccess.requireMention !== undefined)
      ) {
        committed.groupAccessTransition = {
          previous: prevAccess,
          next: nextAccess,
        };
      }
      committed.rootMessageId = input.rootMessageId;
      document.bindings.push({
        target: toRecord(input.target),
        display: input.display,
        team_name: input.teamName,
        space_id: input.spaceId,
        root_message_id: input.rootMessageId,
        ...(nextAccess.trustGroup === true ? { trust_group: true } : {}),
        ...(nextAccess.requireMention !== undefined
          ? { require_mention: nextAccess.requireMention }
          : {}),
        created_at: now,
        updated_at: now,
      });
      return true;
    });
    return {
      previousTeamName: displaced.teamName,
      previousServingTeamName: displaced.servingTeamName,
      rootMessageId: committed.rootMessageId,
      ...(committed.groupAccessTransition !== undefined
        ? { groupAccessTransition: committed.groupAccessTransition }
        : {}),
    };
  }

  /**
   * Give a topic binding the message its conversation replies under, when it
   * has none yet.
   *
   * Nothing but that one field is written: not the Team, not the display, and
   * not the row's `updated_at`, because learning where a route already lives is
   * not a change to the route. Only a topic row has a root, so any other target is
   * left alone, as is a row that is absent (a topic served by its parent
   * group, or a route removed meanwhile) or already rooted — whichever root
   * was learned first is the one kept. The precondition is checked twice:
   * against the last commit, so a topic that already has a root costs no
   * write, and inside the commit, for the same reason `bind` re-reads its own.
   */
  async fillTopicRoot(
    target: FeishuTarget,
    rootMessageId: string,
  ): Promise<void> {
    if (target.kind !== 'topic') return;
    const current = this.bindingFor(target);
    if (current === undefined || current.root_message_id !== null) return;
    const key = targetKey(target);
    await updateRoutingDocument(this.store, this.opts.stateDir, (document) => {
      const row = document.bindings.find(
        (candidate) => targetKey(fromRecord(candidate.target)) === key,
      );
      if (row === undefined || row.root_message_id !== null) return false;
      row.root_message_id = rootMessageId;
      return true;
    });
  }

  /**
   * Remove one route. `requireOwner` restricts it to that Team's own routes.
   *
   * A target nobody routes is not a failure under either authority — there is
   * simply nothing to release, and the answer says so. A target another Team
   * holds is refused, because releasing it would end that Team's conversation.
   */
  async unbind(
    target: FeishuTarget,
    requireOwner?: string,
  ): Promise<
    | (FeishuRemovedRoute & {
        teamName: string;
        nextServingTeamName: string | null;
      })
    | null
  > {
    // The removed row is reported from inside the commit that deletes it, the
    // way `forgetTeam` reports its routes: a snapshot read before this commit
    // would miss a root `fillTopicRoot` committed just ahead of it.
    let removed:
      | (FeishuRemovedRoute & {
          teamName: string;
          nextServingTeamName: string | null;
        })
      | null = null;
    await updateRoutingDocument(this.store, this.opts.stateDir, (document) => {
      const key = targetKey(target);
      const kept: FeishuBindingRecord[] = [];
      for (const row of document.bindings) {
        if (targetKey(fromRecord(row.target)) !== key) {
          kept.push(row);
          continue;
        }
        if (requireOwner !== undefined && row.team_name !== requireOwner) {
          throw new PublicInvokeFailure(
            'This Feishu conversation is routed to another Team. Only the ' +
              'Dispatcher can release it.',
          );
        }
        removed = {
          target: fromRecord(row.target),
          display: row.display,
          rootMessageId: row.root_message_id,
          teamName: row.team_name,
          nextServingTeamName: null,
        };
      }
      if (removed === null) return false;
      document.bindings = kept;
      removed.nextServingTeamName = boundPlan(kept, target)?.teamName ?? null;
      return true;
    });
    return removed;
  }

  /**
   * Forget everything that reaches a Team: its routes and the documents it
   * followed, in one commit.
   *
   * Two kinds of evidence lead here — Core said the Team closed, or a
   * submission was rejected before admission — and both go through this one
   * commit, because a second synchronous authority would only disagree with
   * disk. Repeating it is free: a Team with no rows left changes nothing and
   * writes nothing, which is what closes the window between a Team closing and
   * the commit that records it.
   */
  async forgetTeam(teamName: string): Promise<{
    removed: readonly FeishuRemovedRoute[];
    subscriptions: readonly FeishuDocSubscriptionRecord[];
  }> {
    const removed: FeishuRemovedRoute[] = [];
    const subscriptions: FeishuDocSubscriptionRecord[] = [];
    await updateRoutingDocument(this.store, this.opts.stateDir, (document) => {
      const kept = document.bindings.filter((row) => {
        if (row.team_name !== teamName) return true;
        removed.push({
          target: fromRecord(row.target),
          display: row.display,
          rootMessageId: row.root_message_id,
        });
        return false;
      });
      const keptSubscriptions = document.subscriptions.filter((row) => {
        if (row.team_name !== teamName) return true;
        subscriptions.push(row);
        return false;
      });
      const prefs = document.cot_preferences;
      const hadCotPref = prefs !== undefined && Object.hasOwn(prefs, teamName);
      const changed =
        kept.length !== document.bindings.length ||
        keptSubscriptions.length !== document.subscriptions.length ||
        hadCotPref;
      if (!changed) return false;
      document.bindings = kept;
      document.subscriptions = keptSubscriptions;
      if (hadCotPref && prefs !== undefined) {
        delete prefs[teamName];
        if (Object.keys(prefs).length === 0) delete document.cot_preferences;
      }
      return true;
    });
    // Reported apart from `removed` rather than folded into it: a removed route
    // is announced back into the conversation it named, and a subscription has
    // no conversation to announce into.
    return { removed, subscriptions };
  }

  listBindings(): readonly FeishuBindingView[] {
    const spaces = new Map(
      this.store.current.spaces.map((row) => [row.space_id, row]),
    );
    return this.store.current.bindings.map((row) => ({
      target_kind: row.target.kind,
      chat_id: row.target.chat_id,
      thread_id: row.target.thread_id ?? null,
      display: row.display,
      team_name: row.team_name,
      space_name:
        row.space_id === null
          ? null
          : (spaces.get(row.space_id)?.space_name ?? null),
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
  }

  // ── Document subscriptions ─────────────────────────────────────────────

  /**
   * Follow one document for one recipient, and say whether it was already
   * followed.
   *
   * The row a recipient may write is its own and only its own, because
   * `teamName` is the caller's identity rather than an argument. Re-subscribing
   * changes nothing and writes nothing — the row already says what it would
   * say, and `created_at` is when the following started.
   */
  async subscribe(input: {
    fileToken: string;
    fileType: string;
    teamName: string | null;
  }): Promise<{ alreadySubscribed: boolean }> {
    const existing = { found: false };
    await updateRoutingDocument(this.store, this.opts.stateDir, (document) => {
      const row = document.subscriptions.find(
        (candidate) =>
          candidate.file_token === input.fileToken &&
          candidate.team_name === input.teamName,
      );
      if (row !== undefined) {
        existing.found = true;
        return false;
      }
      document.subscriptions.push({
        file_token: input.fileToken,
        file_type: input.fileType,
        team_name: input.teamName,
        created_at: Date.now(),
      });
      return true;
    });
    return { alreadySubscribed: existing.found };
  }

  /**
   * Stop following one document, for one recipient.
   *
   * Two things reach here and both mean the same row: the recipient asked, or
   * a delivery to it was refused before admission. A document nobody was
   * following is not a failure — there is simply nothing to release.
   */
  async unsubscribe(
    fileToken: string,
    teamName: string | null,
  ): Promise<boolean> {
    const removed = { any: false };
    await updateRoutingDocument(this.store, this.opts.stateDir, (document) => {
      const kept = document.subscriptions.filter(
        (row) => row.file_token !== fileToken || row.team_name !== teamName,
      );
      if (kept.length === document.subscriptions.length) return false;
      document.subscriptions = kept;
      removed.any = true;
      return true;
    });
    return removed.any;
  }

  /** Every recipient a comment on this document must reach. */
  subscribersFor(fileToken: string): readonly FeishuDocSubscriptionRecord[] {
    return this.store.current.subscriptions.filter(
      (row) => row.file_token === fileToken,
    );
  }

  /** The rows one recipient owns — what it may see, and what it may remove. */
  listSubscriptions(
    teamName: string | null,
  ): readonly FeishuDocumentSubscriptionView[] {
    return this.store.current.subscriptions
      .filter((row) => row.team_name === teamName)
      .map((row) => ({
        file_token: row.file_token,
        file_type: row.file_type,
        created_at: row.created_at,
      }));
  }

  // ── Collaboration Space policy ─────────────────────────────────────────

  async bindSpace(input: {
    spaceName: string;
    containerChatId: string;
    display: string | null;
    leaderAgentRuntime: string;
    identity: string | null;
    repo: FeishuSpaceRepoPolicy | null;
  }): Promise<FeishuSpaceRecord> {
    const id = deriveSpaceId({
      dispatcherId: this.opts.dispatcherId,
      channelId: this.opts.channelId,
      containerChatId: input.containerChatId,
    });
    const committed: { record: FeishuSpaceRecord | undefined } = {
      record: undefined,
    };
    await updateRoutingDocument(this.store, this.opts.stateDir, (document) => {
      const now = Date.now();
      const existing = document.spaces.find((row) => row.space_id === id);
      const conflicting = document.spaces.find(
        (row) => row.space_name === input.spaceName && row.space_id !== id,
      );
      if (conflicting !== undefined) {
        throw new PublicInvokeFailure(
          `Collaboration space ${JSON.stringify(input.spaceName)} is ` +
            'already bound to another Feishu chat. Choose another name, or ' +
            'unbind that space first.',
        );
      }
      // The space side of the document invariant stated on
      // `FeishuRoutingDocument`. Only a whole-chat row conflicts; the topic
      // rows a Space installs as it provisions do not, so re-registering a
      // Space that already has live topics keeps working.
      const wholeChat = document.bindings.find(
        (row) =>
          row.target.kind === 'group' &&
          row.target.chat_id === input.containerChatId,
      );
      if (wholeChat !== undefined) {
        throw new PublicInvokeFailure(
          `This Feishu chat is bound as a whole to Team ` +
            `${JSON.stringify(wholeChat.team_name)}, which would answer for ` +
            'every topic in it and leave new topics without a Team of their ' +
            'own. Unbind the chat first, then register the space.',
        );
      }
      if (existing === undefined) {
        const created: FeishuSpaceRecord = {
          space_id: id,
          space_name: input.spaceName,
          container_chat_id: input.containerChatId,
          display: input.display,
          leader_agent_runtime: input.leaderAgentRuntime,
          identity: input.identity,
          repo: input.repo,
          created_at: now,
          updated_at: now,
        };
        document.spaces.push(created);
        committed.record = created;
        return true;
      }
      existing.space_name = input.spaceName;
      existing.display = input.display;
      existing.leader_agent_runtime = input.leaderAgentRuntime;
      existing.identity = input.identity;
      existing.repo = input.repo;
      existing.updated_at = now;
      committed.record = existing;
      return true;
    });
    const saved = committed.record;
    if (saved === undefined) {
      throw new Error('feishu space policy was not saved');
    }
    return saved;
  }

  /**
   * Stop provisioning for a space without touching what it already produced.
   *
   * The Teams it created are ordinary Teams and the bindings it installed keep
   * routing. Removing a policy is a statement about the future only — it is
   * never a dissolve, never a bulk unbind, and never a cancellation of a Team
   * creation already under way.
   */
  async unbindSpace(spaceName: string): Promise<FeishuSpaceRecord | null> {
    const removed: { record: FeishuSpaceRecord | undefined } = {
      record: undefined,
    };
    await updateRoutingDocument(this.store, this.opts.stateDir, (document) => {
      const kept = document.spaces.filter((row) => {
        if (row.space_name !== spaceName) return true;
        removed.record = row;
        return false;
      });
      if (kept.length === document.spaces.length) return false;
      document.spaces = kept;
      return true;
    });
    return removed.record ?? null;
  }

  listSpaces(): readonly FeishuSpaceRecord[] {
    return this.store.current.spaces;
  }
}

/** Resolve against the document being read or committed, including inheritance. */
function boundPlan(
  bindings: readonly FeishuBindingRecord[],
  target: FeishuTarget,
): FeishuRoutingPlanBound | null {
  for (const candidate of resolutionChain(target)) {
    const key = targetKey(candidate);
    const binding = bindings.find(
      (row) => targetKey(fromRecord(row.target)) === key,
    );
    if (binding !== undefined) {
      return { kind: 'bound', teamName: binding.team_name, matched: candidate };
    }
  }
  return null;
}

function resolveBindingGroupAccess(
  existingForSameTeam: FeishuBindingRecord | undefined,
  patch: FeishuGroupAccessPatch | undefined,
): GroupGateOverrides {
  const trustGroup =
    patch?.trustGroup === undefined
      ? existingForSameTeam?.trust_group === true
        ? true
        : undefined
      : patch.trustGroup
        ? true
        : undefined;
  const requireMention =
    patch?.requireMention === undefined
      ? existingForSameTeam?.require_mention
      : patch.requireMention === null
        ? undefined
        : patch.requireMention;
  return {
    ...(trustGroup === true ? { trustGroup: true } : {}),
    ...(requireMention !== undefined ? { requireMention } : {}),
  };
}

function toRecord(target: FeishuTarget): FeishuTargetRecord {
  return {
    kind: target.kind,
    chat_id: target.chatId,
    ...(target.threadId !== undefined ? { thread_id: target.threadId } : {}),
  };
}

function fromRecord(record: FeishuTargetRecord): FeishuTarget {
  return {
    kind: record.kind,
    chatId: record.chat_id,
    ...(record.thread_id !== undefined ? { threadId: record.thread_id } : {}),
  };
}
