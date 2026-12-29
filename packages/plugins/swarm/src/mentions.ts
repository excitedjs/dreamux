import {
  COORDINATOR_ALIAS,
  DEFAULT_CHANNEL,
  type SwarmMemberRecord,
  type SwarmStateFile,
} from './types.js';

/**
 * True when a Swarm member is neither permanently killed nor left pointing at
 * a retired concrete identity (for example after a failed model handoff).
 */
export function isMemberCollaborating(
  state: SwarmStateFile,
  member: SwarmMemberRecord,
): boolean {
  return (
    !member.killed && !state.retiredConcreteNames.includes(member.concreteName)
  );
}

/** Derive ordered member records belonging to a `<name>-<k>` group from `state.members`. */
export function groupMembers(
  state: SwarmStateFile,
  groupName: string,
): SwarmMemberRecord[] {
  return Object.values(state.members).filter((m) => m.group === groupName);
}

const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const PLACEHOLDER_TOKENS = new Set([
  'name',
  'worker',
  'alias',
  'group',
  'channel',
  'someone',
  'member',
]);

/** Validate a Swarm worker alias or base group name. */
export function validateSwarmAlias(name: string): string {
  if (!NAME_PATTERN.test(name)) {
    throw new Error(
      `invalid swarm member name '${name}': must match /^[a-z0-9][a-z0-9_-]{0,23}$/`,
    );
  }
  if (
    name === 'all' ||
    name === 'watchdog' ||
    name === COORDINATOR_ALIAS ||
    name.startsWith(`${COORDINATOR_ALIAS}-`)
  ) {
    throw new Error(`swarm member name '${name}' is reserved`);
  }
  return name;
}

/** Validate a Swarm channel name (without leading `#`). */
export function validateChannelName(name: string): string {
  const normalized = name.startsWith('#') ? name.slice(1) : name;
  if (!NAME_PATTERN.test(normalized)) {
    throw new Error(
      `invalid swarm channel name '${name}': must match /^[a-z0-9][a-z0-9_-]{0,23}$/`,
    );
  }
  return normalized;
}

export interface MentionResolution {
  /** Resolved recipient aliases (including `'coordinator'`), deduplicated, excluding sender & killed. */
  readonly recipients: readonly string[];
  /** Raw mention tokens extracted from the post text. */
  readonly tokens: readonly string[];
  /** Explicit warnings for unknown, killed, archived, unsubscribed, or placeholder mentions. */
  readonly warnings: readonly string[];
}

/**
 * Parse `@<alias>`, `@<group>`, `@all`, `@#<channel>`, and `@coordinator`
 * mentions from a board message. Ignores email addresses (requires start of
 * text or whitespace / punctuation before `@`).
 */
export function extractMentionTokens(text: string): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const regex = /(?:^|[\s([{"'.,:;!?])@(#?[a-zA-Z0-9][a-zA-Z0-9_-]*)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const token = match[1]!.toLowerCase();
    if (!seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
  }
  return tokens;
}

/**
 * Resolve extracted mentions against current Swarm state and posting channel.
 * Mentions cross channels (`@<alias>`, `@<group>`, and `@all` reach live
 * targets whatever channel the post is in; `@#<channel>` wakes subscribed live
 * members plus `@coordinator`). Deduplicates by concrete recipient, excludes
 * sender, killed, and retired members, and emits explicit warnings.
 */
export function resolveMentions(
  state: SwarmStateFile,
  senderAlias: string,
  _channel: string,
  text: string,
): MentionResolution {
  const tokens = extractMentionTokens(text);
  const recipients: string[] = [];
  const seenConcrete = new Set<string>();
  const warnings: string[] = [];

  const addCoordinator = (): void => {
    if (senderAlias === COORDINATOR_ALIAS) return;
    if (seenConcrete.has(COORDINATOR_ALIAS)) return;
    seenConcrete.add(COORDINATOR_ALIAS);
    recipients.push(COORDINATOR_ALIAS);
  };

  const addMember = (alias: string): boolean => {
    if (alias === senderAlias) return false;
    const member = state.members[alias];
    if (member === undefined || !isMemberCollaborating(state, member)) {
      return false;
    }
    if (seenConcrete.has(member.concreteName)) return true;
    seenConcrete.add(member.concreteName);
    recipients.push(alias);
    return true;
  };

  for (const token of tokens) {
    if (token === COORDINATOR_ALIAS) {
      addCoordinator();
      continue;
    }
    if (token === 'all') {
      for (const member of Object.values(state.members)) {
        if (!isMemberCollaborating(state, member)) continue;
        addMember(member.alias);
      }
      continue;
    }
    if (token.startsWith('#')) {
      const chName = token.slice(1);
      if (chName === DEFAULT_CHANNEL) {
        warnings.push(
          "'@#main' is not supported; use '@all' to address everyone",
        );
        continue;
      }
      const ch = state.channels[chName];
      if (ch === undefined) {
        warnings.push(`unknown channel mention '@#${chName}'`);
        continue;
      }
      if (ch.archived) {
        warnings.push(`archived channel mention '@#${chName}'`);
        continue;
      }
      for (const member of Object.values(state.members)) {
        if (!isMemberCollaborating(state, member)) continue;
        if (member.channels.includes(chName)) {
          addMember(member.alias);
        }
      }
      addCoordinator();
      continue;
    }
    const direct = state.members[token];
    if (direct !== undefined) {
      if (direct.killed) {
        warnings.push(`mentioned member '@${token}' is killed`);
      } else if (!isMemberCollaborating(state, direct)) {
        warnings.push(
          `mentioned member '@${token}' is stopped after a failed model handoff; retry swarm(action="model")`,
        );
      } else {
        addMember(token);
      }
      continue;
    }
    const grouped = groupMembers(state, token);
    if (grouped.length > 0) {
      let alive = 0;
      for (const member of grouped) {
        if (isMemberCollaborating(state, member)) {
          alive += 1;
          addMember(member.alias);
        }
      }
      if (alive === 0) {
        warnings.push(`mentioned group '@${token}' has no live members`);
      }
      continue;
    }
    if (PLACEHOLDER_TOKENS.has(token)) {
      warnings.push(`placeholder mention '@${token}' did not match any member`);
    } else {
      warnings.push(`unknown mention '@${token}'`);
    }
  }

  return { recipients, tokens, warnings };
}

/** Expand single, homogeneous (`n`), or sharded (`tasks`) worker specs. */
export function expandWorkerSlices(
  baseName: string,
  brief: string,
  n: number | undefined,
  tasks: readonly string[] | undefined,
): {
  alias: string;
  promptBrief: string;
  sliceTask: string | null;
  group: string | null;
}[] {
  if (tasks !== undefined) {
    if (tasks.length === 0) {
      throw new Error('tasks must contain at least one item');
    }
    return tasks.map((task, index) => ({
      alias: validateSwarmAlias(`${baseName}-${index + 1}`),
      promptBrief: `${brief}\n\nAssigned slice: ${task}`,
      sliceTask: task,
      group: baseName,
    }));
  }
  if (n !== undefined) {
    if (!Number.isInteger(n) || n < 1 || n > 32) {
      throw new Error('n must be an integer between 1 and 32');
    }
    if (n === 1) {
      return [
        { alias: baseName, promptBrief: brief, sliceTask: null, group: null },
      ];
    }
    const out: {
      alias: string;
      promptBrief: string;
      sliceTask: string | null;
      group: string | null;
    }[] = [];
    for (let i = 1; i <= n; i += 1) {
      out.push({
        alias: validateSwarmAlias(`${baseName}-${i}`),
        promptBrief: brief,
        sliceTask: null,
        group: baseName,
      });
    }
    return out;
  }
  return [
    { alias: baseName, promptBrief: brief, sliceTask: null, group: null },
  ];
}

/** Resolve a single member alias or a `<name>-<k>` group base name to member aliases. */
export function resolveTargetAliases(
  state: SwarmStateFile,
  name: string,
): string[] {
  if (state.members[name] !== undefined) return [name];
  return groupMembers(state, name).map((m) => m.alias);
}
