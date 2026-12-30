import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  DreamuxLogger,
  Team,
  TeamPluginMembersPort,
  TeammateLaunchDraft,
} from '@excitedjs/dreamux-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TeamSwarm } from '../src/coordinator.js';
import createSwarmPlugin from '../src/index.js';
import { buildSwarmMcpServer } from '../src/mcp.js';
import {
  extractMentionTokens,
  resolveMentions,
  resolveTargetAliases,
  validateSwarmAlias,
} from '../src/mentions.js';
import { createInitialState, SwarmStore } from '../src/store.js';
import {
  DEFAULT_CHANNEL,
  DEFAULT_SWARM_CONFIG,
  type SwarmBoardEntry,
  type SwarmMemberRecord,
} from '../src/types.js';
import {
  StallWatchdog,
  type StallWatchdogAlert,
  type WatchdogCoreMember,
} from '../src/watchdog.js';

const silentLog = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
} as unknown as DreamuxLogger;

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-unit-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('SwarmStore', () => {
  it('repairs a truncated trailing line on reload so subsequent appends persist cleanly across fresh reloads', async () => {
    const store = new SwarmStore(dir);
    const e1 = await store.withLock(() =>
      store.appendBoard({
        from: 'coordinator',
        channel: DEFAULT_CHANNEL,
        text: 'hello @coder',
        mentions: ['coder'],
      }),
    );
    const e2 = await store.withLock(() =>
      store.appendBoard({
        from: 'coder',
        channel: DEFAULT_CHANNEL,
        text: 'working on it',
        mentions: [],
      }),
    );
    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);

    // Simulate a crash leaving a truncated JSON line at EOF.
    await appendFile(
      join(dir, 'board.jsonl'),
      '{"seq":3,"ts":123,"from":',
      'utf8',
    );

    const reloaded = new SwarmStore(dir);
    const e3 = await reloaded.withLock(() =>
      reloaded.appendBoard({
        from: 'coordinator',
        channel: DEFAULT_CHANNEL,
        text: 'recovered post 3',
        mentions: [],
      }),
    );
    const e4 = await reloaded.withLock(() =>
      reloaded.appendBoard({
        from: 'coordinator',
        channel: DEFAULT_CHANNEL,
        text: 'recovered post 4',
        mentions: [],
      }),
    );
    expect(e3.seq).toBe(3);
    expect(e4.seq).toBe(4);

    // Re-open from disk with a brand-new SwarmStore to prove B1 repair persisted cleanly.
    const verified = new SwarmStore(dir);
    const entries = await verified.withLock(async () => [
      ...verified.currentBoard(),
    ]);
    expect(entries.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(entries[2]!.text).toBe('recovered post 3');
    expect(entries[3]!.text).toBe('recovered post 4');
  });

  it('persists swarm.json and plan.json atomically across reloads', async () => {
    const store = new SwarmStore(dir);
    await store.withLock(async () => {
      store.currentState().active = true;
      store.currentState().title = 'Refactor auth';
      await store.saveState();
      store.currentPlan().goal = 'Ship clean auth';
      store.currentPlan().tasks.push({
        id: 't1',
        title: 'Write tests',
        owner: 'tester',
        status: 'in_progress',
      });
      await store.savePlan();
    });

    const reloaded = new SwarmStore(dir);
    const snapshot = await reloaded.withLock(async () => ({
      state: reloaded.currentState(),
      plan: reloaded.currentPlan(),
    }));
    expect(snapshot.state.active).toBe(true);
    expect(snapshot.state.title).toBe('Refactor auth');
    expect(snapshot.plan.goal).toBe('Ship clean auth');
    expect(snapshot.plan.tasks).toHaveLength(1);
    expect(snapshot.plan.tasks[0]!.id).toBe('t1');
  });

  it('rejects a complete newline-terminated corrupted board.jsonl line instead of dropping history', async () => {
    const store = new SwarmStore(dir);
    await store.withLock(() =>
      store.appendBoard({
        from: 'coordinator',
        channel: DEFAULT_CHANNEL,
        text: 'valid line 1',
        mentions: [],
      }),
    );
    await appendFile(
      join(dir, 'board.jsonl'),
      '{corrupt-committed-line\n',
      'utf8',
    );

    const reloaded = new SwarmStore(dir);
    await expect(
      reloaded.withLock(async () => reloaded.currentBoard()),
    ).rejects.toThrow(/corrupted board\.jsonl line 2/);
  });
});

describe('mention parser and resolver', () => {
  it('enforces channel visibility on @alias/@group/@#channel mentions, deduplicates, excludes self, and reserves watchdog', () => {
    expect(() => validateSwarmAlias('watchdog')).toThrow(/reserved/);

    const state = createInitialState();
    state.channels['backend'] = {
      name: 'backend',
      description: 'Backend track',
      archived: false,
      createdAt: 1,
    };
    state.channels['old'] = {
      name: 'old',
      description: 'Archived track',
      archived: true,
      createdAt: 1,
    };
    state.members['coder-1'] = {
      alias: 'coder-1',
      concreteName: 'swarm-coder-1-aaa',
      addedBy: 'coordinator',
      group: 'coder',
      workspace: 'inherit',
      agentRuntime: 'm1',
      channels: ['main', 'backend'],
      killed: false,
      readSeq: {},
    };
    state.members['coder-2'] = {
      alias: 'coder-2',
      concreteName: 'swarm-coder-2-bbb',
      addedBy: 'coordinator',
      group: 'coder',
      workspace: 'inherit',
      agentRuntime: 'm1',
      channels: ['main'],
      killed: false,
      readSeq: {},
    };
    state.members['dead'] = {
      alias: 'dead',
      concreteName: 'swarm-dead-ccc',
      addedBy: 'coordinator',
      group: null,
      workspace: 'inherit',
      agentRuntime: 'm1',
      channels: ['main'],
      killed: true,
      readSeq: {},
    };
    state.members['deadgrp-1'] = {
      alias: 'deadgrp-1',
      concreteName: 'swarm-deadgrp-1-ddd',
      addedBy: 'coordinator',
      group: 'deadgrp',
      workspace: 'inherit',
      agentRuntime: 'm1',
      channels: ['main'],
      killed: true,
      readSeq: {},
    };

    // Groups are derived dynamically from state.members (no duplicated state.groups).
    expect('groups' in state).toBe(false);
    expect(resolveTargetAliases(state, 'coder')).toEqual([
      'coder-1',
      'coder-2',
    ]);

    expect(extractMentionTokens('email dev@example.com and @coder-1')).toEqual([
      'coder-1',
    ]);

    // In #main (public), coder-2 is subscribed so @coder wakes coder-2.
    // @#main is refused verbatim, and killed groups warn explicitly.
    const mainRes = resolveMentions(
      state,
      'coder-1',
      'main',
      'Hey @coder @coder-2 @#backend @#main @deadgrp @coordinator @dead @#old @ghost @worker',
    );
    expect(mainRes.recipients).toEqual(['coder-2', 'coordinator']);
    expect(mainRes.warnings).toEqual(
      expect.arrayContaining([
        "'@#main' is not supported; use '@all' to address everyone",
        "mentioned group '@deadgrp' has no live members",
        expect.stringContaining('@dead'),
        expect.stringContaining('@#old'),
        expect.stringContaining('@ghost'),
        expect.stringContaining('@worker'),
      ]),
    );

    // Mentions cross channels: in #backend, @coder-2 reaches coder-2 even though
    // coder-2 is not subscribed to #backend, and @#backend wakes subscribed members
    // plus @coordinator!
    const backendRes = resolveMentions(
      state,
      'coder-1',
      'backend',
      'Cross-channel ask for @coder-2 and @#backend',
    );
    expect(backendRes.recipients).toEqual(['coder-2', 'coordinator']);
    expect(backendRes.warnings).toEqual([]);
  });
});

describe('StallWatchdog', () => {
  it('detects unread mentions, read-but-unanswered mentions, and unread plain posts, deduplicates across rebuilds via persisted [stall] entries, and goes dormant on [done]', async () => {
    const state = createInitialState();
    state.active = true;
    state.coordinatorReadSeq['main'] = 1;
    state.members['w1'] = {
      alias: 'w1',
      concreteName: 'swarm-w1',
      addedBy: 'coordinator',
      group: null,
      workspace: 'inherit',
      agentRuntime: 'm1',
      channels: ['main'],
      killed: false,
      readSeq: { main: 0 },
    };
    state.members['w2'] = {
      alias: 'w2',
      concreteName: 'swarm-w2',
      addedBy: 'coordinator',
      group: null,
      workspace: 'inherit',
      agentRuntime: 'm1',
      channels: ['main'],
      killed: false,
      readSeq: { main: 0 },
    };
    const board: SwarmBoardEntry[] = [
      {
        seq: 1,
        ts: 1_000,
        from: 'coordinator',
        channel: 'main',
        text: '@w1 @w2 please implement feature',
        mentions: ['w1', 'w2'],
      },
    ];
    let leaderBusy = false;
    const busyMembers = new Set<string>();
    const alerts: StallWatchdogAlert[] = [];
    let nextAlertTs = 15_000;

    const makeWatchdog = () =>
      new StallWatchdog(
        {
          stallCheckIntervalMs: 1_000,
          stallIdleThresholdMs: 10_000,
          stallCooldownMs: 20_000,
        },
        {
          readSnapshot: async () => ({
            state: structuredClone(state),
            board: [...board],
          }),
          isLeaderBusy: () => leaderBusy,
          listCoreMembers: async (): Promise<WatchdogCoreMember[]> =>
            ['swarm-w1', 'swarm-w2'].map((name) => ({
              name,
              busy: busyMembers.has(name),
              status: 'running',
            })),
          commitStallAlert: async (evaluate) => {
            const alert = evaluate(state, board);
            if (alert === null) return false;
            alerts.push(alert);
            board.push({
              seq: board.length + 1,
              ts: nextAlertTs,
              from: 'watchdog',
              channel: alert.channel,
              text: alert.text,
              mentions: [alert.targetAlias],
              kind: 'stall',
            });
            return true;
          },
        },
        silentLog,
      );

    const watchdog = makeWatchdog();

    // Busy leader suppresses stall alert.
    leaderBusy = true;
    expect(await watchdog.tick(20_000)).toBe(false);
    leaderBusy = false;

    // Busy worker suppresses stall alert.
    busyMembers.add('swarm-w1');
    expect(await watchdog.tick(20_000)).toBe(false);
    busyMembers.clear();

    // Before threshold suppresses stall alert.
    expect(await watchdog.tick(5_000)).toBe(false);

    // All idle past threshold picks ONE single earliest unread target (`w1`) naming #1.
    expect(await watchdog.tick(15_000)).toBe(true);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.targetAlias).toBe('w1');
    expect(alerts[0]!.seq).toBe(1);
    expect(alerts[0]!.text).toContain('[stall]');
    expect(alerts[0]!.text).toContain('@w1');
    expect(alerts[0]!.text).toContain('#1');

    // Same stagnant board seq does NOT re-fire — even on a freshly rebuilt StallWatchdog (I6).
    const rebuiltWatchdog = makeWatchdog();
    expect(await rebuiltWatchdog.tick(60_000)).toBe(false);
    expect(alerts).toHaveLength(1);

    // Read-but-unanswered mention: w1 replies to #1 (clearing w1), w2 reads #1
    // without posting any reply -> watchdog alerts w2 for unanswered mention #1.
    board.push({
      seq: 3,
      ts: 70_000,
      from: 'w1',
      channel: 'main',
      text: 'w1 done with my part',
      mentions: [],
    });
    state.coordinatorReadSeq['main'] = 3;
    state.members['w1']!.readSeq['main'] = 3;
    state.members['w2']!.readSeq['main'] = 3;
    nextAlertTs = 90_000;
    expect(await rebuiltWatchdog.tick(90_000)).toBe(true);
    expect(alerts).toHaveLength(2);
    expect(alerts[1]!.targetAlias).toBe('w2');
    expect(alerts[1]!.text).toContain('unanswered mention');

    // Unread plain post (no @mentions): w2 answers #1, clearing mentions,
    // while coordinator has NOT read seq 5 -> watchdog alerts coordinator!
    board.push({
      seq: 5,
      ts: 120_000,
      from: 'w2',
      channel: 'main',
      text: 'w2 also finished',
      mentions: [],
    });
    state.members['w1']!.readSeq['main'] = 5;
    state.members['w2']!.readSeq['main'] = 5;
    nextAlertTs = 140_000;
    expect(await rebuiltWatchdog.tick(140_000)).toBe(true);
    expect(alerts).toHaveLength(3);
    expect(alerts[2]!.targetAlias).toBe('coordinator');
    expect(alerts[2]!.text).toContain('unread board post');

    // Once everyone reads seq 5 and all mentions are answered -> completely silent.
    state.coordinatorReadSeq['main'] = 5;
    board.push({
      seq: 7,
      ts: 170_000,
      from: 'coordinator',
      channel: 'main',
      text: 'All caught up',
      mentions: [],
    });
    state.coordinatorReadSeq['main'] = 7;
    state.members['w1']!.readSeq['main'] = 7;
    state.members['w2']!.readSeq['main'] = 7;
    expect(await rebuiltWatchdog.tick(200_000)).toBe(false);
    expect(alerts).toHaveLength(3);

    // [done] keeps watchdog dormant permanently even if unread.
    board.push({
      seq: 8,
      ts: 210_000,
      from: 'coordinator',
      channel: 'main',
      text: 'All finished [done]',
      mentions: [],
    });
    expect(await rebuiltWatchdog.tick(400_000)).toBe(false);
    expect(alerts).toHaveLength(3);
    watchdog.stop();
    rebuiltWatchdog.stop();
  });

  it('skips archived channels and retired non-killed members in mentions and watchdog (Round 3 I2 & I3)', async () => {
    const state = createInitialState();
    state.active = true;
    state.channels['old'] = {
      name: 'old',
      description: 'Archived channel',
      archived: true,
      createdAt: 1,
    };
    state.members['retired'] = {
      alias: 'retired',
      concreteName: 'swarm-retired-1',
      addedBy: 'coordinator',
      group: null,
      workspace: 'inherit',
      agentRuntime: 'm1',
      channels: ['main', 'old'],
      killed: false,
      readSeq: { main: 0, old: 0 },
    };
    state.retiredConcreteNames.push('swarm-retired-1');
    state.members['active'] = {
      alias: 'active',
      concreteName: 'swarm-active-1',
      addedBy: 'coordinator',
      group: null,
      workspace: 'inherit',
      agentRuntime: 'm1',
      channels: ['main', 'old'],
      killed: false,
      readSeq: { main: 0, old: 0 },
    };

    const mentionRes = resolveMentions(
      state,
      'coordinator',
      'main',
      'Check @retired and @active',
    );
    expect(mentionRes.recipients).toEqual(['active']);
    expect(mentionRes.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('@retired')]),
    );

    const board: SwarmBoardEntry[] = [
      {
        seq: 1,
        ts: 1_000,
        from: 'coordinator',
        channel: 'old',
        text: '@active task in archived channel',
        mentions: ['active'],
      },
      {
        seq: 2,
        ts: 2_000,
        from: 'coordinator',
        channel: 'main',
        text: '@retired task for retired member',
        mentions: ['retired'],
      },
      {
        seq: 3,
        ts: 3_000,
        from: 'coordinator',
        channel: 'main',
        text: '@active real task in main',
        mentions: ['active'],
      },
    ];
    const alerts: StallWatchdogAlert[] = [];
    const watchdog = new StallWatchdog(
      {
        stallCheckIntervalMs: 1_000,
        stallIdleThresholdMs: 5_000,
        stallCooldownMs: 10_000,
      },
      {
        readSnapshot: async () => ({
          state: structuredClone(state),
          board: [...board],
        }),
        isLeaderBusy: () => false,
        listCoreMembers: async () => [
          { name: 'swarm-retired-1', busy: false, status: 'running' },
          { name: 'swarm-active-1', busy: false, status: 'running' },
        ],
        commitStallAlert: async (evaluate) => {
          const alert = evaluate(state, board);
          if (alert === null) return false;
          alerts.push(alert);
          return true;
        },
      },
      silentLog,
    );

    expect(await watchdog.tick(20_000)).toBe(true);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.channel).toBe('main');
    expect(alerts[0]!.targetAlias).toBe('active');
    expect(alerts[0]!.seq).toBe(3);
    watchdog.stop();
  });

  it.each([
    { from: 'coordinator', to: 'engineer', ask: 'topic', reply: 'main' },
    { from: 'engineer', to: 'coordinator', ask: 'main', reply: 'topic' },
  ])(
    'recognizes replies by $to in #$reply to mentions in #$ask',
    async ({ from, to, ask, reply }) => {
      const state = createInitialState();
      state.active = true;
      state.channels['topic'] = {
        name: 'topic',
        description: 'Work area',
        archived: false,
        createdAt: 0,
      };
      state.coordinatorReadSeq = {
        [ask]: to === 'coordinator' ? 0 : 1,
        [reply]: 2,
      };
      state.members['engineer'] = {
        alias: 'engineer',
        concreteName: 'swarm-engineer-1',
        addedBy: 'coordinator',
        group: null,
        workspace: 'inherit',
        agentRuntime: 'm1',
        channels: ['main', 'topic'],
        killed: false,
        readSeq: { [ask]: to === 'engineer' ? 0 : 1, [reply]: 2 },
      };
      const board = [
        {
          seq: 1,
          ts: 1_000,
          from,
          channel: ask,
          text: `@${to} any news?`,
          mentions: [to],
        },
        {
          seq: 2,
          ts: 2_000,
          from: to,
          channel: reply,
          text: 'Yes, fixed.',
          mentions: [],
        },
      ];
      const commitStallAlert = vi.fn(async () => true);
      const watchdog = new StallWatchdog(
        { ...DEFAULT_SWARM_CONFIG, stallIdleThresholdMs: 5_000 },
        {
          readSnapshot: async () => ({ state, board }),
          isLeaderBusy: () => false,
          listCoreMembers: async () => [
            { name: 'swarm-engineer-1', busy: false, status: 'running' },
          ],
          commitStallAlert,
        },
        silentLog,
      );
      expect(await watchdog.tick(20_000)).toBe(false);
      expect(commitStallAlert).not.toHaveBeenCalled();
    },
  );

  it('skips absent and Core-closed members and resets evaluation epoch strictly after coordinator [done] posts', async () => {
    const state = createInitialState();
    state.active = true;
    state.coordinatorReadSeq['main'] = 1;
    state.members['closed-worker'] = {
      alias: 'closed-worker',
      concreteName: 'swarm-closed-1',
      addedBy: 'coordinator',
      group: null,
      workspace: 'inherit',
      agentRuntime: 'm1',
      channels: ['main'],
      killed: false,
      readSeq: { main: 0 },
    };
    state.members['missing-worker'] = {
      ...state.members['closed-worker']!,
      alias: 'missing-worker',
      concreteName: 'swarm-missing-1',
    };
    state.members['live-worker'] = {
      alias: 'live-worker',
      concreteName: 'swarm-live-1',
      addedBy: 'coordinator',
      group: null,
      workspace: 'inherit',
      agentRuntime: 'm1',
      channels: ['main'],
      killed: false,
      readSeq: { main: 0 },
    };

    const board: SwarmBoardEntry[] = [
      {
        seq: 1,
        ts: 1_000,
        from: 'coordinator',
        channel: 'main',
        text: '@missing-worker @closed-worker @live-worker round 1 task',
        mentions: ['missing-worker', 'closed-worker', 'live-worker'],
      },
    ];
    let coreMembers: WatchdogCoreMember[] = [
      { name: 'swarm-closed-1', busy: false, status: 'closed' },
      { name: 'swarm-live-1', busy: false, status: 'running' },
    ];
    const alerts: StallWatchdogAlert[] = [];
    let nextTs = 20_000;

    const watchdog = new StallWatchdog(
      {
        stallCheckIntervalMs: 1_000,
        stallIdleThresholdMs: 5_000,
        stallCooldownMs: 10_000,
      },
      {
        readSnapshot: async () => ({
          state: structuredClone(state),
          board: [...board],
        }),
        isLeaderBusy: () => false,
        listCoreMembers: async () => coreMembers,
        commitStallAlert: async (evaluate) => {
          const alert = evaluate(state, board);
          if (alert === null) return false;
          alerts.push(alert);
          board.push({
            seq: board.length + 1,
            ts: nextTs,
            from: 'watchdog',
            channel: alert.channel,
            text: alert.text,
            mentions: [alert.targetAlias],
            kind: 'stall',
          });
          return true;
        },
      },
      silentLog,
    );

    // Core-closed worker is skipped so live-worker receives the single [stall] alert.
    expect(await watchdog.tick(20_000)).toBe(true);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.targetAlias).toBe('live-worker');
    expect(alerts[0]!.seq).toBe(1);

    // Worker posting `@coordinator [done]` is NOT a Swarm-done epoch boundary:
    // if coordinator stalls without responding, watchdog still alerts @coordinator.
    board.push({
      seq: 3,
      ts: 40_000,
      from: 'live-worker',
      channel: 'main',
      text: '@coordinator [done] finished round 1 slice',
      mentions: ['coordinator'],
    });
    state.members['live-worker']!.readSeq['main'] = 3;
    nextTs = 60_000;
    expect(await watchdog.tick(60_000)).toBe(true);
    expect(alerts).toHaveLength(2);
    expect(alerts[1]!.targetAlias).toBe('coordinator');
    expect(alerts[1]!.seq).toBe(3);

    // Coordinator posts `[done]` (no @) -> watchdog goes dormant even though
    // round 1 posts remain unread by closed-worker / live-worker.
    board.push({
      seq: 5,
      ts: 80_000,
      from: 'coordinator',
      channel: 'main',
      text: '[done] Round 1 complete',
      mentions: [],
    });
    state.coordinatorReadSeq['main'] = 5;
    expect(await watchdog.tick(100_000)).toBe(false);
    expect(alerts).toHaveLength(2);

    // New Swarm round in the same Team AFTER `[done]`:
    // live-worker reads seq 6 and replies at seq 7; coordinator reads seq 7.
    // Watchdog MUST NOT alert on stale Round 1 posts (#1 or #3)!
    board.push({
      seq: 6,
      ts: 120_000,
      from: 'coordinator',
      channel: 'main',
      text: '@live-worker round 2 task',
      mentions: ['live-worker'],
    });
    board.push({
      seq: 7,
      ts: 121_000,
      from: 'live-worker',
      channel: 'main',
      text: 'round 2 acknowledged and done',
      mentions: [],
    });
    state.coordinatorReadSeq['main'] = 7;
    state.members['live-worker']!.readSeq['main'] = 7;
    expect(await watchdog.tick(150_000)).toBe(false);
    expect(alerts).toHaveLength(2);

    // If ALL workers are Core-closed, watchdog stays silent even on unread posts.
    board.push({
      seq: 8,
      ts: 160_000,
      from: 'coordinator',
      channel: 'main',
      text: '@live-worker round 2 follow-up',
      mentions: ['live-worker'],
    });
    coreMembers = [
      { name: 'swarm-closed-1', busy: false, status: 'closed' },
      { name: 'swarm-live-1', busy: false, status: 'closed' },
    ];
    expect(await watchdog.tick(200_000)).toBe(false);
    expect(alerts).toHaveLength(2);

    watchdog.stop();
  });
});

const coordinator = { role: 'coordinator', alias: 'coordinator' } as const;

async function createActiveSwarm(
  onStart?: (swarm: TeamSwarm, member: SwarmMemberRecord) => Promise<void>,
) {
  const send = vi.fn<TeamPluginMembersPort['send']>(async () => ({
    status: 'submitted',
  }));
  const spawn = vi.fn<TeamPluginMembersPort['spawn']>(async (input) => {
    const concreteName = `${input.namePrefix}-concrete`;
    await input.onCreated?.(concreteName);
    const draft: TeammateLaunchDraft = {
      instructions: [],
      skillSources: [],
      mcpServers: [],
      suppressDefaultMemberChannel: false,
    };
    await swarm.handleTeammateTools(draft, concreteName);
    draft.onAccepted?.();
    await onStart?.(
      swarm,
      swarm.store.currentState().members[
        input.namePrefix.slice('swarm-'.length)
      ]!,
    );
    return {
      status: 'submitted',
      member: {
        name: concreteName,
        status: 'running',
        runtimeStatus: null,
        busy: false,
        agentRuntime: input.agentRuntime ?? 'm1',
        intent: input.intent,
        workspacePath: '/repo',
        branch: null,
      },
    };
  });

  const swarm = new TeamSwarm({
    dispatcherId: 'd1',
    team: {
      id: 'team-test',
      name: 'team-test',
      workspace: '/repo',
      closed: new Promise(() => {}),
      leaderBusy: () => false,
      submitLeader: async () => ({ status: 'submitted' }),
      hooks: {} as Team['hooks'],
      members: {
        list: async () => [],
        runtimes: async () => [{ id: 'm1' }],
        spawn,
        send,
        close: async () => ({
          worktree: {
            path: '/repo',
            branch: null,
            cleanupState: 'not-managed',
          },
        }),
      },
    },
    stateDir: dir,
    skillsDir: dir,
    config: DEFAULT_SWARM_CONFIG,
    logger: silentLog,
    emit: vi.fn(),
  });
  await swarm.handleLeaderInput({
    source: 'channel',
    text: 'swarm it',
    appendInstructions: [],
    refreshLaunch: false,
  });
  return { swarm, spawn, send };
}

describe('Swarm coordinator', () => {
  it('publishes the sharded assignment before replies and retains successful shards after a spawn fails', async () => {
    const { swarm, spawn, send } = await createActiveSwarm(
      async (instance, member) => {
        if (member.alias === 'parser-1') {
          await instance.postMessage(
            {
              role: 'worker',
              alias: member.alias,
              concreteName: member.concreteName,
            },
            { text: 'First slice ready' },
          );
        }
      },
    );
    const launch = spawn.getMockImplementation()!;
    spawn.mockImplementation(async (input) => {
      if (input.namePrefix === 'swarm-parser-2')
        throw new Error('worktree setup failed');
      return launch(input);
    });
    await swarm.manageChannel(coordinator, { op: 'create', channel: 'lexer' });
    const { tools } = buildSwarmMcpServer(swarm, coordinator);
    const tool = tools.find(
      (candidate) => candidate.descriptor.name === 'swarm',
    )!;
    const readTool = tools.find(
      (candidate) => candidate.descriptor.name === 'read_board',
    )!;
    expect(tool.descriptor.annotations?.destructiveHint).toBe(true);
    expect(readTool.descriptor.annotations?.readOnlyHint).toBeUndefined();
    const result = await tool.execute({
      action: 'add',
      name: 'parser',
      brief: 'Implement the parser',
      channels: ['lexer'],
      tasks: ['Tokens', 'Expressions', 'Diagnostics'],
    });
    expect(result).toMatchObject({
      ok: true,
      structured: {
        added: [{ alias: 'parser-1' }, { alias: 'parser-3' }],
        failed: [{ alias: 'parser-2', error: 'worktree setup failed' }],
        board_seq: 1,
      },
    });
    expect(swarm.store.currentBoard()).toMatchObject([
      {
        seq: 1,
        from: 'coordinator',
        channel: 'lexer',
        text: '@parser-1 @parser-2 @parser-3 Implement the parser\n\n- @parser-1: Tokens\n- @parser-2: Expressions\n- @parser-3: Diagnostics',
        mentions: ['parser-1', 'parser-2', 'parser-3'],
      },
      { seq: 2, from: 'parser-1', text: 'First slice ready' },
    ]);
    const state = swarm.store.currentState();
    expect(Object.keys(state.members)).toEqual(['parser-1', 'parser-3']);
    expect(state.members['parser-1']?.readSeq).toEqual({ main: 1, lexer: 2 });
    expect(state.members['parser-3']?.readSeq).toEqual({ main: 1, lexer: 1 });
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects an unknown requested runtime before publishing or starting any worker', async () => {
    const { swarm, spawn } = await createActiveSwarm();
    await expect(
      swarm.addWorkers(coordinator, {
        name: 'parser',
        brief: 'Implement the parser',
        n: 2,
        workspace: 'share',
        agentRuntime: 'misspelled',
      }),
    ).rejects.toThrow(
      "unknown agent_runtime 'misspelled'. Available agent_runtimes: m1",
    );
    expect(spawn).not.toHaveBeenCalled();
    expect(swarm.store.currentBoard()).toEqual([]);
    expect(swarm.store.currentState().members).toEqual({});
  });

  it('resets the cursor to the current head on subscribe and resubscribe', async () => {
    const { swarm } = await createActiveSwarm();
    await swarm.manageChannel(coordinator, { op: 'create', channel: 'topic' });
    await swarm.addWorkers(coordinator, {
      name: 'reviewer',
      brief: 'Review later',
    });
    const first = await swarm.postMessage(coordinator, {
      channel: 'topic',
      text: 'Earlier work',
    });
    await swarm.manageChannel(coordinator, {
      op: 'subscribe',
      member: 'reviewer',
      channel: 'topic',
    });
    const member = swarm.store.currentState().members['reviewer']!;
    expect(member.readSeq['topic']).toBe(first['seq']);
    await swarm.manageChannel(coordinator, {
      op: 'unsubscribe',
      member: 'reviewer',
      channel: 'topic',
    });
    const second = await swarm.postMessage(coordinator, {
      channel: 'topic',
      text: 'Since leaving',
    });
    await swarm.manageChannel(coordinator, {
      op: 'subscribe',
      member: 'reviewer',
      channel: 'topic',
    });
    expect(member.readSeq['topic']).toBe(second['seq']);
    expect(member.readSeq['main']).toBe(1);
  });

  it('skips archived default topics when posting, inheriting helper channels, and rebuilding worker tools', async () => {
    const { swarm } = await createActiveSwarm();
    for (const channel of ['earlier', 'current']) {
      await swarm.manageChannel(coordinator, { op: 'create', channel });
    }
    await swarm.addWorkers(coordinator, {
      name: 'parser',
      brief: 'Implement the parser',
      channels: ['earlier', 'current'],
    });
    const worker = {
      role: 'worker',
      alias: 'parser',
      concreteName: swarm.store.currentState().members['parser']!.concreteName,
    } as const;
    await swarm.manageChannel(coordinator, {
      op: 'archive',
      channel: 'earlier',
    });
    const draft: TeammateLaunchDraft = {
      instructions: [],
      skillSources: [],
      mcpServers: [],
      suppressDefaultMemberChannel: false,
    };
    await swarm.handleTeammateTools(draft, worker.concreteName);
    expect(draft.instructions[0]).toContain('default post channel: #current');
    draft.onAccepted?.();
    await expect(
      swarm.postMessage(worker, { text: 'Working here now' }),
    ).resolves.toMatchObject({ channel: 'current' });
    await expect(
      swarm.addWorkers(worker, { name: 'reviewer', brief: 'Review it' }),
    ).resolves.toMatchObject({
      added: [{ alias: 'reviewer', channels: ['main', 'current'] }],
    });
    expect(
      (await swarm.readBoard(worker, { channel: 'earlier' })).structured,
    ).toMatchObject({
      messages: [{ text: '@parser Implement the parser', channel: 'earlier' }],
    });
  });
});

describe('plugin config validation', () => {
  it('accepts default or valid numeric config and rejects invalid keys or values', () => {
    const plugin = createSwarmPlugin();
    expect(plugin.name).toBe('swarm');
    expect(plugin.config?.read(undefined)).toEqual(DEFAULT_SWARM_CONFIG);
    expect(plugin.config?.read({ stallIdleThresholdMs: 5_000 })).toEqual({
      ...DEFAULT_SWARM_CONFIG,
      stallIdleThresholdMs: 5_000,
    });
    expect(() => plugin.config?.read({ unknownKey: 1 })).toThrow(/unknown/);
    expect(() => plugin.config?.read({ stallCooldownMs: 0 })).toThrow(
      /positive/,
    );
    const unsub = (
      plugin.api as { subscribe: (fn: () => void) => { unsubscribe(): void } }
    ).subscribe(vi.fn());
    unsub.unsubscribe();
  });

  it('delivers full wakeup body up to 4000 chars advancing readSeq, falls back to read_board(seqs=[seq]) when truncated, keeps handleLeaderInput pure, and enforces derived group collisions', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-align-'));
    try {
      const leaderDelivered: string[] = [];
      const workerDelivered: string[] = [];
      let seq = 0;

      const fakeTeam = {
        id: 'team-align',
        name: 'team-align',
        workspace: '/repo/root',
        closed: new Promise<void>(() => undefined),
        leaderBusy: () => false,
        submitLeader: async (input: { text: string }) => {
          leaderDelivered.push(input.text);
          return { status: 'submitted' as const };
        },
        hooks: {} as never,
        members: {
          list: async () => [],
          runtimes: async () => [{ id: 'm1' }],
          spawn: async (input: {
            onCreated?: (name: string) => void | Promise<void>;
          }) => {
            const concrete = `real-${seq++}`;
            await input.onCreated?.(concrete);
            const draft = {
              instructions: [] as string[],
              skillSources: [],
              mcpServers: [],
              suppressDefaultMemberChannel: false,
            };
            await swarm.handleTeammateIsolation(draft, concrete);
            await swarm.handleTeammateTools(draft, concrete);
            (draft as { onAccepted?: () => void }).onAccepted?.();
            return {
              status: 'submitted' as const,
              member: {
                name: concrete,
                status: 'running' as const,
                runtimeStatus: null,
                busy: false,
                agentRuntime: 'm1',
                intent: null,
                workspacePath: '/repo/root',
                branch: null,
              },
            };
          },
          send: async (_name: string, input: { text: string }) => {
            workerDelivered.push(input.text);
            return { status: 'submitted' as const };
          },
          close: async () => ({
            worktree: {
              path: '/repo/root',
              branch: null,
              cleanupState: 'not-managed' as const,
            },
          }),
        },
      };

      const swarm = new TeamSwarm({
        dispatcherId: 'd1',
        team: fakeTeam as never,
        stateDir,
        skillsDir: stateDir,
        config: DEFAULT_SWARM_CONFIG,
        logger: silentLog,
        emit: () => {},
      });

      // handleLeaderInput ONLY persists active=true & sets refreshLaunch=true:
      // never pushes appendInstructions and never starts watchdog prematurely.
      const inputCtx = {
        source: 'channel',
        text: 'please swarm it',
        appendInstructions: [] as string[],
        refreshLaunch: false,
      };
      const startSpy = vi.spyOn(swarm.watchdog, 'start');
      await swarm.handleLeaderInput(inputCtx);
      expect(inputCtx.refreshLaunch).toBe(true);
      expect(inputCtx.appendInstructions).toEqual([]);
      expect(startSpy).not.toHaveBeenCalled();

      // Only handleLeaderLaunch + draft.onAccepted injects instructions & starts watchdog.
      const leaderDraft = {
        leaderName: 'lead',
        instructions: [] as string[],
        skillSources: [] as Array<{
          name: string;
          path: string;
          source: string;
        }>,
        mcpServers: [] as unknown[],
        onAccepted: undefined as (() => void) | undefined,
      };
      await swarm.handleLeaderLaunch(leaderDraft as never);
      expect(leaderDraft.instructions).toHaveLength(1);
      expect(startSpy).not.toHaveBeenCalled();
      leaderDraft.onAccepted?.();
      expect(startSpy).toHaveBeenCalledTimes(1);

      // Subsequent "swarm it" after acceptance does not request another refresh.
      const secondInput = {
        source: 'channel',
        text: 'swarm it again',
        appendInstructions: [] as string[],
        refreshLaunch: false,
      };
      await swarm.handleLeaderInput(secondInput);
      expect(secondInput.refreshLaunch).toBe(false);
      expect(secondInput.appendInstructions).toEqual([]);

      // Add a 2-worker group `coder` -> startup announcement cursor advances past brief.
      const added = await swarm.addWorkers(
        { role: 'coordinator', alias: 'coordinator' },
        { name: 'coder', brief: 'Work on slices', n: 2 },
      );
      const announceSeq = added['board_seq'] as number;
      expect(
        swarm.store.currentState().members['coder-1']!.readSeq['main'],
      ).toBe(announceSeq);
      expect(
        swarm.store.currentState().members['coder-2']!.readSeq['main'],
      ).toBe(announceSeq);

      // Derived group collision check works even without persisted `state.groups`,
      // including after all group members are killed.
      await expect(
        swarm.addWorkers(
          { role: 'coordinator', alias: 'coordinator' },
          { name: 'coder', brief: 'Collide with existing group' },
        ),
      ).rejects.toThrow(/already exists/);

      // Full-body delivery (<= 4000 chars): clean AGY format, NO read_board hint, advances readSeq!
      const mediumText = `@coder-1 ${'a'.repeat(500)}`;
      const fullPost = await swarm.postMessage(
        { role: 'coordinator', alias: 'coordinator' },
        { text: mediumText },
      );
      const fullSeq = fullPost['seq'] as number;
      expect(workerDelivered.at(-1)).toMatch(
        new RegExp(
          `^\\[swarm\\] #${fullSeq} \\(#main\\) @coordinator \\(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}\\)\\n`,
        ),
      );
      expect(workerDelivered.at(-1)).toContain(mediumText);
      expect(workerDelivered.at(-1)).not.toContain('read_board');
      expect(
        swarm.store.currentState().members['coder-1']!.readSeq['main'],
      ).toBe(fullSeq);

      // Truncated delivery (> 4000 chars): appends read_board(seqs=[seq]) hint,
      // does NOT advance recipient's readSeq!
      const longText = `@coder-1 ${'b'.repeat(4_100)}`;
      const longPost = await swarm.postMessage(
        { role: 'coordinator', alias: 'coordinator' },
        { text: longText },
      );
      const longSeq = longPost['seq'] as number;
      expect(workerDelivered.at(-1)).toMatch(
        new RegExp(
          `^\\[swarm\\] #${longSeq} \\(#main\\) @coordinator \\(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}\\)\\n`,
        ),
      );
      expect(workerDelivered.at(-1)).toContain(
        `Call read_board(seqs=[${longSeq}]) for full text.`,
      );
      expect(
        swarm.store.currentState().members['coder-1']!.readSeq['main'],
      ).toBe(fullSeq);

      // Full-body delivery to @coordinator also advances coordinatorReadSeq.
      const coder1Concrete =
        swarm.store.currentState().members['coder-1']!.concreteName;
      const toCoord = await swarm.postMessage(
        { role: 'worker', alias: 'coder-1', concreteName: coder1Concrete },
        { text: '@coordinator [done] ready for review' },
      );
      const coordSeq = toCoord['seq'] as number;
      expect(leaderDelivered.at(-1)).toMatch(
        new RegExp(
          `^\\[swarm\\] #${coordSeq} \\(#main\\) @coder-1 \\(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}\\)\\n@coordinator \\[done\\] ready for review$`,
        ),
      );
      expect(swarm.store.currentState().coordinatorReadSeq['main']).toBe(
        coordSeq,
      );

      // Worker default post channel = first non-main subscribed channel, and
      // read_board returns AGY { messages, head } and status Markdown table.
      await swarm.manageChannel(
        { role: 'coordinator', alias: 'coordinator' },
        { op: 'create', channel: 'backend', description: 'Backend area' },
      );
      await swarm.manageChannel(
        { role: 'coordinator', alias: 'coordinator' },
        { op: 'subscribe', channel: 'backend', member: 'coder-1' },
      );
      const defaultChannelPost = await swarm.postMessage(
        { role: 'worker', alias: 'coder-1', concreteName: coder1Concrete },
        { text: 'backend area update' },
      );
      expect(defaultChannelPost['channel']).toBe('backend');
      const backendSeq = defaultChannelPost['seq'] as number;

      // Default view for coder-2 (main only) excludes #backend; channel='*' includes it.
      const coder2Concrete =
        swarm.store.currentState().members['coder-2']!.concreteName;
      const coder2DefaultView = await swarm.readBoard(
        { role: 'worker', alias: 'coder-2', concreteName: coder2Concrete },
        {},
      );
      expect(coder2DefaultView.structured['head']).toBe(backendSeq);
      const defaultMsgs = coder2DefaultView.structured['messages'] as Array<{
        seq: number;
        agent: string;
        channel: string;
        time: string;
      }>;
      expect(defaultMsgs.some((m) => m.seq === backendSeq)).toBe(false);
      expect(defaultMsgs[0]!.agent).toBeTruthy();
      expect(defaultMsgs[0]!.time).toMatch(
        /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
      );

      const coder2AllView = await swarm.readBoard(
        { role: 'worker', alias: 'coder-2', concreteName: coder2Concrete },
        { channel: '*' },
      );
      const allMsgs = coder2AllView.structured['messages'] as Array<{
        seq: number;
      }>;
      expect(allMsgs.some((m) => m.seq === backendSeq)).toBe(true);

      // read_board(status=true) returns AGY Markdown table + structured { head, members }.
      const statusBoard = await swarm.readBoard(
        { role: 'coordinator', alias: 'coordinator' },
        { status: true },
      );
      expect(statusBoard.structured['head']).toBe(backendSeq);
      expect(statusBoard.text).toContain(`head: #${backendSeq}\n`);
      expect(statusBoard.text).toContain(
        '| member | state | read | last post | channels |',
      );
      expect(statusBoard.text).toContain('| coordinator |');
      expect(statusBoard.text).toContain('| coder-1 |');

      // swarm(action="status") returns coordinator + worker rows with AGY fields.
      const statusPayload = await swarm.status(coordinator);
      expect(statusPayload['head']).toBe(backendSeq);
      const rows = statusPayload['members'] as Array<{
        name: string;
        role: string;
        state: string;
        last_read_seq: number;
        last_post_seq: number | null;
        last_post_time: string | null;
      }>;
      expect(rows[0]!.name).toBe('coordinator');
      expect(rows[0]!.role).toBe('coordinator');
      const coder1Row = rows.find((r) => r.name === 'coder-1');
      expect(coder1Row?.role).toBe('worker');
      expect(coder1Row?.last_post_seq).toBe(backendSeq);
      expect(coder1Row?.last_post_time).toMatch(
        /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
      );

      swarm.stop();
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});
