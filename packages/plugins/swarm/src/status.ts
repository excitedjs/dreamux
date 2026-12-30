import type { Team } from '@excitedjs/dreamux-types';

import type { SwarmStore } from './store.js';
import {
  COORDINATOR_ALIAS,
  assertActiveWorkerCaller,
  formatSwarmTime,
  type JsonRecord,
  type SwarmCaller,
} from './types.js';

export interface SwarmRosterMemberRow {
  readonly name: string;
  readonly role: 'coordinator' | 'worker';
  readonly state: 'waiting' | 'working' | 'stopped' | 'killed';
  readonly killed: boolean;
  readonly last_read_seq: number;
  readonly read_seq: Readonly<Record<string, number>>;
  readonly last_post_seq: number | null;
  readonly last_post_time: string | null;
  readonly channels: readonly string[];
  readonly concrete_name?: string;
  readonly added_by?: string;
  readonly agent_runtime?: string;
  readonly workspace?: string;
  readonly workspace_path?: string | null;
  readonly branch?: string | null;
}

export interface SwarmStatusSnapshot {
  readonly head: number;
  readonly members: readonly SwarmRosterMemberRow[];
  readonly payload: JsonRecord;
}

function maxReadSeq(record: Readonly<Record<string, number>>): number {
  let best = 0;
  for (const seq of Object.values(record)) {
    if (seq > best) best = seq;
  }
  return best;
}

/**
 * Pure read-only status projection joining persisted Swarm state, O(1) board
 * indexes, and live Core member status (`busy`, `status`, `runtimeStatus`).
 */
export async function getSwarmStatusSnapshot(
  deps: { readonly team: Team; readonly store: SwarmStore },
  caller: SwarmCaller,
): Promise<SwarmStatusSnapshot> {
  const coreMembers = await deps.team.members.list();
  const byConcrete = new Map(coreMembers.map((m) => [m.name, m]));
  const leaderBusy = deps.team.leaderBusy();

  return deps.store.withLock(async () => {
    const state = deps.store.currentState();
    assertActiveWorkerCaller(state, caller);
    const head = deps.store.latestSeq();
    const coordLastPost = deps.store.lastPostForAuthor(COORDINATOR_ALIAS);
    const coordinatorRow: SwarmRosterMemberRow = {
      name: COORDINATOR_ALIAS,
      role: 'coordinator',
      state: leaderBusy ? 'working' : 'waiting',
      killed: false,
      last_read_seq: maxReadSeq(state.coordinatorReadSeq),
      read_seq: { ...state.coordinatorReadSeq },
      last_post_seq: coordLastPost?.seq ?? null,
      last_post_time:
        coordLastPost !== null ? formatSwarmTime(coordLastPost.ts) : null,
      channels: Object.keys(state.channels),
    };
    const workerRows: SwarmRosterMemberRow[] = Object.values(state.members).map(
      (m) => {
        const core = byConcrete.get(m.concreteName);
        const isClosedOrMissing =
          m.killed || core === undefined || core.status === 'closed';
        const stateLabel: SwarmRosterMemberRow['state'] = isClosedOrMissing
          ? 'killed'
          : core.busy
            ? 'working'
            : core.status === 'stopped' || core.runtimeStatus === null
              ? 'stopped'
              : 'waiting';
        const lastPost = deps.store.lastPostForAuthor(m.alias);
        return {
          name: m.alias,
          role: 'worker',
          state: stateLabel,
          killed: isClosedOrMissing,
          last_read_seq: maxReadSeq(m.readSeq),
          read_seq: { ...m.readSeq },
          last_post_seq: lastPost?.seq ?? null,
          last_post_time:
            lastPost !== null ? formatSwarmTime(lastPost.ts) : null,
          concrete_name: m.concreteName,
          added_by: m.addedBy,
          agent_runtime: core?.agentRuntime ?? m.agentRuntime,
          workspace: m.workspace,
          workspace_path: core?.workspacePath ?? null,
          branch: core?.branch ?? null,
          channels: [...m.channels],
        };
      },
    );
    const members: SwarmRosterMemberRow[] = [coordinatorRow, ...workerRows];
    const channels = Object.values(state.channels).map((ch) => ({
      name: ch.name,
      description: ch.description,
      archived: ch.archived,
    }));
    const payload: JsonRecord = {
      head,
      title: state.title,
      active: state.active,
      members: members.map((row) => ({ ...row }) as unknown as JsonRecord),
      channels,
      plan: deps.store.currentPlan(),
    };
    return { head, members, payload };
  });
}

export async function readSwarmStatusTable(
  deps: { readonly team: Team; readonly store: SwarmStore },
  caller: SwarmCaller,
): Promise<{ readonly value: JsonRecord; readonly text: string }> {
  const snapshot = await getSwarmStatusSnapshot(deps, caller);
  return {
    value: {
      head: snapshot.head,
      members: snapshot.payload['members']!,
    },
    text: formatStatusTable(snapshot.head, snapshot.members),
  };
}

function formatStatusTable(
  head: number,
  members: readonly SwarmRosterMemberRow[],
): string {
  const lines = [
    `head: #${head}`,
    '| member | state | read | last post | channels |',
    '|---|---|---|---|---|',
  ];
  for (const m of members) {
    const readCol = `#${m.last_read_seq}`;
    const lastPostCol = m.last_post_seq !== null ? `#${m.last_post_seq}` : '-';
    const channelsCol =
      m.role === 'coordinator'
        ? '*'
        : m.channels.map((ch) => `#${ch}`).join(', ');
    lines.push(
      `| ${m.name} | ${m.state} | ${readCol} | ${lastPostCol} | ${channelsCol} |`,
    );
  }
  return lines.join('\n');
}
