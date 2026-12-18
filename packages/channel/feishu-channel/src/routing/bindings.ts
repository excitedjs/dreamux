/**
 * Pure binding resolution, whole-group policy projection, and bind upsert
 * helpers over `FeishuRoutingDocument`.
 */
import { PublicInvokeFailure } from '@excitedjs/dreamux-utils';

import type { GroupGateOverrides } from '../access/gate.js';
import type { FeishuGroupAccessPatch } from '../access/index.js';
import type {
  FeishuBindingRecord,
  FeishuRoutingDocument,
  FeishuTargetRecord,
} from './document.js';
import {
  containingChat,
  resolutionChain,
  targetKey,
  type FeishuTarget,
} from './target.js';

export interface BoundRouteMatch {
  readonly kind: 'bound';
  readonly teamName: string;
  readonly matched: FeishuTarget;
}

export interface GroupAccessTransition {
  readonly previous: GroupGateOverrides;
  readonly next: GroupGateOverrides;
}

export interface BindMutationInput {
  readonly target: FeishuTarget;
  readonly teamName: string;
  readonly display: string | null;
  readonly spaceId: string | null;
  readonly rootMessageId: string | null;
  readonly requireOwner?: string | undefined;
  readonly forbidOtherTeamTopicsInChat?: boolean | undefined;
  readonly groupAccess?: FeishuGroupAccessPatch | undefined;
  readonly unmentionedCooldownMs?: number | null | undefined;
}

export interface BindMutationOutcome {
  readonly changed: boolean;
  readonly previousTeamName: string | null;
  readonly previousServingTeamName: string | null;
  readonly rootMessageId: string | null;
  readonly unmentionedCooldownMs?: number;
  readonly unmentionedCooldownChanged: boolean;
  readonly groupAccessTransition?: GroupAccessTransition;
}

export function toTargetRecord(target: FeishuTarget): FeishuTargetRecord {
  return {
    kind: target.kind,
    chat_id: target.chatId,
    ...(target.threadId !== undefined ? { thread_id: target.threadId } : {}),
  };
}

export function fromTargetRecord(record: FeishuTargetRecord): FeishuTarget {
  return {
    kind: record.kind,
    chatId: record.chat_id,
    ...(record.thread_id !== undefined ? { threadId: record.thread_id } : {}),
  };
}

/** Resolve against the document being read or committed, including inheritance. */
export function boundPlan(
  bindings: readonly FeishuBindingRecord[],
  target: FeishuTarget,
): BoundRouteMatch | null {
  for (const candidate of resolutionChain(target)) {
    const key = targetKey(candidate);
    const binding = bindings.find(
      (row) => targetKey(fromTargetRecord(row.target)) === key,
    );
    if (binding !== undefined) {
      return { kind: 'bound', teamName: binding.team_name, matched: candidate };
    }
  }
  return null;
}

export function wholeGroupBindingForChat(
  bindings: readonly FeishuBindingRecord[],
  chatId: string,
): FeishuBindingRecord | undefined {
  return bindings.find(
    (candidate) =>
      candidate.target.kind === 'group' && candidate.target.chat_id === chatId,
  );
}

export function wholeGroupBindingForTarget(
  bindings: readonly FeishuBindingRecord[],
  target: FeishuTarget,
): FeishuBindingRecord | undefined {
  const plan = boundPlan(bindings, target);
  if (plan === null) return undefined;
  if (plan.matched.kind === 'group') {
    return wholeGroupBindingForChat(bindings, plan.matched.chatId);
  }
  const parentKey = targetKey(containingChat(target));
  const parent = bindings.find(
    (row) => targetKey(fromTargetRecord(row.target)) === parentKey,
  );
  return parent !== undefined && parent.team_name === plan.teamName
    ? parent
    : undefined;
}

export function groupOverridesFromRow(
  row: FeishuBindingRecord | undefined,
): GroupGateOverrides {
  if (row === undefined) return {};
  return {
    ...(row.trust_group === true ? { trustGroup: true } : {}),
    ...(row.require_mention !== undefined
      ? { requireMention: row.require_mention }
      : {}),
  };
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

function resolveBindingUnmentionedCooldown(
  existingForSameTeam: FeishuBindingRecord | undefined,
  patch: number | null | undefined,
): number | undefined {
  if (patch === undefined) return existingForSameTeam?.unmentioned_cooldown_ms;
  if (patch === null) return undefined;
  return patch;
}

/** Mutate `document.bindings` in place for one serialized `bind` commit. */
export function applyBindMutation(
  document: FeishuRoutingDocument,
  input: BindMutationInput,
  now: number,
): BindMutationOutcome {
  const key = targetKey(input.target);
  const previousServingTeamName =
    boundPlan(document.bindings, input.target)?.teamName ?? null;
  if (
    input.target.kind === 'group' &&
    document.spaces.some((row) => row.container_chat_id === input.target.chatId)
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
    (row) => targetKey(fromTargetRecord(row.target)) === key,
  );
  if (
    input.requireOwner !== undefined &&
    ((existing !== undefined && existing.team_name !== input.requireOwner) ||
      (previousServingTeamName !== null &&
        previousServingTeamName !== input.requireOwner))
  ) {
    throw new PublicInvokeFailure(
      'This Feishu conversation is already routed to another Team. ' +
        'Ask the Dispatcher to move it.',
    );
  }
  const prevAccess: GroupGateOverrides =
    input.target.kind === 'group' ? groupOverridesFromRow(existing) : {};

  if (existing !== undefined) {
    const previousTeamName = existing.team_name;
    const prevCooldown =
      input.target.kind === 'group'
        ? existing.unmentioned_cooldown_ms
        : undefined;
    const rootMessageId = input.rootMessageId ?? existing.root_message_id;
    const sameTeam = existing.team_name === input.teamName;
    const nextAccess = resolveBindingGroupAccess(
      sameTeam ? existing : undefined,
      input.groupAccess,
    );
    const nextCooldown = resolveBindingUnmentionedCooldown(
      sameTeam ? existing : undefined,
      input.unmentionedCooldownMs,
    );
    const groupAccessTransition =
      input.target.kind === 'group' &&
      ((prevAccess.trustGroup === true) !== (nextAccess.trustGroup === true) ||
        prevAccess.requireMention !== nextAccess.requireMention)
        ? { previous: prevAccess, next: nextAccess }
        : undefined;
    const nextTrust = nextAccess.trustGroup === true ? true : undefined;
    const nextMention = nextAccess.requireMention;
    const unchanged =
      existing.team_name === input.teamName &&
      existing.display === input.display &&
      existing.space_id === input.spaceId &&
      existing.root_message_id === rootMessageId &&
      existing.trust_group === nextTrust &&
      existing.require_mention === nextMention &&
      existing.unmentioned_cooldown_ms === nextCooldown;
    if (!unchanged) {
      existing.team_name = input.teamName;
      existing.display = input.display;
      existing.space_id = input.spaceId;
      existing.root_message_id = rootMessageId;
      if (nextTrust === true) existing.trust_group = true;
      else delete existing.trust_group;
      if (nextMention !== undefined) existing.require_mention = nextMention;
      else delete existing.require_mention;
      if (nextCooldown !== undefined) {
        existing.unmentioned_cooldown_ms = nextCooldown;
      } else {
        delete existing.unmentioned_cooldown_ms;
      }
      existing.updated_at = now;
    }
    return {
      changed: !unchanged,
      previousTeamName,
      previousServingTeamName,
      rootMessageId,
      ...(nextCooldown !== undefined
        ? { unmentionedCooldownMs: nextCooldown }
        : {}),
      unmentionedCooldownChanged: prevCooldown !== nextCooldown,
      ...(groupAccessTransition !== undefined ? { groupAccessTransition } : {}),
    };
  }

  const nextAccess = resolveBindingGroupAccess(undefined, input.groupAccess);
  const nextCooldown = resolveBindingUnmentionedCooldown(
    undefined,
    input.unmentionedCooldownMs,
  );
  const groupAccessTransition =
    input.target.kind === 'group' &&
    (nextAccess.trustGroup === true || nextAccess.requireMention !== undefined)
      ? { previous: prevAccess, next: nextAccess }
      : undefined;
  document.bindings.push({
    target: toTargetRecord(input.target),
    display: input.display,
    team_name: input.teamName,
    space_id: input.spaceId,
    root_message_id: input.rootMessageId,
    ...(nextAccess.trustGroup === true ? { trust_group: true } : {}),
    ...(nextAccess.requireMention !== undefined
      ? { require_mention: nextAccess.requireMention }
      : {}),
    ...(nextCooldown !== undefined
      ? { unmentioned_cooldown_ms: nextCooldown }
      : {}),
    created_at: now,
    updated_at: now,
  });
  return {
    changed: true,
    previousTeamName: null,
    previousServingTeamName,
    rootMessageId: input.rootMessageId,
    ...(nextCooldown !== undefined
      ? { unmentionedCooldownMs: nextCooldown }
      : {}),
    unmentionedCooldownChanged: nextCooldown !== undefined,
    ...(groupAccessTransition !== undefined ? { groupAccessTransition } : {}),
  };
}
