/**
 * Routing tools: bind, unbind, and read this Channel's own bindings.
 *
 * They replaced Team MCP's `bind_channel`/`transfer_back`, and the move is the
 * point: only Feishu knows what a chat, a topic, and a parent group are, so
 * only Feishu can say which of them a Team answers in. There is no
 * `transfer_back` — rebinding a target to a different Team is `bind_channel`
 * with a different `team_name`, and the previous owner is reported back.
 *
 * `bind_channel` and `unbind_channel` exist twice, once per caller, and that is
 * the authorization: two definitions, disjoint catalogs, different authority.
 * The Dispatcher's names a Team and may move any route. The TeamLeader's has no
 * team field at all — its Team is the one Core baked into the lease — and it
 * reaches only routes that are free or already its own. A TeamLeader therefore
 * cannot address another Team, correctly or otherwise, because the argument
 * that would say so does not exist.
 *
 * `list_bindings` stays Dispatcher-only: it is the whole Channel's routing
 * table, which is an operator read rather than a Team's own business. A view
 * that also wants every Team, bound or not, joins it with `team.list`; nothing
 * here mirrors Core state to make that one call. Its query parameters narrow
 * that same read and nothing else — they select rows the caller could already
 * see, so they carry no authority of their own and none of them is a route
 * resolution: a topic that matches nothing is a topic with no row, not a topic
 * nobody answers in.
 */
import { PublicInvokeFailure, quoteModelValue } from '@excitedjs/dreamux-utils';

import type {
  FeishuGroupAccessPatch,
  FeishuGroupAccessSnapshot,
} from '../access/index.js';
import { MAX_UNMENTIONED_COOLDOWN_MS } from '../inbound/unmentioned-batcher.js';
import type { FeishuBindingView } from '../routing/index.js';
import {
  chatTarget,
  topicTarget,
  type FeishuTarget,
} from '../routing/target.js';
import type {
  FeishuToolContext,
  FeishuToolDef,
  FeishuToolResult,
} from './types.js';
import {
  asRecord,
  closedObjectSchema,
  nonEmptyString,
  optionalBoolean,
  optionalLiteral,
  optionalNullableBoolean,
  optionalNullableNonNegativeInt,
  optionalString,
  requireString,
} from './schema.js';

const mutating = { readOnlyHint: false, destructiveHint: false } as const;
// The card is best effort: it is skipped when a topic's reply root cannot be
// read from Feishu, and dropped when the send fails after its one retry.
const BINDING_NOTIFICATION_TEXT =
  'The system will automatically send a notification card on a best-effort basis; no additional user notification is needed.';

function targetPhrase(result: FeishuToolResult): string {
  return result.thread_id !== null
    ? `topic ${quoteModelValue(String(result.thread_id))} in chat ${quoteModelValue(String(result.chat_id))}`
    : `whole chat ${quoteModelValue(String(result.chat_id))}`;
}

function formatGroupAccessSummary(snapshot: FeishuGroupAccessSnapshot): string {
  const mention =
    snapshot.require_mention === 'inherit'
      ? `inherit (effective=${String(snapshot.effective_require_mention)})`
      : String(snapshot.require_mention);
  return ` Group access: trusted_group=${String(snapshot.trusted_group)}, require_mention=${mention}.`;
}

function formatCooldownSummary(result: FeishuToolResult): string {
  const raw = result.unmentioned_cooldown_ms;
  const effective = result.effective_unmentioned_cooldown_ms;
  if (raw === undefined || typeof effective !== 'number') return '';
  const cooldown =
    raw === 'inherit'
      ? `inherit (effective=${effective}ms)`
      : `${String(raw)}ms (effective=${effective}ms)`;
  return ` Unmentioned cooldown: ${cooldown}.`;
}

function bindSuccessText(result: FeishuToolResult): string {
  const groupAccess = result.group_access as unknown as
    FeishuGroupAccessSnapshot | undefined;
  return (
    `Bound ${targetPhrase(result)} to Team ${quoteModelValue(String(result.team_name))}.` +
    (result.previous_team_name !== null
      ? ` Previous binding: ${quoteModelValue(String(result.previous_team_name))}.`
      : '') +
    (groupAccess !== undefined ? formatGroupAccessSummary(groupAccess) : '') +
    formatCooldownSummary(result) +
    ` ${BINDING_NOTIFICATION_TEXT}`
  );
}

function unbindSuccessText(result: FeishuToolResult): string | undefined {
  if (result.unbound !== true) return undefined;
  return (
    `Unbound ${targetPhrase(result)} from Team ${quoteModelValue(String(result.team_name))}. ` +
    BINDING_NOTIFICATION_TEXT
  );
}

interface TargetInput {
  chatId: string;
  threadId: string | null;
}

interface BindInput extends TargetInput {
  teamName: string;
  display: string | null;
  groupAccess?: FeishuGroupAccessPatch;
  unmentionedCooldownMs?: number | null;
}

const groupAccessProperties = {
  trust_group: {
    type: 'boolean',
    description:
      'Optional whole-group trust opt-in for this binding (omit thread_id). ' +
      'true lets ordinary human members in this group interact without ' +
      'individual allow_users or pairing (unless access.json sets ' +
      'group.policy="block"); false clears binding-level trust. Omitting ' +
      'this never grants trust and does not inherit a previous Team’s setting ' +
      'when binding a different Team.',
  },
  require_mention: {
    type: ['boolean', 'null'],
    description:
      'Optional whole-group @mention requirement for this binding (omit ' +
      'thread_id). true requires @mention, false allows unmentioned ordinary ' +
      'human messages (aggregated per conversation), null explicitly clears ' +
      'any binding override to inherit access.json group.require_mention. ' +
      'Omitting this preserves the setting on a same-Team rebind and resets ' +
      'to inherit access.json when binding a different Team.',
  },
  unmentioned_cooldown_ms: {
    type: ['integer', 'null'],
    minimum: 0,
    maximum: MAX_UNMENTIONED_COOLDOWN_MS,
    description:
      'Optional whole-group unmentioned message aggregation cooldown in ' +
      'milliseconds (omit thread_id). Sets the minimum interval between ' +
      'consecutive automatic flushes of unmentioned group messages when ' +
      'require_mention is false (0 disables cooldown while keeping burst ' +
      'debounce); null explicitly clears any binding override to inherit ' +
      'channel config unmentioned_cooldown_ms (default 60000). Omitting ' +
      'this preserves the setting on a same-Team rebind and resets to ' +
      'inherit when binding a different Team.',
  },
};

function parseWholeGroupOptions(
  obj: Record<string, unknown>,
  threadId: string | null,
): {
  groupAccess?: FeishuGroupAccessPatch;
  unmentionedCooldownMs?: number | null;
} {
  const trustGroup = optionalBoolean(obj, 'trust_group');
  const requireMention = optionalNullableBoolean(obj, 'require_mention');
  const unmentionedCooldownMs = optionalNullableNonNegativeInt(
    obj,
    'unmentioned_cooldown_ms',
    MAX_UNMENTIONED_COOLDOWN_MS,
  );
  const hasGroupAccess =
    trustGroup !== undefined || requireMention !== undefined;
  if (!hasGroupAccess && unmentionedCooldownMs === undefined) {
    return {};
  }
  if (threadId !== null) {
    throw new PublicInvokeFailure(
      'trust_group, require_mention, and unmentioned_cooldown_ms apply only to whole-group bindings (omit thread_id).',
    );
  }
  const options: {
    groupAccess?: FeishuGroupAccessPatch;
    unmentionedCooldownMs?: number | null;
  } = {};
  if (hasGroupAccess) {
    const patch: { trustGroup?: boolean; requireMention?: boolean | null } = {};
    if (trustGroup !== undefined) patch.trustGroup = trustGroup;
    if (requireMention !== undefined) patch.requireMention = requireMention;
    options.groupAccess = patch;
  }
  if (unmentionedCooldownMs !== undefined) {
    options.unmentionedCooldownMs = unmentionedCooldownMs;
  }
  return options;
}

const targetProperties = {
  chat_id: {
    ...nonEmptyString,
    description: 'Feishu chat id (an ordinary group, or a topic group).',
  },
  thread_id: {
    ...nonEmptyString,
    description:
      'Optional Feishu topic/thread id. Supply it to route one topic ' +
      'instead of the whole chat.',
  },
};

const displayProperty = {
  ...nonEmptyString,
  description: 'Optional human label for this target in listings.',
};

function parseTarget(obj: Record<string, unknown>): TargetInput {
  return {
    chatId: requireString(obj, 'chat_id'),
    threadId: optionalString(obj, 'thread_id'),
  };
}

function bindTarget(input: TargetInput): FeishuTarget {
  // The MCP wire input has no chat kind; only inbound projection can identify a DM.
  return input.threadId === null
    ? chatTarget(input.chatId, 'group')
    : topicTarget(input.chatId, input.threadId);
}

/**
 * The Team this call already belongs to.
 *
 * Not a check on the arguments — there is nothing to check. It reads the Team
 * Core bound into the lease, which is the only Team a self-service definition
 * can ever act on.
 */
function leaseTeamName(ctx: FeishuToolContext): string {
  if (ctx.caller.kind !== 'team_leader') {
    // Unreachable: a self-service definition is advertised to, and resolved
    // for, the TeamLeader caller alone.
    throw new Error('a self-service routing tool requires a TeamLeader caller');
  }
  return ctx.caller.team_name;
}

async function runBind(
  ctx: FeishuToolContext,
  input: BindInput,
  options?: { requireOwner?: string; forbidOtherTeamTopicsInChat?: boolean },
): Promise<FeishuToolResult> {
  const result = await ctx.session.bindings.bindChannel({
    target: bindTarget(input),
    teamName: input.teamName,
    display: input.display,
    ...(options?.requireOwner !== undefined
      ? { requireOwner: options.requireOwner }
      : {}),
    ...(options?.forbidOtherTeamTopicsInChat === true
      ? { forbidOtherTeamTopicsInChat: true }
      : {}),
    ...(input.groupAccess !== undefined
      ? { groupAccess: input.groupAccess }
      : {}),
    ...(input.unmentionedCooldownMs !== undefined
      ? { unmentionedCooldownMs: input.unmentionedCooldownMs }
      : {}),
  });
  return {
    chat_id: input.chatId,
    thread_id: input.threadId,
    team_name: result.team_name,
    previous_team_name: result.previous_team_name,
    ...(result.group_access !== undefined
      ? {
          group_access: {
            trusted_group: result.group_access.trusted_group,
            require_mention: result.group_access.require_mention,
            effective_require_mention:
              result.group_access.effective_require_mention,
          },
        }
      : {}),
    ...(result.unmentioned_cooldown_ms !== undefined
      ? {
          unmentioned_cooldown_ms: result.unmentioned_cooldown_ms,
          effective_unmentioned_cooldown_ms:
            result.effective_unmentioned_cooldown_ms,
        }
      : {}),
  };
}

async function runUnbind(
  ctx: FeishuToolContext,
  input: TargetInput,
  requireOwner?: string,
): Promise<FeishuToolResult> {
  const result = await ctx.session.bindings.unbindChannel(
    bindTarget(input),
    requireOwner,
  );
  return {
    chat_id: input.chatId,
    thread_id: input.threadId,
    unbound: result.team_name !== null,
    team_name: result.team_name,
  };
}

export const bindChannelDef: FeishuToolDef<BindInput> = {
  name: 'bind_channel',
  title: 'Bind a Feishu conversation to a Team',
  description:
    'Route a Feishu group or topic to a Team. Inbound messages there are ' +
    "delivered to that Team's TeamLeader. Rebinding reports the " +
    'previous Team.',
  callers: ['dispatcher'],
  inputSchema: closedObjectSchema(
    {
      ...targetProperties,
      team_name: {
        ...nonEmptyString,
        description:
          'team_name of an existing, open Team; a missing or closed Team ' +
          'is refused and nothing changes.',
      },
      display: displayProperty,
      ...groupAccessProperties,
    },
    ['chat_id', 'team_name'],
  ),
  annotations: mutating,
  successText: bindSuccessText,
  parse(raw) {
    const obj = asRecord(raw, 'bind_channel arguments');
    const target = parseTarget(obj);
    const wholeGroup = parseWholeGroupOptions(obj, target.threadId);
    return {
      ...target,
      teamName: requireString(obj, 'team_name'),
      display: optionalString(obj, 'display'),
      ...wholeGroup,
    };
  },
  async handle(ctx, input) {
    return runBind(ctx, input);
  },
};

export const leaderBindChannelDef: FeishuToolDef<
  TargetInput & {
    display: string | null;
    groupAccess?: FeishuGroupAccessPatch;
    unmentionedCooldownMs?: number | null;
  }
> = {
  name: 'bind_channel',
  title: 'Bind a Feishu conversation to your Team',
  description:
    'Route a Feishu group or topic to your own Team, so messages there ' +
    'reach you directly. Whole-group binds may rebind a chat previously ' +
    'routed to another Team (omitted trust_group, require_mention, and ' +
    'unmentioned_cooldown_ms reset to defaults rather than inheriting the ' +
    'previous Team’s settings). Topic binds only claim topics that are ' +
    'unbound or already owned by your Team, and whole-group options are ' +
    'refused when another Team owns an exact topic in the chat.',
  callers: ['team_leader'],
  inputSchema: closedObjectSchema(
    {
      ...targetProperties,
      display: displayProperty,
      ...groupAccessProperties,
    },
    ['chat_id'],
  ),
  annotations: mutating,
  successText: bindSuccessText,
  parse(raw) {
    const obj = asRecord(raw, 'bind_channel arguments');
    const target = parseTarget(obj);
    const wholeGroup = parseWholeGroupOptions(obj, target.threadId);
    return {
      ...target,
      display: optionalString(obj, 'display'),
      ...wholeGroup,
    };
  },
  async handle(ctx, input) {
    const teamName = leaseTeamName(ctx);
    return runBind(
      ctx,
      { ...input, teamName },
      input.threadId !== null
        ? { requireOwner: teamName }
        : input.groupAccess !== undefined ||
            input.unmentionedCooldownMs !== undefined
          ? { forbidOtherTeamTopicsInChat: true }
          : undefined,
    );
  },
};

export const unbindChannelDef: FeishuToolDef<TargetInput> = {
  name: 'unbind_channel',
  title: 'Unbind a Feishu conversation',
  description:
    'Stop routing a Feishu group or topic to a Team. The Team is not ' +
    'dissolved and keeps working; the conversation simply has no route.',
  callers: ['dispatcher'],
  inputSchema: closedObjectSchema(targetProperties, ['chat_id']),
  annotations: mutating,
  successText: unbindSuccessText,
  parse(raw) {
    return parseTarget(asRecord(raw, 'unbind_channel arguments'));
  },
  async handle(ctx, input) {
    return runUnbind(ctx, input);
  },
};

export const leaderUnbindChannelDef: FeishuToolDef<TargetInput> = {
  name: 'unbind_channel',
  title: 'Release one of your Feishu conversations',
  description:
    'Stop routing a Feishu group or topic to your own Team. Your Team keeps ' +
    'working; the conversation simply has no route. A conversation that is ' +
    'not routed to you is left untouched.',
  callers: ['team_leader'],
  inputSchema: closedObjectSchema(targetProperties, ['chat_id']),
  annotations: mutating,
  successText: unbindSuccessText,
  parse(raw) {
    return parseTarget(asRecord(raw, 'unbind_channel arguments'));
  },
  async handle(ctx, input) {
    return runUnbind(ctx, input, leaseTeamName(ctx));
  },
};

/**
 * The kinds a query may ask for.
 *
 * `p2p` is left out because a direct chat is not a place a Team can be
 * published to (`isBindableTarget`), and both installers keep that rule: the
 * bind tools build their target with `bindTarget`, which spells only these
 * two, and automatic provisioning is reached only through `FeishuRouting.plan`,
 * which answers `dispatcher` for a direct chat before a provision plan exists.
 * `FeishuTargetRecord` still types the kind, so this is the product rule rather
 * than a shape the document enforces.
 */
const QUERYABLE_TARGET_KINDS = ['group', 'topic'] as const;

interface ListBindingsQuery {
  teamName: string | null;
  chatId: string | null;
  threadId: string | null;
  targetKind: (typeof QUERYABLE_TARGET_KINDS)[number] | null;
}

function matchesQuery(
  row: FeishuBindingView,
  query: ListBindingsQuery,
): boolean {
  return (
    (query.teamName === null || row.team_name === query.teamName) &&
    (query.chatId === null || row.chat_id === query.chatId) &&
    (query.threadId === null || row.thread_id === query.threadId) &&
    (query.targetKind === null || row.target_kind === query.targetKind)
  );
}

export const listBindingsDef: FeishuToolDef<ListBindingsQuery> = {
  name: 'list_bindings',
  title: 'List Feishu bindings',
  description:
    'List the Feishu targets this channel routes, with the Team each routes ' +
    'to. This is the authoritative binding read for this channel; combine it ' +
    'with the Team list to see unbound Teams. Every filter is optional and ' +
    'matched exactly; several of them narrow together, and no filter at all ' +
    'returns the whole table. Matching nothing is an answer, not a failure — ' +
    'and it means no row, not that nobody answers there: a topic with no row ' +
    "of its own is still served by its chat's binding.",
  callers: ['dispatcher'],
  inputSchema: closedObjectSchema({
    team_name: {
      ...nonEmptyString,
      description: 'Return only the routes that reach this Team.',
    },
    chat_id: {
      ...nonEmptyString,
      description:
        "Return only routes in this chat: the chat's own binding and every " +
        'topic binding under it.',
    },
    thread_id: {
      ...nonEmptyString,
      description: 'Return only the binding of this Feishu topic.',
    },
    target_kind: {
      type: 'string',
      enum: [...QUERYABLE_TARGET_KINDS],
      description:
        'Return only whole-chat bindings (group) or only topic bindings ' +
        '(topic).',
    },
  }),
  outputSchema: closedObjectSchema(
    {
      channel_id: nonEmptyString,
      bindings: {
        type: 'array',
        items: closedObjectSchema(
          {
            target_kind: { type: 'string' },
            chat_id: nonEmptyString,
            thread_id: { type: ['string', 'null'] },
            display: { type: ['string', 'null'] },
            team_name: nonEmptyString,
            space_name: { type: ['string', 'null'] },
            created_at: { type: 'number' },
            updated_at: { type: 'number' },
          },
          [
            'target_kind',
            'chat_id',
            'thread_id',
            'display',
            'team_name',
            'space_name',
            'created_at',
            'updated_at',
          ],
        ),
      },
    },
    ['channel_id', 'bindings'],
  ),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
  parse(raw) {
    const obj = asRecord(raw ?? {}, 'list_bindings arguments');
    return {
      teamName: optionalString(obj, 'team_name'),
      chatId: optionalString(obj, 'chat_id'),
      threadId: optionalString(obj, 'thread_id'),
      targetKind: optionalLiteral(obj, 'target_kind', QUERYABLE_TARGET_KINDS),
    };
  },
  async handle(ctx, query) {
    return {
      channel_id: ctx.session.channelId,
      bindings: ctx.session.routing
        .listBindings()
        .filter((row) => matchesQuery(row, query))
        .map((row) => ({ ...row })),
    };
  },
};
