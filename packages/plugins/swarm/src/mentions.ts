import {
  COORDINATOR_ALIAS,
  DEFAULT_CHANNEL,
  SwarmDomainError,
  getOwn,
  hasOwn,
  type SwarmBoardEntry,
  type SwarmMemberRecord,
  type SwarmStateFile,
} from './types.js';

const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const NUMBERED_SUFFIX_PATTERN = /^(.+)-(\d+)$/;
const DONE_MARKER = /^\[done\](?:\s|$)/i;
const PLACEHOLDER_TOKENS = new Set([
  'name',
  'worker',
  'alias',
  'group',
  'channel',
  'someone',
  'member',
]);

/** Derive the numbered group when the prefix does not name a standalone member. */
export function groupMembers(
  state: SwarmStateFile,
  prefix: string,
): SwarmMemberRecord[] {
  if (hasOwn(state.members, prefix)) return [];
  const start = `${prefix}-`;
  return Object.values(state.members).filter(
    (member) =>
      member.alias.startsWith(start) &&
      /^\d+$/.test(member.alias.slice(start.length)),
  );
}

/** Validate a Swarm worker alias or base group name. */
export function validateSwarmAlias(name: string): string {
  if (!NAME_PATTERN.test(name)) {
    throw new SwarmDomainError(
      `invalid swarm member name '${name}': must match /^[a-z0-9][a-z0-9_-]{0,23}$/`,
    );
  }
  if (
    name === 'all' ||
    name === 'watchdog' ||
    name === COORDINATOR_ALIAS ||
    name.startsWith(`${COORDINATOR_ALIAS}-`)
  ) {
    throw new SwarmDomainError(`swarm member name '${name}' is reserved`);
  }
  return name;
}

/** Validate a Swarm channel name (without leading `#`). */
export function validateChannelName(name: string): string {
  const normalized = name.startsWith('#') ? name.slice(1) : name;
  if (!NAME_PATTERN.test(normalized)) {
    throw new SwarmDomainError(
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

/** Strip Markdown code examples before interpreting board control markers. */
export function stripBoardCode(text: string): string {
  return text.replace(
    /```[\s\S]*?(?:```|$)|(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g,
    ' ',
  );
}

/** Whether a board entry closes the current Swarm round (`[done]` in `#main` by coordinator with no `@`). */
export function isSwarmDonePost(entry: SwarmBoardEntry): boolean {
  return (
    entry.kind !== 'stall' &&
    entry.from === COORDINATOR_ALIAS &&
    entry.channel === DEFAULT_CHANNEL &&
    entry.mentions.length === 0 &&
    DONE_MARKER.test(stripBoardCode(entry.text).trimStart())
  );
}

/** Parse wakeup addresses outside code examples and identifiers such as email user names. */
export function extractMentionTokens(text: string): string[] {
  const pattern =
    /(?<![a-zA-Z0-9._+-])@(#?[a-zA-Z0-9][a-zA-Z0-9_-]*)(?![a-zA-Z0-9_-])/g;
  return [
    ...new Set(
      Array.from(stripBoardCode(text).matchAll(pattern), (match) =>
        match[1]!.toLowerCase(),
      ),
    ),
  ];
}

/**
 * Resolve extracted mentions against current Swarm state.
 * Mentions cross channels (`@<alias>`, `@<group>`, and `@all` reach live
 * targets whatever channel the post is in; `@#<channel>` wakes subscribed live
 * members plus `@coordinator`). Deduplicates by concrete recipient, excludes
 * sender and killed members, and emits explicit warnings.
 */
export function resolveMentions(
  state: SwarmStateFile,
  senderAlias: string,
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
    const member = getOwn(state.members, alias);
    if (member === undefined || member.killed) {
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
      addCoordinator();
      for (const member of Object.values(state.members)) {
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
      const ch = getOwn(state.channels, chName);
      if (ch === undefined) {
        warnings.push(`unknown channel mention '@#${chName}'`);
        continue;
      }
      if (ch.archived) {
        warnings.push(`archived channel mention '@#${chName}'`);
        continue;
      }
      for (const member of Object.values(state.members)) {
        if (member.channels.includes(chName)) {
          addMember(member.alias);
        }
      }
      addCoordinator();
      continue;
    }
    const direct = getOwn(state.members, token);
    if (direct !== undefined) {
      if (direct.killed) {
        warnings.push(`mentioned member '@${token}' is killed`);
      } else {
        addMember(token);
      }
      continue;
    }
    const grouped = groupMembers(state, token);
    if (grouped.length > 0) {
      let alive = 0;
      for (const member of grouped) {
        if (!member.killed) {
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
}[] {
  if (tasks !== undefined) {
    if (tasks.length === 0) {
      throw new SwarmDomainError('tasks must contain at least one item');
    }
    return tasks.map((task, index) => ({
      alias: validateSwarmAlias(`${baseName}-${index + 1}`),
      promptBrief: `${brief}\n\nAssigned slice: ${task}`,
      sliceTask: task,
    }));
  }
  if (n !== undefined) {
    if (!Number.isInteger(n) || n < 1 || n > 32) {
      throw new SwarmDomainError('n must be an integer between 1 and 32');
    }
    if (n === 1) {
      return [{ alias: baseName, promptBrief: brief, sliceTask: null }];
    }
    const out: {
      alias: string;
      promptBrief: string;
      sliceTask: string | null;
    }[] = [];
    for (let i = 1; i <= n; i += 1) {
      out.push({
        alias: validateSwarmAlias(`${baseName}-${i}`),
        promptBrief: brief,
        sliceTask: null,
      });
    }
    return out;
  }
  return [{ alias: baseName, promptBrief: brief, sliceTask: null }];
}

/** Resolve a single member alias or a `<name>-<k>` group base name to member aliases. */
export function resolveTargetAliases(
  state: SwarmStateFile,
  name: string,
): string[] {
  if (hasOwn(state.members, name)) return [name];
  return groupMembers(state, name).map((m) => m.alias);
}

/**
 * Detect concurrent alias or numbered-group prefix conflicts against in-flight
 * reservations (e.g., `add("worker-3")` racing `add("worker", n: 2)`, or
 * `add("worker")` racing `add("worker-1")`) while preserving sequential
 * derived-group additions once prior adds have settled.
 */
export function findReservationConflict(
  reservations: ReadonlyMap<string, string | null>,
  reservedKeys: readonly string[],
): string | null {
  for (const key of reservedKeys) {
    if (reservations.has(key)) return key;
    const numbered = NUMBERED_SUFFIX_PATTERN.exec(key);
    if (numbered !== null && reservations.has(numbered[1]!)) {
      return numbered[1]!;
    }
    const prefix = `${key}-`;
    for (const active of reservations.keys()) {
      if (
        active.startsWith(prefix) &&
        /^\d+$/.test(active.slice(prefix.length))
      ) {
        return key;
      }
    }
  }
  return null;
}
