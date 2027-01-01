import {
  appendFile,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  DreamuxLogger,
  Team,
  TeamLeaderInputContext,
  TeamPluginMembersPort,
  TeammateLaunchDraft,
} from '@excitedjs/dreamux-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { commitWatchdogStallAlert } from '../src/board.js';
import { TeamSwarm } from '../src/coordinator.js';
import createSwarmPlugin from '../src/index.js';
import { buildSwarmMcpServer } from '../src/mcp.js';
import {
  extractMentionTokens,
  isSwarmDonePost,
  resolveMentions,
  resolveTargetAliases,
  validateSwarmAlias,
} from '../src/mentions.js';
import {
  createInitialState,
  MAX_CACHED_BOARD_ENTRIES,
  SwarmStore,
} from '../src/store.js';
import {
  DEFAULT_CHANNEL,
  DEFAULT_SWARM_CONFIG,
  SwarmDomainError,
  type SwarmBoardEntry,
  type SwarmMemberRecord,
  type SwarmStateFile,
  type WatchdogEpochView,
} from '../src/types.js';
import {
  StallWatchdog,
  type StallWatchdogAlert,
  type StallWatchdogHost,
  type WatchdogCoreMember,
} from '../src/watchdog.js';

const silentLog = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
} as unknown as DreamuxLogger;

function boardEpoch(
  state: SwarmStateFile,
  board: readonly SwarmBoardEntry[],
): WatchdogEpochView {
  let lastDoneSeq = 0;
  let lastRealPost: SwarmBoardEntry | null = null;
  const stallsAfterLastReal: SwarmBoardEntry[] = [];
  const lastPostByAuthor = new Map<string, { seq: number; ts: number }>();
  for (const entry of board) {
    if (entry.kind !== 'stall') {
      lastPostByAuthor.set(entry.from, { seq: entry.seq, ts: entry.ts });
      stallsAfterLastReal.length = 0;
      if (isSwarmDonePost(entry)) {
        lastDoneSeq = entry.seq;
        lastRealPost = null;
      } else {
        lastRealPost = entry;
      }
    } else if (
      lastRealPost !== null &&
      entry.seq > lastRealPost.seq &&
      stallsAfterLastReal.length < 2
    ) {
      stallsAfterLastReal.push(entry);
    }
  }
  return {
    state,
    headSeq: board.at(-1)?.seq ?? 0,
    stateVersion: 0,
    lastDoneSeq,
    lastRealPost,
    stallsAfterLastReal,
    lastPostByAuthor,
    async forEachEpochEntry(visitor) {
      for (const entry of board) {
        if (entry.seq <= lastDoneSeq) continue;
        if (visitor(entry) === false) break;
      }
    },
  };
}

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
      await store.savePlan({
        goal: { title: 'Ship clean auth' },
        tasks: { tester: 'Write tests' },
        threads: [{ id: 'auth', title: 'Auth', tasks: ['tester'] }],
      });
    });

    const reloaded = new SwarmStore(dir);
    const snapshot = await reloaded.withLock(async () => ({
      state: reloaded.currentState(),
      plan: reloaded.currentPlan(),
    }));
    expect(snapshot.state.active).toBe(true);
    expect(snapshot.state.title).toBe('Refactor auth');
    expect(snapshot.plan).toEqual({
      version: 1,
      goal: { title: 'Ship clean auth' },
      tasks: { tester: 'Write tests' },
      threads: [{ id: 'auth', title: 'Auth', tasks: ['tester'] }],
      updatedAt: expect.any(Number),
    });
  });

  it('fails loudly when persisted swarm.json or plan.json is invalid or corrupted', async () => {
    const badState = {
      ...createInitialState(),
      members: {
        'coder-1': {
          alias: 'coder-1',
          concreteName: 'old-coder',
          addedBy: 'coordinator',
          workspace: 'inherit',
          channels: ['main'],
          killed: false,
          readSeq: { main: 2 },
        },
      },
    };
    await writeFile(join(dir, 'swarm.json'), JSON.stringify(badState));
    const badStateStore = new SwarmStore(dir);
    await expect(
      badStateStore.withStateLock(async () => badStateStore.currentState()),
    ).rejects.toThrow("corrupted swarm.json: member 'coder-1'");

    await writeFile(
      join(dir, 'swarm.json'),
      JSON.stringify(createInitialState()),
    );
    await writeFile(
      join(dir, 'plan.json'),
      JSON.stringify({
        version: 1,
        goal: 'Old goal',
        tasks: [{ title: 'Legacy task', status: 'done' }],
        threads: [{ title: 'Legacy thread', channel: 'old' }],
        updatedAt: 1,
      }),
    );
    const badPlanStore = new SwarmStore(dir);
    await expect(
      badPlanStore.withLock(async () => badPlanStore.currentPlan()),
    ).rejects.toThrow();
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

    expect(
      extractMentionTokens(
        [
          '**@coordinator** *@verifier* (@w1/@w2) dev+qa@coder-1.example',
          '`@coder-1` and ``@coder-2``',
          '```md\n@dead \n```',
        ].join('\n'),
      ),
    ).toEqual(['coordinator', 'verifier', 'w1', 'w2']);
    expect(resolveMentions(state, 'coder-1', '@all').recipients).toEqual([
      'coordinator',
      'coder-2',
    ]);

    // In #main (public), coder-2 is subscribed so @coder wakes coder-2.
    // @#main is refused verbatim, and killed groups warn explicitly.
    const mainRes = resolveMentions(
      state,
      'coder-1',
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
      'Cross-channel ask for @coder-2 and @#backend',
    );
    expect(backendRes.recipients).toEqual(['coder-2', 'coordinator']);
    expect(backendRes.warnings).toEqual([]);
    state.members['coder'] = {
      ...state.members['coder-1']!,
      alias: 'coder',
      concreteName: 'standalone',
    };
    expect(resolveMentions(state, 'coordinator', '@coder').recipients).toEqual([
      'coder',
    ]);
    expect(resolveTargetAliases(state, 'coder')).toEqual(['coder']);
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
          readEpoch: async (fn) => fn(boardEpoch(state, board)),
          isLeaderBusy: () => leaderBusy,
          listCoreMembers: async (): Promise<WatchdogCoreMember[]> =>
            ['swarm-w1', 'swarm-w2'].map((name) => ({
              name,
              busy: busyMembers.has(name),
              status: 'running',
            })),
          commitStallAlert: async (evaluate) => {
            const alert = await evaluate(boardEpoch(state, board));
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
    expect(alerts[0]!.text).toContain('[stall]');
    expect(alerts[0]!.text).toContain('@w1');
    expect(alerts[0]!.text).toContain('#1');

    // The cooldown survives a freshly rebuilt StallWatchdog.
    const rebuiltWatchdog = makeWatchdog();
    expect(await rebuiltWatchdog.tick(30_000)).toBe(false);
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

    // Once all reads and replies are caught up, the coordinator still needs to close the round.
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
    nextAlertTs = 200_000;
    expect(await rebuiltWatchdog.tick(200_000)).toBe(true);
    expect(alerts).toHaveLength(4);
    expect(alerts[3]!.text).toContain(
      'needs to move the swarm forward or close the round',
    );

    // A main-channel completion marker ends the round even if unread.
    board.push({
      seq: 9,
      ts: 210_000,
      from: 'coordinator',
      channel: 'main',
      text: '[done] All finished',
      mentions: [],
    });
    expect(await rebuiltWatchdog.tick(400_000)).toBe(false);
    expect(alerts).toHaveLength(4);
    watchdog.stop();
    rebuiltWatchdog.stop();
  });

  it('skips archived channels and killed members in mentions and watchdog', async () => {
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

      workspace: 'inherit',
      agentRuntime: 'm1',
      channels: ['main', 'old'],
      killed: true,
      readSeq: { main: 0, old: 0 },
    };
    state.members['active'] = {
      alias: 'active',
      concreteName: 'swarm-active-1',
      addedBy: 'coordinator',

      workspace: 'inherit',
      agentRuntime: 'm1',
      channels: ['main', 'old'],
      killed: false,
      readSeq: { main: 0, old: 0 },
    };

    const mentionRes = resolveMentions(
      state,
      'coordinator',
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
        readEpoch: async (fn) => fn(boardEpoch(state, board)),
        isLeaderBusy: () => false,
        listCoreMembers: async () => [
          { name: 'swarm-retired-1', busy: false, status: 'running' },
          { name: 'swarm-active-1', busy: false, status: 'running' },
        ],
        commitStallAlert: async (evaluate) => {
          const alert = await evaluate(boardEpoch(state, board));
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
    expect(alerts[0]!.text).toContain('#3');
    watchdog.stop();
  });

  it('escalates one persisted worker alert after cooldown and stops until new activity', async () => {
    const state = createInitialState();
    state.active = true;
    state.members['worker1'] = {
      alias: 'worker1',
      concreteName: 'swarm-worker1',
      addedBy: 'coordinator',
      workspace: 'inherit',
      agentRuntime: 'm1',
      channels: ['main'],
      killed: false,
      readSeq: { main: 1 },
    };
    const board: SwarmBoardEntry[] = [
      {
        seq: 1,
        ts: 0,
        from: 'coordinator',
        channel: 'main',
        text: '@worker1 report back',
        mentions: ['worker1'],
      },
    ];
    let now = 100;
    let busy = false;
    const host: StallWatchdogHost = {
      readEpoch: async (fn) => fn(boardEpoch(state, board)),
      isLeaderBusy: () => false,
      listCoreMembers: async () => [
        { name: 'swarm-worker1', busy, status: 'running' },
      ],
      commitStallAlert: async (evaluate) => {
        const alert = await evaluate(boardEpoch(state, board));
        if (alert === null) return false;
        board.push({
          seq: board.length + 1,
          ts: now,
          from: 'watchdog',
          channel: alert.channel,
          text: alert.text,
          mentions: [alert.targetAlias],
          kind: 'stall',
        });
        return true;
      },
    };
    const config = {
      ...DEFAULT_SWARM_CONFIG,
      stallIdleThresholdMs: 100,
      stallCooldownMs: 200,
    };
    const watchdog = new StallWatchdog(config, host, silentLog);
    expect(await watchdog.tick(now)).toBe(true);
    expect(board.at(-1)?.mentions).toEqual(['worker1']);
    const rebuilt = new StallWatchdog(config, host, silentLog);
    expect(await rebuilt.tick(299)).toBe(false);
    now = 300;
    busy = true;
    expect(await rebuilt.tick(now)).toBe(false);
    busy = false;
    expect(await rebuilt.tick(now)).toBe(true);
    expect(board.at(-1)?.mentions).toEqual(['coordinator']);
    expect(board.at(-1)?.text).toContain('after the alert to @worker1');
    expect(await rebuilt.tick(1_000)).toBe(false);
    board.push({
      seq: 4,
      ts: 1_001,
      from: 'coordinator',
      channel: 'main',
      text: '@worker1 a new task',
      mentions: ['worker1'],
    });
    now = 1_200;
    expect(await rebuilt.tick(now)).toBe(true);
    expect(board.at(-1)?.mentions).toEqual(['worker1']);
  });

  it.each([
    ['topic', '[done] Topic finished'],
    ['main', '`[done]` is how we finish'],
    ['main', '```txt\n[done] example\n```'],
    ['main', 'Explain the [done] marker'],
  ])(
    'keeps monitoring after a post in #%s reading %s',
    async (channel, text) => {
      const state = createInitialState();
      state.active = true;
      const board = [
        { seq: 1, ts: 0, from: 'coordinator', channel, text, mentions: [] },
      ];
      const commitStallAlert = vi.fn<StallWatchdogHost['commitStallAlert']>(
        async (evaluate) => {
          expect((await evaluate(boardEpoch(state, board)))?.targetAlias).toBe(
            'coordinator',
          );
          return true;
        },
      );
      const watchdog = new StallWatchdog(
        DEFAULT_SWARM_CONFIG,
        {
          readEpoch: async (fn) => fn(boardEpoch(state, board)),
          isLeaderBusy: () => false,
          listCoreMembers: async () => [],
          commitStallAlert,
        },
        silentLog,
      );
      expect(
        await watchdog.tick(DEFAULT_SWARM_CONFIG.stallIdleThresholdMs),
      ).toBe(true);
      expect(commitStallAlert).toHaveBeenCalledOnce();
    },
  );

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
      const commitStallAlert = vi.fn<StallWatchdogHost['commitStallAlert']>(
        async (evaluate) => {
          expect(await evaluate(boardEpoch(state, board))).toMatchObject({
            targetAlias: 'coordinator',
            text: expect.stringContaining(
              'needs to move the swarm forward or close the round',
            ),
          });
          return true;
        },
      );
      const watchdog = new StallWatchdog(
        { ...DEFAULT_SWARM_CONFIG, stallIdleThresholdMs: 5_000 },
        {
          readEpoch: async (fn) => fn(boardEpoch(state, board)),
          isLeaderBusy: () => false,
          listCoreMembers: async () => [
            { name: 'swarm-engineer-1', busy: false, status: 'running' },
          ],
          commitStallAlert,
        },
        silentLog,
      );
      expect(await watchdog.tick(20_000)).toBe(true);
      expect(commitStallAlert).toHaveBeenCalledOnce();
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
        readEpoch: async (fn) => fn(boardEpoch(state, board)),
        isLeaderBusy: () => false,
        listCoreMembers: async () => coreMembers,
        commitStallAlert: async (evaluate) => {
          const alert = await evaluate(boardEpoch(state, board));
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
    expect(alerts[1]!.text).toContain('#3');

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
    expect(await watchdog.tick(150_000)).toBe(true);
    expect(alerts).toHaveLength(3);
    expect(alerts[2]!.text).toContain('#7');

    // The fallback targets the coordinator when a round has no remaining live workers.
    board.push({
      seq: 9,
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
    nextTs = 200_000;
    expect(await watchdog.tick(200_000)).toBe(true);
    expect(alerts).toHaveLength(4);
    expect(alerts[3]!.targetAlias).toBe('coordinator');

    watchdog.stop();
  });
});

const coordinator = { role: 'coordinator', alias: 'coordinator' } as const;

async function createSwarm(
  onStart?: (swarm: TeamSwarm, member: SwarmMemberRecord) => Promise<void>,
  activate = true,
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

  const emit = vi.fn();
  const logger = {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
  };
  const close = vi.fn<TeamPluginMembersPort['close']>(async () => ({
    worktree: { path: '/repo', branch: null, cleanupState: 'not-managed' },
  }));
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
        close,
      },
    },
    stateDir: dir,
    skillsDir: dir,
    config: DEFAULT_SWARM_CONFIG,
    logger: logger as unknown as DreamuxLogger,
    emit,
  });
  if (activate) {
    await swarm.handleLeaderInput({
      origin: 'channel',
      text: 'swarm it',
      refreshLaunch: false,
    });
  }
  return { swarm, spawn, send, close, emit, logger };
}

describe('Swarm coordinator', () => {
  it.each([
    ['member', false],
    ['cron', false],
    ['plugin', false],
    ['channel', true],
    ['dispatcher', true],
  ] as const)(
    'accepts activation only from authorized origins (%s)',
    async (origin, active) => {
      const { swarm } = await createSwarm(undefined, false);
      const ctx: TeamLeaderInputContext = {
        origin,
        text: 'Please swarm it',
        refreshLaunch: false,
      };
      await swarm.handleLeaderInput(ctx);
      expect(ctx.refreshLaunch).toBe(active);
      expect(await swarm.store.isPersistedActive()).toBe(active);
    },
  );

  it('refreshes a persisted-active Team when leader tools were not yet injected even without repeating swarm it', async () => {
    const { swarm } = await createSwarm();
    await swarm.handleLeaderInput({
      origin: 'channel',
      text: 'Please swarm it',
      refreshLaunch: false,
    });
    expect(await swarm.store.isPersistedActive()).toBe(true);

    // Simulate `/stop` cancelling the first refresh before handleLeaderLaunch ran.
    const followup: TeamLeaderInputContext = {
      origin: 'channel',
      text: 'Continue with the plan',
      refreshLaunch: false,
    };
    await swarm.handleLeaderInput(followup);
    expect(followup.refreshLaunch).toBe(true);
  });

  it('requires an explicit runtime for add, restricts worker schemas, and forbids top-level schema combinators', async () => {
    const { swarm, spawn } = await createSwarm();
    const coordServer = buildSwarmMcpServer(swarm, coordinator);
    const workerServer = buildSwarmMcpServer(swarm, {
      role: 'worker',
      alias: 'helper',
      concreteName: 'tm-helper',
    });
    for (const server of [coordServer, workerServer]) {
      for (const exportedTool of server.tools) {
        const schema = exportedTool.descriptor.inputSchema as Record<
          string,
          unknown
        >;
        for (const combinator of ['anyOf', 'oneOf', 'allOf']) {
          expect(combinator in schema).toBe(false);
        }
      }
    }
    const [tool] = coordServer.tools;
    const add = {
      action: 'add',
      name: 'parser',
      brief: 'Implement the parser',
    };
    await expect(tool!.execute(add)).resolves.toMatchObject({
      ok: false,
      message: "missing required parameter 'agent_runtime'",
    });
    await expect(
      tool!.execute({ ...add, agent_runtime: '   ' }),
    ).resolves.toMatchObject({
      ok: false,
      message: 'agent_runtime must be a non-empty string',
    });
    await expect(
      tool!.execute({ action: 'agent_runtimes' }),
    ).resolves.toMatchObject({ ok: false });
    expect(spawn).not.toHaveBeenCalled();
    const [workerTool] = workerServer.tools;
    const schema = workerTool!.descriptor.inputSchema;
    for (const field of ['title', 'description', 'goal', 'tasks', 'threads']) {
      expect(schema).not.toHaveProperty(`properties.${field}`);
    }
    expect(schema).toMatchObject({
      properties: {
        channel_op: { enum: ['list', 'subscribe', 'unsubscribe'] },
        action: { enum: ['status', 'add', 'kill', 'channel'] },
      },
    });
  });

  it('skips self-authored and stall posts when bundling an unread doorbell range', async () => {
    const { swarm, send } = await createSwarm();
    await swarm.addWorkers(coordinator, {
      name: 'alice',
      brief: 'Own feature A',
      agentRuntime: 'm1',
    });
    await swarm.addWorkers(coordinator, {
      name: 'bob',
      brief: 'Own feature B',
      agentRuntime: 'm1',
    });
    const aliceCaller = {
      role: 'worker' as const,
      alias: 'alice',
      concreteName: swarm.store.currentState().members['alice']!.concreteName,
    };
    const bobCaller = {
      role: 'worker' as const,
      alias: 'bob',
      concreteName: swarm.store.currentState().members['bob']!.concreteName,
    };
    // Create an earlier unread gap so alice's own post and a stall alert sit
    // between alice's cursor and bob's mention.
    await swarm.postMessage(bobCaller, { text: 'Interim note from bob' });
    await swarm.postMessage(aliceCaller, { text: 'My own earlier update' });
    await swarm.store.withLock(() =>
      swarm.store.appendBoard({
        from: 'watchdog',
        channel: 'main',
        text: '[stall] @alice has an unread board post',
        mentions: ['alice'],
        kind: 'stall',
      }),
    );
    send.mockClear();
    const mention = await swarm.postMessage(bobCaller, {
      text: '@alice ready to review',
    });
    expect(send).toHaveBeenCalledTimes(1);
    const deliveredInput = send.mock.calls[0]![1];
    expect(deliveredInput.sourceId).toBeUndefined();
    const deliveredText = deliveredInput.text;
    expect(deliveredText).toContain('Interim note from bob');
    expect(deliveredText).toContain('@alice ready to review');
    expect(deliveredText).not.toContain('My own earlier update');
    expect(deliveredText).not.toContain('[stall]');
    // Cursor must advance cleanly past alice's own post and the stall alert (not wedge at #3).
    expect(swarm.store.currentState().members['alice']!.readSeq['main']).toBe(
      mention['seq'],
    );
  });

  it('writes and reads a complete replacement plan and emits only for writes', async () => {
    const { swarm, emit } = await createSwarm();
    const [tool] = buildSwarmMcpServer(swarm, coordinator).tools;
    const plan = {
      goal: { title: 'Ship REST API', line: 'Build it and verify it' },
      tasks: { parser: 'Implement the parser' },
      threads: [
        {
          id: 'api',
          title: 'API endpoints',
          goal: 'Return JSON',
          tasks: ['parser'],
        },
      ],
    };
    const written = await tool!.execute({ action: 'plan', ...plan });
    expect(written).toMatchObject({
      ok: true,
      value: { ...plan, version: 1, updatedAt: expect.any(Number) },
    });
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'plan.updated',
        plan: expect.objectContaining(plan),
      }),
    );
    await expect(tool!.execute({ action: 'plan' })).resolves.toEqual(written);
    await expect(
      tool!.execute({ action: 'plan', tasks: ['legacy'] }),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      tool!.execute({
        action: 'plan',
        threads: [{ id: 't', title: 'Old', tasks: [], channel: 'old' }],
      }),
    ).resolves.toMatchObject({ ok: false });
    expect(emit).toHaveBeenCalledTimes(1);
    await expect(
      tool!.execute({ action: 'plan', goal: null }),
    ).resolves.toMatchObject({
      ok: true,
      value: { goal: null, tasks: {}, threads: [] },
    });
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it('closes and rolls back an ambiguous launch without accepted worker tools', async () => {
    const { swarm, spawn, close, emit } = await createSwarm();
    const launch = spawn.getMockImplementation()!;
    spawn.mockImplementationOnce(async (input) => {
      const result = await launch(input);
      await swarm.handleTeammateTools(
        {
          instructions: [],
          skillSources: [],
          mcpServers: [],
          suppressDefaultMemberChannel: false,
        },
        result.member.name,
      );
      return { ...result, status: 'ambiguous' };
    });
    const input = {
      name: 'parser',
      brief: 'Implement parser',
      agentRuntime: 'm1',
    };
    await expect(swarm.addWorkers(coordinator, input)).rejects.toThrow(
      /ambiguous.*tools were not accepted/,
    );
    expect(close).toHaveBeenCalledWith(
      'swarm-parser-concrete',
      expect.any(String),
    );
    expect(swarm.store.currentState().members['parser']).toBeUndefined();
    await expect(swarm.addWorkers(coordinator, input)).resolves.toMatchObject({
      added: [{ alias: 'parser' }],
    });
    await swarm.killWorkers(coordinator, 'parser');
    await expect(swarm.killWorkers(coordinator, 'parser')).resolves.toEqual({
      killed: [],
      worktrees: [],
    });
    expect(
      emit.mock.calls.filter(
        ([event]) => event.kind === 'member.updated' && event.killed,
      ),
    ).toHaveLength(1);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('publishes the sharded assignment before replies and retains successful shards after a spawn fails', async () => {
    const { swarm, spawn, send } = await createSwarm(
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
      agent_runtime: 'm1',
      channels: ['lexer'],
      tasks: ['Tokens', 'Expressions', 'Diagnostics'],
    });
    expect(result).toMatchObject({
      ok: true,
      value: {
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
    const { swarm, spawn } = await createSwarm();
    await expect(
      swarm.addWorkers(coordinator, {
        name: 'parser',
        brief: 'Implement the parser',
        n: 2,
        workspace: 'share',
        agentRuntime: 'misspelled',
      }),
    ).rejects.toThrow(
      "unknown agent_runtime 'misspelled'. Available runtimes: m1",
    );
    expect(spawn).not.toHaveBeenCalled();
    expect(swarm.store.currentBoard()).toEqual([]);
    expect(swarm.store.currentState().members).toEqual({});
  });

  it('pushes unread channel posts in order and leaves gaps for explicit recovery', async () => {
    const { swarm, send } = await createSwarm();
    await swarm.addWorkers(coordinator, {
      name: 'reader',
      brief: 'Read the board',
      agentRuntime: 'm1',
    });
    const worker = {
      role: 'worker',
      alias: 'reader',
      concreteName: swarm.store.currentState().members['reader']!.concreteName,
    } as const;
    const readSeq = () =>
      swarm.store.currentState().members['reader']!.readSeq['main'];
    const note = await swarm.postMessage(coordinator, {
      text: 'Interim context',
    });
    const wake = await swarm.postMessage(coordinator, {
      text: '@reader Next step',
    });
    const noteSeq = note['seq'];
    const wakeSeq = wake['seq'] as number;
    expect(send.mock.calls.at(-1)?.[1].text).toMatch(
      new RegExp(
        `#${noteSeq} .*\\nInterim context\\n\\n\\[swarm\\] #${wakeSeq} .*\\n@reader Next step`,
      ),
    );
    expect(readSeq()).toBe(wakeSeq);

    const oversized = await swarm.postMessage(coordinator, {
      text: '@reader ' + 'x'.repeat(4_100),
    });
    const later = await swarm.postMessage(coordinator, {
      text: '@reader Another step',
    });
    expect(send.mock.calls.at(-1)?.[1].text).toContain(
      `Call read_board(since=${wakeSeq}, channel="main")`,
    );
    expect(send.mock.calls.at(-1)?.[1].text.length).toBeLessThanOrEqual(4_000);
    expect(readSeq()).toBe(wakeSeq);

    const own = await swarm.postMessage(worker, { text: 'I am here' });
    const helper = await swarm.addWorkers(worker, {
      name: 'helper',
      brief: 'Check the board',
      agentRuntime: 'm1',
    });
    expect(readSeq()).toBe(wakeSeq);
    await swarm.readBoard(worker, { limit: 1 });
    expect(readSeq()).toBe(wakeSeq);
    await swarm.readBoard(worker, { since: wakeSeq, limit: 1 });
    expect(readSeq()).toBe(oversized['seq']);
    await swarm.readBoard(worker, { seqs: [own['seq'] as number] });
    expect(readSeq()).toBe(oversized['seq']);
    await swarm.readBoard(worker, {
      seqs: [
        later['seq'] as number,
        own['seq'] as number,
        helper['board_seq'] as number,
      ],
    });
    expect(readSeq()).toBe(helper['board_seq']);
    await swarm.readBoard(worker, { seqs: [wakeSeq] });
    expect(readSeq()).toBe(helper['board_seq']);

    const coordinatorCursor =
      swarm.store.currentState().coordinatorReadSeq['main'];
    const firstChunk = 'x'.repeat(2_000);
    const secondChunk = '@reader ' + 'y'.repeat(2_050);
    await swarm.postMessage(coordinator, { text: firstChunk });
    await swarm.postMessage(coordinator, { text: secondChunk });
    const boundedWake = send.mock.calls.at(-1)?.[1].text;
    expect(boundedWake).toContain(secondChunk);
    expect(boundedWake).not.toContain(firstChunk);
    expect(boundedWake).toContain(
      `Call read_board(since=${helper['board_seq']}, channel="main")`,
    );
    expect(readSeq()).toBe(helper['board_seq']);
    expect(swarm.store.currentState().coordinatorReadSeq['main']).toBe(
      coordinatorCursor,
    );
  });

  it('pushes only the current cross-channel mention and leaves older mentions available to read', async () => {
    const { swarm, send } = await createSwarm();
    await swarm.manageChannel(coordinator, { op: 'create', channel: 'topic' });
    await swarm.addWorkers(coordinator, {
      name: 'reader',
      brief: 'Read the board',
      agentRuntime: 'm1',
    });
    const member = swarm.store.currentState().members['reader']!;
    const worker = {
      role: 'worker',
      alias: 'reader',
      concreteName: member.concreteName,
    } as const;
    const first = '@reader ' + 'x'.repeat(2_500);
    const second = '@reader ' + 'y'.repeat(2_500);
    await swarm.postMessage(coordinator, { channel: 'topic', text: first });
    expect((await swarm.readBoard(worker, {})).value['messages']).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: first })]),
    );
    await swarm.postMessage(coordinator, { channel: 'topic', text: second });
    const latest = send.mock.calls.at(-1)?.[1].text;
    expect(latest).toContain(second);
    expect(latest).not.toContain(first);
    expect(latest).not.toContain('read_board');

    const long = await swarm.postMessage(coordinator, {
      channel: 'topic',
      text: '@reader ' + 'z'.repeat(4_100),
    });
    expect(send.mock.calls.at(-1)?.[1].text).toContain(
      `Call read_board(seqs=[${long['seq']}])`,
    );
    expect((await swarm.readBoard(worker, {})).value['messages']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: first }),
        expect.objectContaining({ text: second }),
      ]),
    );
    expect(
      swarm.store.currentState().members['reader']!.readSeq,
    ).not.toHaveProperty('topic');
  });

  it('resets the cursor to the current head on subscribe and resubscribe', async () => {
    const { swarm } = await createSwarm();
    await swarm.manageChannel(coordinator, { op: 'create', channel: 'topic' });
    await swarm.addWorkers(coordinator, {
      name: 'reviewer',
      brief: 'Review later',
      agentRuntime: 'm1',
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
    const cursors = () =>
      swarm.store.currentState().members['reviewer']!.readSeq;
    expect(cursors()['topic']).toBe(first['seq']);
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
    expect(cursors()['topic']).toBe(second['seq']);
    expect(cursors()['main']).toBe(1);
  });

  it('skips archived default topics when posting, inheriting helper channels, and rebuilding worker tools', async () => {
    const { swarm } = await createSwarm();
    for (const channel of ['earlier', 'current']) {
      await swarm.manageChannel(coordinator, { op: 'create', channel });
    }
    await swarm.addWorkers(coordinator, {
      name: 'parser',
      brief: 'Implement the parser',
      channels: ['earlier', 'current'],
      agentRuntime: 'm1',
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
    expect(draft.instructions[0]).toContain('Your `agent_runtime` is "m1"');
    expect(draft.instructions[0]).toContain('you must `kill` any helpers');
    expect(draft.skillSources).toEqual([]);
    draft.onAccepted?.();
    await expect(
      swarm.postMessage(worker, { text: 'Working here now' }),
    ).resolves.toMatchObject({ channel: 'current' });
    await expect(
      swarm.addWorkers(worker, {
        name: 'reviewer',
        brief: 'Review it',
        agentRuntime: 'm1',
      }),
    ).resolves.toMatchObject({
      added: [{ alias: 'reviewer', channels: ['main', 'current'] }],
    });
    expect(
      (await swarm.readBoard(worker, { channel: 'earlier' })).value,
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
      // never starts watchdog prematurely before draft.onAccepted commits.
      const inputCtx: TeamLeaderInputContext = {
        origin: 'channel',
        text: 'please swarm it',
        refreshLaunch: false,
      };
      const startSpy = vi.spyOn(swarm.watchdog, 'start');
      await swarm.handleLeaderInput(inputCtx);
      expect(inputCtx.refreshLaunch).toBe(true);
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
      const secondInput: TeamLeaderInputContext = {
        origin: 'channel',
        text: 'swarm it again',
        refreshLaunch: false,
      };
      await swarm.handleLeaderInput(secondInput);
      expect(secondInput.refreshLaunch).toBe(false);

      // Add a 2-worker group `coder` -> startup announcement cursor advances past brief.
      const added = await swarm.addWorkers(
        { role: 'coordinator', alias: 'coordinator' },
        { name: 'coder', brief: 'Work on slices', n: 2, agentRuntime: 'm1' },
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
          {
            name: 'coder',
            brief: 'Collide with existing group',
            agentRuntime: 'm1',
          },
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
        { text: '@all [done] ready for review' },
      );
      const coordSeq = toCoord['seq'] as number;
      expect(leaderDelivered.at(-1)).toMatch(
        new RegExp(
          `^\\[swarm\\] #${coordSeq} \\(#main\\) @coder-1 \\(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}\\)\\n@all \\[done\\] ready for review$`,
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
      expect(coder2DefaultView.value['head']).toBe(backendSeq);
      const defaultMsgs = coder2DefaultView.value['messages'] as Array<{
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

      expect(
        swarm.store.currentState().members['coder-2']!.readSeq,
      ).not.toHaveProperty('backend');
      const crossPost = await swarm.postMessage(coordinator, {
        channel: 'backend',
        text: '@coder-2 Review the area update',
      });
      expect(crossPost['woke']).toEqual(['coder-2']);
      const coder2 = {
        role: 'worker',
        alias: 'coder-2',
        concreteName: coder2Concrete,
      } as const;
      expect((await swarm.readBoard(coder2, {})).value['messages']).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ seq: crossPost['seq'] }),
        ]),
      );
      await swarm.readBoard(coder2, { seqs: [crossPost['seq'] as number] });
      const backendHead = crossPost['seq'] as number;

      const coder2AllView = await swarm.readBoard(
        { role: 'worker', alias: 'coder-2', concreteName: coder2Concrete },
        { channel: '*' },
      );
      const allMsgs = coder2AllView.value['messages'] as Array<{
        seq: number;
      }>;
      expect(allMsgs.some((m) => m.seq === backendSeq)).toBe(true);

      expect(
        swarm.store.currentState().members['coder-2']!.readSeq,
      ).not.toHaveProperty('backend');

      // read_board(status=true) returns AGY Markdown table + structured { head, members }.
      const statusBoard = await swarm.readBoard(
        { role: 'coordinator', alias: 'coordinator' },
        { status: true },
      );
      expect(statusBoard.value['head']).toBe(backendHead);
      expect(statusBoard.text).toContain(`head: #${backendHead}\n`);
      expect(statusBoard.text).toContain(
        '| member | state | read | last post | channels |',
      );
      expect(statusBoard.text).toContain('| coordinator |');
      expect(statusBoard.text).toContain('| coder-1 |');

      // swarm(action="status") returns coordinator + worker rows with AGY fields.
      const statusPayload = await swarm.status(coordinator);
      expect(statusPayload['head']).toBe(backendHead);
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

describe('Swarm refactor regression suite', () => {
  it('advances readSeq cleanly past another member stall alert without wedging doorbells or post_message, while preserving real unread gaps', async () => {
    const { swarm, send } = await createSwarm();
    await swarm.addWorkers(coordinator, {
      name: 'alice',
      brief: 'Own parser',
      agentRuntime: 'm1',
    });
    await swarm.addWorkers(coordinator, {
      name: 'bob',
      brief: 'Own lexer',
      agentRuntime: 'm1',
    });
    const aliceCaller = {
      role: 'worker' as const,
      alias: 'alice',
      concreteName: swarm.store.currentState().members['alice']!.concreteName,
    };
    const bobCaller = {
      role: 'worker' as const,
      alias: 'bob',
      concreteName: swarm.store.currentState().members['bob']!.concreteName,
    };

    // Bring alice up to seq 2, then insert a [stall] targeting bob (seq 3).
    await swarm.readBoard(aliceCaller, { since: 0 });
    expect(swarm.store.currentState().members['alice']!.readSeq['main']).toBe(
      2,
    );
    await swarm.store.withLock(() =>
      swarm.store.appendBoard({
        from: 'watchdog',
        channel: 'main',
        text: '[stall] @bob has an unread mention',
        mentions: ['bob'],
        kind: 'stall',
      }),
    );

    // Next mention to alice advances alice's cursor past the stall post to seq 4.
    send.mockClear();
    const m4 = await swarm.postMessage(coordinator, {
      text: '@alice check status',
    });
    expect(swarm.store.currentState().members['alice']!.readSeq['main']).toBe(
      m4['seq'],
    );

    // Another stall targeting bob (seq 5), then alice posts (seq 6) -> advances cleanly to 6.
    await swarm.store.withLock(() =>
      swarm.store.appendBoard({
        from: 'watchdog',
        channel: 'main',
        text: '[stall] @bob still idle',
        mentions: ['bob'],
        kind: 'stall',
      }),
    );
    const p6 = await swarm.postMessage(aliceCaller, {
      text: 'Status looks good',
    });
    expect(swarm.store.currentState().members['alice']!.readSeq['main']).toBe(
      p6['seq'],
    );

    // Real unread gap from bob (seq 7) MUST still stop alice's post_message (seq 8) from skipping seq 7.
    await swarm.postMessage(bobCaller, { text: 'Unseen update from bob' });
    await swarm.postMessage(aliceCaller, {
      text: 'Alice posts without reading',
    });
    expect(swarm.store.currentState().members['alice']!.readSeq['main']).toBe(
      p6['seq'],
    );
  });

  it('handles @constructor and #constructor safely without prototype lookup crashes or poisoning StallWatchdog', async () => {
    const { swarm } = await createSwarm();
    await swarm.addWorkers(coordinator, {
      name: 'reviewer',
      brief: 'Review TS classes',
      agentRuntime: 'm1',
    });

    // Mentioning @constructor and @#constructor emits ordinary warnings and never writes 'constructor' into mentions.
    const post = await swarm.postMessage(coordinator, {
      text: 'Inspect @constructor and @#constructor alongside @reviewer',
    });
    expect(post['woke']).toEqual(['reviewer']);
    expect(post['warnings']).toEqual(
      expect.arrayContaining([
        "unknown mention '@constructor'",
        "unknown channel mention '@#constructor'",
      ]),
    );
    const entry = swarm.store.currentBoard().at(-1)!;
    expect(entry.mentions).toEqual(['reviewer']);

    // Posting to nonexistent channel #constructor is rejected.
    await expect(
      swarm.postMessage(coordinator, {
        channel: 'constructor',
        text: 'Should fail',
      }),
    ).rejects.toThrow("unknown channel '#constructor'");

    // Creating a real channel named 'constructor' works cleanly as an own property.
    await expect(
      swarm.manageChannel(coordinator, {
        op: 'create',
        channel: 'constructor',
        description: 'Constructor topic',
      }),
    ).resolves.toEqual({
      channel: 'constructor',
      description: 'Constructor topic',
    });

    // StallWatchdog stays healthy even if a legacy/malformed entry mentions 'constructor'.
    const state = createInitialState();
    state.active = true;
    const board: SwarmBoardEntry[] = [
      {
        seq: 1,
        ts: 0,
        from: 'coordinator',
        channel: 'main',
        text: 'Legacy @constructor note',
        mentions: ['constructor'],
      },
    ];
    const alerts: StallWatchdogAlert[] = [];
    const watchdog = new StallWatchdog(
      { ...DEFAULT_SWARM_CONFIG, stallIdleThresholdMs: 1_000 },
      {
        isLeaderBusy: () => false,
        readEpoch: async (fn) => fn(boardEpoch(state, board)),
        listCoreMembers: async () => [],
        commitStallAlert: async (evaluate) => {
          const alert = await evaluate(boardEpoch(state, board));
          if (alert === null) return false;
          alerts.push(alert);
          return true;
        },
      },
      silentLog,
    );
    expect(await watchdog.tick(5_000)).toBe(true);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.targetAlias).toBe('coordinator');
  });

  it('bounds in-memory board tail to MAX_CACHED_BOARD_ENTRIES while streaming quiet channels, seqs, and lagging cursors accurately', async () => {
    const { swarm } = await createSwarm();
    await swarm.manageChannel(coordinator, { op: 'create', channel: 'quiet' });
    await swarm.addWorkers(coordinator, {
      name: 'lagger',
      brief: 'Stay behind for cache test',
      channels: ['quiet'],
      agentRuntime: 'm1',
    });
    const laggerCaller = {
      role: 'worker' as const,
      alias: 'lagger',
      concreteName: swarm.store.currentState().members['lagger']!.concreteName,
    };

    // Write 1 early message in #quiet (seq 2), then flood #main past MAX_CACHED_BOARD_ENTRIES.
    const quietPost = await swarm.postMessage(coordinator, {
      channel: 'quiet',
      text: 'Early quiet topic decision',
    });
    const quietSeq = quietPost['seq'] as number;
    const totalFlood = MAX_CACHED_BOARD_ENTRIES + 25;
    await swarm.store.withLock(async () => {
      for (let i = 0; i < totalFlood; i += 1) {
        await swarm.store.appendBoard({
          from: 'coordinator',
          channel: 'main',
          text: `Flood post ${i}`,
          mentions: [],
        });
      }
    });

    expect(swarm.store.currentBoard().length).toBe(MAX_CACHED_BOARD_ENTRIES);
    expect(swarm.store.isBoardTruncated()).toBe(true);
    const head = swarm.store.latestSeq();

    // Quiet channel fallback streams from board.jsonl even though #quiet fell out of the 512 tail.
    const quietRead = await swarm.readBoard(coordinator, { channel: 'quiet' });
    expect(quietRead.value['messages']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          seq: quietSeq,
          text: 'Early quiet topic decision',
        }),
      ]),
    );

    // Explicit seqs lookup streams historical entry #1 cleanly.
    const seq1Read = await swarm.readBoard(coordinator, { seqs: [1] });
    expect(seq1Read.value['messages']).toHaveLength(1);
    expect((seq1Read.value['messages'] as Array<{ seq: number }>)[0]!.seq).toBe(
      1,
    );

    // Lagging cursor at seq 1 reading only head via seqs MUST NOT skip unread gap #3 (evicted from tail).
    expect(swarm.store.currentState().members['lagger']!.readSeq['main']).toBe(
      1,
    );
    await swarm.readBoard(laggerCaller, { seqs: [head] });
    expect(swarm.store.currentState().members['lagger']!.readSeq['main']).toBe(
      1,
    );
  });

  it('retains member mapping when close fails, reports ambiguous retained workers honestly, avoids phantom posts on all-fail, and blocks concurrent group collisions', async () => {
    const { swarm, spawn, close, emit } = await createSwarm();
    const defaultSpawn = spawn.getMockImplementation()!;

    // 1. All-fail before onCreated writes ZERO phantom board posts and emits ZERO board.posted events.
    spawn.mockImplementationOnce(async () => {
      throw new Error('a managed repo needs a Git repository');
    });
    await expect(
      swarm.addWorkers(coordinator, {
        name: 'nogit',
        brief: 'Needs git',
        workspace: 'share',
        agentRuntime: 'm1',
      }),
    ).rejects.toThrow(/needs a Git repository/);
    expect(swarm.store.latestSeq()).toBe(0);
    expect(emit).not.toHaveBeenCalled();

    // 2. Failed members.close when !toolsAccepted keeps state.members[alias] intact (fail-closed isolation).
    spawn.mockImplementationOnce(async (input) => {
      const concrete = `${input.namePrefix}-unclosed`;
      await input.onCreated?.(concrete);
      // Do NOT accept tools -> triggers close() path.
      return {
        status: 'submitted',
        member: {
          name: concrete,
          status: 'running',
          runtimeStatus: 'ready',
          busy: false,
          agentRuntime: 'm1',
          intent: input.intent,
          workspacePath: '/repo',
          branch: null,
        },
      };
    });
    close.mockRejectedValueOnce(new Error('RuntimeTerminationUnproven'));
    await expect(
      swarm.addWorkers(coordinator, {
        name: 'zombie',
        brief: 'Close fails',
        agentRuntime: 'm1',
      }),
    ).rejects.toThrow(/RuntimeTerminationUnproven/);
    expect(swarm.store.currentState().members['zombie']?.concreteName).toBe(
      'swarm-zombie-unclosed',
    );
    const isoDraft: TeammateLaunchDraft = {
      instructions: [],
      skillSources: [],
      mcpServers: [],
      suppressDefaultMemberChannel: false,
    };
    await swarm.handleTeammateIsolation(isoDraft, 'swarm-zombie-unclosed');
    expect(isoDraft.suppressDefaultMemberChannel).toBe(true);

    // 3. Ambiguous launch WITH accepted tools stays retained and reports retained: true + concrete_name.
    spawn.mockImplementationOnce(async (input) => {
      const res = await defaultSpawn(input);
      return { ...res, status: 'ambiguous', error: 'rpc timeout' };
    });
    const batch = await swarm.addWorkers(coordinator, {
      name: 'shard',
      brief: 'Sharded work',
      agentRuntime: 'm1',
      tasks: ['Slice A', 'Slice B'],
    });
    expect(batch).toMatchObject({
      added: [{ alias: 'shard-2' }],
      failed: [
        {
          alias: 'shard-1',
          retained: true,
          concrete_name: 'swarm-shard-1-concrete',
          error: expect.stringContaining('retained in the roster'),
        },
      ],
    });
    expect(swarm.store.currentState().members['shard-1']?.killed).toBe(false);

    // 4. Concurrent group-prefix reservation conflict (add("pool", n: 2) racing add("pool-3")).
    let releasePool!: () => void;
    const poolGate = new Promise<void>((resolve) => {
      releasePool = resolve;
    });
    spawn.mockImplementationOnce(async (input) => {
      await poolGate;
      return defaultSpawn(input);
    });
    const inFlight = swarm.addWorkers(coordinator, {
      name: 'pool',
      brief: 'Pool work',
      n: 2,
      agentRuntime: 'm1',
    });
    // Wait a microtask for `inFlight` to take its reservations.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(
      swarm.addWorkers(coordinator, {
        name: 'pool-3',
        brief: 'Concurrent sibling',
        agentRuntime: 'm1',
      }),
    ).rejects.toThrow(/already exists/);
    releasePool();
    await inFlight;
  });

  it('does not fire doorbells for @mentions cited inside an add brief and lists all channels for workers', async () => {
    const { swarm, send } = await createSwarm();
    await swarm.manageChannel(coordinator, {
      op: 'create',
      channel: 'secret-area',
      description: 'Area B',
    });
    await swarm.addWorkers(coordinator, {
      name: 'verifier',
      brief: 'Verify patches',
      agentRuntime: 'm1',
    });
    send.mockClear();

    // Add author citing @verifier inside brief -> MUST NOT wake @verifier.
    const added = await swarm.addWorkers(coordinator, {
      name: 'author',
      brief: 'Implement X and hand off to @verifier when tests pass',
      agentRuntime: 'm1',
    });
    expect(send).not.toHaveBeenCalled();
    const assignEntry = swarm.store
      .currentBoard()
      .find((e) => e.seq === added['board_seq']);
    expect(assignEntry?.mentions).toEqual(['author']);

    // Worker channel_op="list" sees all channels including unsubscribed topics.
    const authorCaller = {
      role: 'worker' as const,
      alias: 'author',
      concreteName: swarm.store.currentState().members['author']!.concreteName,
    };
    const [workerSwarmTool] = buildSwarmMcpServer(swarm, authorCaller).tools;
    const listed = await workerSwarmTool!.execute({
      action: 'channel',
      channel_op: 'list',
    });
    expect(listed).toMatchObject({
      ok: true,
      value: {
        channels: expect.arrayContaining([
          expect.objectContaining({
            name: 'main',
            subscribers: expect.arrayContaining(['verifier', 'author']),
          }),
          expect.objectContaining({
            name: 'secret-area',
            description: 'Area B',
            archived: false,
            subscribers: [],
          }),
        ]),
      },
    });
  });

  it('projects crashed runtimeStatus=null as stopped, Core-closed as killed, unblocks kill on Core-closed borrowers, and directs recursive helpers to @addedBy', async () => {
    let coreList: Array<{
      name: string;
      status: 'running' | 'stopped' | 'closed';
      runtimeStatus: 'ready' | null;
      busy: boolean;
      agentRuntime: string;
      intent: string | null;
      workspacePath: string;
      branch: string | null;
    }> = [];
    const close = vi.fn<TeamPluginMembersPort['close']>(async () => ({
      worktree: {
        path: '/wt/owner',
        branch: 'dreamux/owner',
        cleanupState: 'deleted',
      },
    }));
    const swarm = new TeamSwarm({
      dispatcherId: 'd1',
      team: {
        id: 'team-status',
        name: 'team-status',
        workspace: '/repo',
        closed: new Promise(() => {}),
        leaderBusy: () => false,
        submitLeader: async () => ({ status: 'submitted' }),
        hooks: {} as Team['hooks'],
        members: {
          list: async () => coreList,
          runtimes: async () => [{ id: 'm1' }],
          spawn: async (input) => {
            const concrete = `${input.namePrefix}-c`;
            await input.onCreated?.(concrete);
            const draft: TeammateLaunchDraft = {
              instructions: [],
              skillSources: [],
              mcpServers: [],
              suppressDefaultMemberChannel: false,
            };
            await swarm.handleTeammateTools(draft, concrete);
            draft.onAccepted?.();
            const workspacePath =
              input.repo?.mode === 'managed'
                ? '/wt/owner'
                : (input.repo?.path ?? '/repo');
            coreList.push({
              name: concrete,
              status: 'running',
              runtimeStatus: 'ready',
              busy: false,
              agentRuntime: 'm1',
              intent: input.intent,
              workspacePath,
              branch: input.repo?.mode === 'managed' ? 'dreamux/owner' : null,
            });
            return {
              status: 'submitted',
              member: coreList.at(-1)!,
            };
          },
          send: async () => ({ status: 'submitted' }),
          close,
        },
      },
      stateDir: dir,
      skillsDir: dir,
      config: DEFAULT_SWARM_CONFIG,
      logger: silentLog,
      emit: () => {},
    });
    await swarm.handleLeaderInput({
      origin: 'channel',
      text: 'swarm it',
      refreshLaunch: false,
    });

    await swarm.addWorkers(coordinator, {
      name: 'owner',
      brief: 'Own shared worktree',
      workspace: 'share',
      agentRuntime: 'm1',
    });
    const ownerCaller = {
      role: 'worker' as const,
      alias: 'owner',
      concreteName: swarm.store.currentState().members['owner']!.concreteName,
    };
    await swarm.addWorkers(ownerCaller, {
      name: 'helper',
      brief: 'Borrow shared worktree',
      workspace: 'inherit',
      agentRuntime: 'm1',
    });
    const helperConcrete =
      swarm.store.currentState().members['helper']!.concreteName;

    // Recursive helper launch prompt must direct [done] to @owner, not @coordinator.
    const helperDraft: TeammateLaunchDraft = {
      instructions: [],
      skillSources: [],
      mcpServers: [],
      suppressDefaultMemberChannel: false,
    };
    await swarm.handleTeammateTools(helperDraft, helperConcrete);
    expect(helperDraft.instructions[0]).toContain('@owner [done] <summary>');
    expect(helperDraft.instructions[0]).not.toContain(
      '@coordinator [done] <summary>',
    );

    // Simulate owner crashed (status: 'running', runtimeStatus: null) and helper closed externally in Core.
    coreList[0]!.runtimeStatus = null;
    coreList[1]!.status = 'closed';
    coreList[1]!.runtimeStatus = null;

    const status = (await swarm.status(coordinator))['members'] as Array<{
      name: string;
      state: string;
      killed: boolean;
    }>;
    expect(status.find((m) => m.name === 'owner')).toMatchObject({
      state: 'stopped',
      killed: false,
    });
    expect(status.find((m) => m.name === 'helper')).toMatchObject({
      state: 'killed',
      killed: true,
    });

    // Core-closed borrower must NOT block killing its share worktree owner.
    await expect(
      swarm.killWorkers(coordinator, 'owner'),
    ).resolves.toMatchObject({
      killed: ['owner'],
      worktrees: [{ alias: 'owner', cleanupState: 'deleted' }],
    });
  });

  it('validates workspace at runtime, includes nested plan schema descriptions, and rethrows unexpected IO errors instead of swallowing them', async () => {
    const { swarm } = await createSwarm();
    const [swarmTool] = buildSwarmMcpServer(swarm, coordinator).tools;

    // Nested schema descriptions present on goal.* and threads.items.*
    const props = (
      swarmTool!.descriptor.inputSchema as {
        properties: {
          goal: { properties: Record<string, { description?: string }> };
          threads: {
            items: { properties: Record<string, { description?: string }> };
          };
        };
      }
    ).properties;
    expect(props.goal.properties['title']?.description).toBeTruthy();
    expect(props.goal.properties['line']?.description).toBeTruthy();
    for (const key of ['id', 'title', 'goal', 'tasks']) {
      expect(props.threads.items.properties[key]?.description).toBeTruthy();
    }

    // Invalid workspace string returns SwarmDomainError { ok: false }.
    await expect(
      swarmTool!.execute({
        action: 'add',
        name: 'badws',
        brief: 'Test',
        agent_runtime: 'm1',
        workspace: 'branch',
      }),
    ).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining('workspace'),
    });

    // Unexpected corruption/IO errors propagate out of tool.execute for Core McpLeaseRegistry logging.
    const corruptDir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-err-'));
    try {
      await writeFile(join(corruptDir, 'plan.json'), '{bad json', 'utf8');
      const corruptSwarm = new TeamSwarm({
        dispatcherId: 'd1',
        team: {
          id: 'team-err',
          name: 'team-err',
          workspace: '/repo',
          closed: new Promise(() => {}),
          leaderBusy: () => false,
          submitLeader: async () => ({ status: 'submitted' }),
          hooks: {} as Team['hooks'],
          members: {
            list: async () => [],
            runtimes: async () => [{ id: 'm1' }],
            spawn: async () => {
              throw new Error('unused');
            },
            send: async () => ({ status: 'submitted' }),
            close: async () => ({
              worktree: {
                path: '/repo',
                branch: null,
                cleanupState: 'not-managed',
              },
            }),
          },
        },
        stateDir: corruptDir,
        skillsDir: corruptDir,
        config: DEFAULT_SWARM_CONFIG,
        logger: silentLog,
        emit: () => {},
      });
      const [corruptTool] = buildSwarmMcpServer(
        corruptSwarm,
        coordinator,
      ).tools;
      await expect(corruptTool!.execute({ action: 'plan' })).rejects.toThrow(
        SyntaxError,
      );
    } finally {
      await rm(corruptDir, { recursive: true, force: true });
    }
  });

  it('re-validates channels inside onCreated on concurrent channel archive (#4)', async () => {
    const { swarm, spawn } = await createSwarm();
    const defaultSpawn = spawn.getMockImplementation()!;
    await swarm.manageChannel(coordinator, { op: 'create', channel: 'topic' });

    // Case 1: explicit channel archived while spawn is pending -> rejected cleanly, zero post in #topic.
    let spawnPaused!: () => void;
    const paused = new Promise<void>((resolve) => {
      spawnPaused = resolve;
    });
    let resumeSpawn!: () => void;
    const gate = new Promise<void>((resolve) => {
      resumeSpawn = resolve;
    });
    spawn.mockImplementationOnce(async (input) => {
      spawnPaused();
      await gate;
      return defaultSpawn(input);
    });
    const explicitAdd = swarm.addWorkers(coordinator, {
      name: 'explicit-w',
      brief: 'Work in #topic',
      channels: ['topic'],
      agentRuntime: 'm1',
    });
    await paused;
    await swarm.manageChannel(coordinator, { op: 'archive', channel: 'topic' });
    resumeSpawn();
    await expect(explicitAdd).rejects.toThrow(/channel '#topic' is archived/);
    expect(swarm.store.latestSeq()).toBe(0);
    expect(swarm.store.currentState().members['explicit-w']).toBeUndefined();

    // Case 2: inherited default topic channel archived mid-spawn -> falls back to live #main.
    await swarm.manageChannel(coordinator, { op: 'create', channel: 'area' });
    await swarm.addWorkers(coordinator, {
      name: 'parent',
      brief: 'Own area',
      channels: ['area'],
      agentRuntime: 'm1',
    });
    const parentCaller = {
      role: 'worker' as const,
      alias: 'parent',
      concreteName: swarm.store.currentState().members['parent']!.concreteName,
    };
    let helperPaused!: () => void;
    const helperPausedDone = new Promise<void>((resolve) => {
      helperPaused = resolve;
    });
    let resumeHelper!: () => void;
    const helperGate = new Promise<void>((resolve) => {
      resumeHelper = resolve;
    });
    spawn.mockImplementationOnce(async (input) => {
      helperPaused();
      await helperGate;
      return defaultSpawn(input);
    });
    const helperAdd = swarm.addWorkers(parentCaller, {
      name: 'child',
      brief: 'Inherit active topics',
      agentRuntime: 'm1',
    });
    await helperPausedDone;
    await swarm.manageChannel(coordinator, { op: 'archive', channel: 'area' });
    resumeHelper();
    const res = await helperAdd;
    expect(res).toMatchObject({
      added: [{ alias: 'child', channels: ['main'] }],
    });
    const helperEntry = swarm.store
      .currentBoard()
      .find((entry) => entry.seq === res['board_seq']);
    expect(helperEntry?.channel).toBe('main');
    expect(swarm.store.currentState().members['child']?.channels).toEqual([
      'main',
    ]);
  });

  it('emits board.posted exactly once even if saveState fails after appendBoard succeeds (#7)', async () => {
    const { swarm, emit } = await createSwarm();
    const realSaveState = swarm.store.saveState.bind(swarm.store);
    let saveCalls = 0;
    const saveSpy = vi
      .spyOn(swarm.store, 'saveState')
      .mockImplementation(async () => {
        saveCalls += 1;
        // Call 1 is advanceReadCursors (or member save) right after appendBoard in shard 1.
        if (saveCalls === 1) {
          throw new Error('simulated ENOSPC on swarm.json');
        }
        return realSaveState();
      });

    try {
      const result = await swarm.addWorkers(coordinator, {
        name: 'batch',
        brief: 'Two shards',
        agentRuntime: 'm1',
        tasks: ['Shard 1', 'Shard 2'],
      });
      expect(result).toMatchObject({
        added: [{ alias: 'batch-2' }],
        failed: [
          {
            alias: 'batch-1',
            error: expect.stringContaining('simulated ENOSPC'),
          },
        ],
        board_seq: 1,
      });
      const boardEvents = emit.mock.calls.filter(
        ([event]) => event.kind === 'board.posted',
      );
      expect(boardEvents).toHaveLength(1);
      expect(boardEvents[0]![0]).toMatchObject({
        kind: 'board.posted',
        entry: { seq: 1 },
      });
    } finally {
      saveSpy.mockRestore();
    }
  });

  it('preserves unexpected error classes and causes on all-fail addWorkers while keeping domain refusals as SwarmDomainError (#6)', async () => {
    const { swarm, spawn } = await createSwarm();
    const [swarmTool] = buildSwarmMcpServer(swarm, coordinator).tools;

    // Single unexpected IO/Core error -> non-SwarmDomainError with cause preserved -> rethrows out of mcp.ts.
    const rootCause = Object.assign(new Error('EACCES: permission denied'), {
      code: 'EACCES',
    });
    spawn.mockRejectedValueOnce(rootCause);
    let caughtSingle: unknown;
    try {
      await swarmTool!.execute({
        action: 'add',
        name: 'broken',
        brief: 'Fails with EACCES',
        agent_runtime: 'm1',
      });
    } catch (error) {
      caughtSingle = error;
    }
    expect(caughtSingle).toBeInstanceOf(Error);
    expect(caughtSingle).not.toBeInstanceOf(SwarmDomainError);
    expect((caughtSingle as Error).cause).toBe(rootCause);

    // Multiple unexpected shard failures -> AggregateError (non-SwarmDomainError) carrying all causes.
    const err1 = new Error('disk error 1');
    const err2 = new Error('disk error 2');
    spawn.mockRejectedValueOnce(err1).mockRejectedValueOnce(err2);
    let caughtMulti: unknown;
    try {
      await swarmTool!.execute({
        action: 'add',
        name: 'multi',
        brief: 'Both fail',
        agent_runtime: 'm1',
        n: 2,
      });
    } catch (error) {
      caughtMulti = error;
    }
    expect(caughtMulti).toBeInstanceOf(AggregateError);
    expect((caughtMulti as AggregateError).errors).toEqual([err1, err2]);

    // Pure domain refusal (unknown runtime) -> SwarmDomainError -> clean { ok: false } refusal from mcp.ts.
    await expect(
      swarmTool!.execute({
        action: 'add',
        name: 'badrt',
        brief: 'Bad runtime',
        agent_runtime: 'nonexistent',
      }),
    ).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining("unknown agent_runtime 'nonexistent'"),
    });
  });

  it('bounds cold board streaming for since+limit, quiet-channel rolling window, seqs, and lagging doorbells (#9)', async () => {
    const { swarm, send } = await createSwarm();
    await swarm.manageChannel(coordinator, { op: 'create', channel: 'quiet' });
    await swarm.addWorkers(coordinator, {
      name: 'reader',
      brief: 'Lag behind flood',
      channels: ['quiet'],
      agentRuntime: 'm1',
    });

    // Write 4 early posts in #quiet, then flood #main past MAX_CACHED_BOARD_ENTRIES.
    const quietSeqs: number[] = [];
    for (let i = 1; i <= 4; i += 1) {
      const posted = await swarm.postMessage(coordinator, {
        channel: 'quiet',
        text: `Quiet note ${i}`,
      });
      quietSeqs.push(posted['seq'] as number);
    }
    await swarm.store.withLock(async () => {
      for (let i = 0; i < MAX_CACHED_BOARD_ENTRIES + 30; i += 1) {
        await swarm.store.appendBoard({
          from: 'coordinator',
          channel: 'main',
          text: `Main flood ${i} ${'x'.repeat(120)}`,
          mentions: [],
        });
      }
    });
    expect(swarm.store.isBoardTruncated()).toBe(true);

    // 1. Cold since=0 + limit=3 stops early and returns first 3 posts.
    const firstPage = await swarm.readBoard(coordinator, {
      since: 0,
      limit: 3,
    });
    expect(
      (firstPage.value['messages'] as Array<{ seq: number }>).map((m) => m.seq),
    ).toEqual([1, 2, 3]);

    // 2. Quiet-channel rolling window returns ONLY the last 2 quiet posts.
    const quietPage = await swarm.readBoard(coordinator, {
      channel: 'quiet',
      limit: 2,
    });
    expect(
      (quietPage.value['messages'] as Array<{ seq: number }>).map((m) => m.seq),
    ).toEqual(quietSeqs.slice(-2));

    // 3. Historical seqs lookup returns exact requested seqs in ascending order.
    const seqsPage = await swarm.readBoard(coordinator, {
      seqs: [quietSeqs[0]!, quietSeqs[2]!],
    });
    expect(
      (seqsPage.value['messages'] as Array<{ seq: number }>).map((m) => m.seq),
    ).toEqual([quietSeqs[0]!, quietSeqs[2]!]);

    // 4. Lagging worker doorbell stops early past 4,000 chars and sends unread-range hint.
    send.mockClear();
    await swarm.postMessage(coordinator, {
      text: '@reader catch up when ready',
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1].text).toContain(
      'Call read_board(since=1, channel="main") for the unread range.',
    );
    expect(swarm.store.currentState().members['reader']!.readSeq['main']).toBe(
      1,
    );
  });

  it('leaves untracked TeamMates (such as locked Workflow agents) untouched by Swarm hooks', async () => {
    const { swarm } = await createSwarm();
    const draft: TeammateLaunchDraft = {
      instructions: [],
      skillSources: [],
      mcpServers: [],
      suppressDefaultMemberChannel: false,
    };
    await swarm.handleTeammateIsolation(draft, 'workflow-step-1');
    await swarm.handleTeammateTools(draft, 'workflow-step-1');
    expect(draft.suppressDefaultMemberChannel).toBe(false);
    expect(draft.mcpServers).toEqual([]);
    expect(draft.instructions).toEqual([]);
  });

  it('emits board.posted and delivers doorbells once even when saveState fails after post_message appends to board.jsonl', async () => {
    const { swarm, send, emit } = await createSwarm();
    await swarm.addWorkers(coordinator, {
      name: 'alice',
      brief: 'Listen for alerts',
      agentRuntime: 'm1',
    });
    send.mockClear();
    emit.mockClear();

    const realSaveState = swarm.store.saveState.bind(swarm.store);
    let failFirstSave = true;
    const saveSpy = vi
      .spyOn(swarm.store, 'saveState')
      .mockImplementation(async () => {
        if (failFirstSave) {
          failFirstSave = false;
          throw new Error('ENOSPC writing swarm.json');
        }
        return realSaveState();
      });

    try {
      await expect(
        swarm.postMessage(coordinator, {
          text: '@alice urgent update after append',
        }),
      ).rejects.toThrow('ENOSPC writing swarm.json');

      const boardEvents = emit.mock.calls.filter(
        ([event]) => event.kind === 'board.posted',
      );
      expect(boardEvents).toHaveLength(1);
      expect(boardEvents[0]![0]).toMatchObject({
        kind: 'board.posted',
        entry: { seq: 2, text: '@alice urgent update after append' },
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![1].text).toContain(
        '@alice urgent update after append',
      );

      // Once storage recovers, retrying post_message commits a fresh seq cleanly.
      const retried = await swarm.postMessage(coordinator, {
        text: '@alice retry after recovery',
      });
      expect(retried['seq']).toBe(3);
      expect(retried['woke']).toEqual(['alice']);
    } finally {
      saveSpy.mockRestore();
    }
  });

  it('streams cold board.jsonl loads (>600 UTF-8 entries) with in-place EOF repair and exact O(1) indexes', async () => {
    const buildLongBoard = (totalEntries: number): SwarmBoardEntry[] => {
      const entries: SwarmBoardEntry[] = [];
      for (let i = 1; i <= totalEntries; i += 1) {
        const isDone = i === 100;
        const isStall = i === totalEntries;
        entries.push({
          seq: i,
          ts: 1_000 + i * 10,
          from: isStall
            ? 'watchdog'
            : isDone
              ? 'coordinator'
              : i % 2 === 0
                ? 'worker'
                : 'coordinator',
          channel: 'main',
          text: isDone
            ? '[done] round 1 complete 🎉'
            : isStall
              ? '[stall] @worker idle'
              : `Entry #${i} 多字节载荷 ${'🚀'.repeat(16)} ${'x'.repeat(60)}`,
          mentions: isStall ? ['worker'] : [],
          ...(isStall ? { kind: 'stall' as const } : {}),
        });
      }
      return entries;
    };

    const entries = buildLongBoard(620);
    const fullNdjson = entries.map((e) => JSON.stringify(e)).join('\n');
    expect(Buffer.byteLength(fullNdjson, 'utf8')).toBeGreaterThan(65_536);

    // Variant 1: missing trailing newline -> repaired in place via appendFile (same inode, +1 byte).
    const missingNlDir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-cold1-'));
    try {
      const boardPath = join(missingNlDir, 'board.jsonl');
      await writeFile(boardPath, fullNdjson, 'utf8');
      const before = await stat(boardPath);

      const store = new SwarmStore(missingNlDir);
      await store.withLock(async () => {
        expect(store.latestSeq()).toBe(620);
        expect(store.currentBoard()).toHaveLength(MAX_CACHED_BOARD_ENTRIES);
        expect(store.isBoardTruncated()).toBe(true);
        const epoch = store.currentWatchdogEpoch();
        expect(epoch.lastDoneSeq).toBe(100);
        expect(epoch.lastRealPost?.seq).toBe(619);
        expect(epoch.stallsAfterLastReal.map((s) => s.seq)).toEqual([620]);
        expect(store.lastPostForAuthor('coordinator')?.seq).toBe(619);
        expect(store.lastPostForAuthor('worker')?.seq).toBe(618);
      });

      const after = await stat(boardPath);
      expect(after.ino).toBe(before.ino);
      expect(after.size).toBe(before.size + 1);
      expect((await readFile(boardPath, 'utf8')).endsWith('\n')).toBe(true);
    } finally {
      await rm(missingNlDir, { recursive: true, force: true });
    }

    // Variant 2: truncated partial trailing line after multi-byte UTF-8 -> repaired in place via truncate (same inode).
    const truncatedDir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-cold2-'));
    try {
      const boardPath = join(truncatedDir, 'board.jsonl');
      const validPrefix = `${fullNdjson}\n`;
      const partialTail =
        '{"seq":621,"ts":9999,"from":"coordinator","text":"截断';
      await writeFile(boardPath, validPrefix + partialTail, 'utf8');
      const before = await stat(boardPath);

      const store = new SwarmStore(truncatedDir);
      await store.withLock(async () => {
        expect(store.latestSeq()).toBe(620);
        expect(store.currentBoard()).toHaveLength(MAX_CACHED_BOARD_ENTRIES);
        expect(store.currentWatchdogEpoch().lastRealPost?.seq).toBe(619);
      });

      const after = await stat(boardPath);
      expect(after.ino).toBe(before.ino);
      expect(after.size).toBe(Buffer.byteLength(validPrefix, 'utf8'));
    } finally {
      await rm(truncatedDir, { recursive: true, force: true });
    }
  });

  it('bounds watchdog scans on long quiet rounds (>600 entries) and performs zero board scans on consecutive ticks after alert', async () => {
    const swarm = new TeamSwarm({
      dispatcherId: 'd1',
      team: {
        id: 'team-wd-scale',
        name: 'team-wd-scale',
        workspace: '/repo',
        closed: new Promise(() => {}),
        leaderBusy: () => false,
        submitLeader: async () => ({ status: 'submitted' }),
        hooks: {} as Team['hooks'],
        members: {
          list: async () => [
            {
              name: 'swarm-worker-c',
              status: 'running',
              runtimeStatus: 'ready',
              busy: false,
              agentRuntime: 'm1',
              intent: 'Worker',
              workspacePath: '/repo',
              branch: null,
            },
          ],
          runtimes: async () => [{ id: 'm1' }],
          spawn: async (input) => {
            const concrete = 'swarm-worker-c';
            await input.onCreated?.(concrete);
            const draft: TeammateLaunchDraft = {
              instructions: [],
              skillSources: [],
              mcpServers: [],
              suppressDefaultMemberChannel: false,
            };
            await swarm.handleTeammateTools(draft, concrete);
            draft.onAccepted?.();
            return {
              status: 'submitted',
              member: {
                name: concrete,
                status: 'running',
                runtimeStatus: 'ready',
                busy: false,
                agentRuntime: 'm1',
                intent: input.intent,
                workspacePath: '/repo',
                branch: null,
              },
            };
          },
          send: async () => ({ status: 'submitted' }),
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
      config: {
        stallCheckIntervalMs: 1_000,
        stallIdleThresholdMs: 5_000,
        stallCooldownMs: 10_000,
      },
      logger: silentLog,
      emit: () => {},
    });
    await swarm.handleLeaderInput({
      origin: 'channel',
      text: 'swarm it',
      refreshLaunch: false,
    });
    await swarm.addWorkers(coordinator, {
      name: 'worker',
      brief: 'Long round',
      agentRuntime: 'm1',
    });

    // Append >600 real posts (evicting early entries out of the 512 tail) ending with an unanswered @worker mention.
    await swarm.store.withLock(async () => {
      for (let i = 0; i < MAX_CACHED_BOARD_ENTRIES + 100; i += 1) {
        await swarm.store.appendBoard({
          from: 'coordinator',
          channel: 'main',
          text: `Round activity ${i}`,
          mentions: [],
        });
      }
      await swarm.store.appendBoard({
        from: 'coordinator',
        channel: 'main',
        text: '@worker please reply',
        mentions: ['worker'],
      });
    });
    expect(swarm.store.isBoardTruncated()).toBe(true);

    const readAfterSpy = vi.spyOn(swarm.store, 'readEntriesAfter');
    const forEachSpy = vi.spyOn(swarm.store, 'forEachEntryAfter');
    const nowBase = Date.now() + 20_000;

    // 1. Pre-alert tick: uses streaming forEachEntryAfter, NEVER unbounded readEntriesAfter.
    expect(await swarm.watchdog.tick(nowBase)).toBe(true);
    expect(readAfterSpy).not.toHaveBeenCalled();
    expect(forEachSpy).toHaveBeenCalled();
    expect(swarm.store.currentWatchdogEpoch().stallsAfterLastReal).toHaveLength(
      1,
    );
    expect(
      swarm.store.currentWatchdogEpoch().stallsAfterLastReal[0]!.mentions,
    ).toEqual(['worker']);

    // 2. Consecutive ticks during cooldown: ZERO board scans (O(1) short-circuit).
    const firstStallTs =
      swarm.store.currentWatchdogEpoch().stallsAfterLastReal[0]!.ts;
    forEachSpy.mockClear();
    expect(await swarm.watchdog.tick(firstStallTs + 1_000)).toBe(false);
    expect(await swarm.watchdog.tick(firstStallTs + 2_000)).toBe(false);
    expect(forEachSpy).not.toHaveBeenCalled();
    expect(readAfterSpy).not.toHaveBeenCalled();

    // 3. Escalation tick after cooldown: ZERO board scans during evaluation (only doorbell delivery may scan if needed).
    expect(await swarm.watchdog.tick(firstStallTs + 15_000)).toBe(true);
    expect(swarm.store.currentWatchdogEpoch().stallsAfterLastReal).toHaveLength(
      2,
    );
    expect(readAfterSpy).not.toHaveBeenCalled();

    // 4. Consecutive ticks after escalation exhaustion: ZERO board scans.
    forEachSpy.mockClear();
    expect(await swarm.watchdog.tick(firstStallTs + 30_000)).toBe(false);
    expect(await swarm.watchdog.tick(firstStallTs + 60_000)).toBe(false);
    expect(forEachSpy).not.toHaveBeenCalled();
    expect(readAfterSpy).not.toHaveBeenCalled();
    swarm.stop();
  });

  it('logs unexpected shard errors with stack on partial-success addWorkers without logging domain refusals', async () => {
    const { swarm, spawn, logger } = await createSwarm();
    const defaultSpawn = spawn.getMockImplementation()!;
    const diskErr = Object.assign(new Error('EIO: disk read failed'), {
      code: 'EIO',
    });

    // Partial success with 1 unexpected error: returns { added, failed } AND logs logger.error with err object.
    spawn
      .mockImplementationOnce((input) => defaultSpawn(input))
      .mockRejectedValueOnce(diskErr);
    const partialUnexpected = await swarm.addWorkers(coordinator, {
      name: 'worker',
      brief: 'Two shards',
      agentRuntime: 'm1',
      tasks: ['Shard A', 'Shard B'],
    });
    expect(partialUnexpected).toMatchObject({
      added: [{ alias: 'worker-1' }],
      failed: [{ alias: 'worker-2', error: 'EIO: disk read failed' }],
    });
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: diskErr, alias: 'worker-2' }),
      expect.stringContaining('@worker-2'),
    );

    // Partial success with a SwarmDomainError refusal: does NOT call logger.error.
    logger.error.mockClear();
    spawn
      .mockImplementationOnce((input) => defaultSpawn(input))
      .mockRejectedValueOnce(new SwarmDomainError('expected domain refusal'));
    const partialDomain = await swarm.addWorkers(coordinator, {
      name: 'helper',
      brief: 'Two more shards',
      agentRuntime: 'm1',
      tasks: ['Slice 1', 'Slice 2'],
    });
    expect(partialDomain).toMatchObject({
      added: [{ alias: 'helper-1' }],
      failed: [{ alias: 'helper-2', error: 'expected domain refusal' }],
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('aborts commitWatchdogStallAlert without appending or emitting when stopped while queued or during async planning', async () => {
    // 1. Direct commitWatchdogStallAlert gate: stop flips while commit waits for store lock.
    const { swarm, emit } = await createSwarm();
    const lifecycle = { stopped: false };
    let holdEntered!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      holdEntered = resolve;
    });
    let releaseLock!: () => void;
    const lockGate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    const holder = swarm.store.withLock(async () => {
      holdEntered();
      await lockGate;
    });
    await lockHeld;

    const directCommit = commitWatchdogStallAlert(
      {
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
            spawn: async () => {
              throw new Error('unused');
            },
            send: async () => ({ status: 'submitted' }),
            close: async () => ({
              worktree: {
                path: '/repo',
                branch: null,
                cleanupState: 'not-managed',
              },
            }),
          },
        },
        store: swarm.store,
        roster: swarm.roster,
        logger: silentLog,
        lifecycle,
        emit,
      },
      () => ({
        targetAlias: 'coordinator',
        channel: 'main',
        text: '[stall] @coordinator should not commit after stop',
      }),
    );

    lifecycle.stopped = true;
    releaseLock();
    await holder;

    expect(await directCommit).toBe(false);
    expect(swarm.store.latestSeq()).toBe(0);
    expect(emit).not.toHaveBeenCalled();

    // 2. End-to-end TeamSwarm.watchdog.tick: swarm.stop() fires while planning streams board entries.
    await swarm.postMessage(coordinator, { text: 'Initial quiet post' });
    emit.mockClear();
    const seqBefore = swarm.store.latestSeq();
    const realForEach = swarm.store.forEachEntryAfter.bind(swarm.store);
    let streamCalls = 0;
    let enteredPlanStream!: () => void;
    const planStreamStarted = new Promise<void>((resolve) => {
      enteredPlanStream = resolve;
    });
    let releasePlanStream!: () => void;
    const planStreamGate = new Promise<void>((resolve) => {
      releasePlanStream = resolve;
    });

    const spy = vi
      .spyOn(swarm.store, 'forEachEntryAfter')
      .mockImplementation(async (afterSeq, visitor) => {
        streamCalls += 1;
        // Single planning stream pass (O(1) pre-check does not stream).
        if (streamCalls === 1) {
          enteredPlanStream();
          await planStreamGate;
        }
        return realForEach(afterSeq, visitor);
      });

    try {
      const tickPromise = swarm.watchdog.tick(
        Date.now() + DEFAULT_SWARM_CONFIG.stallIdleThresholdMs + 1_000,
      );
      await planStreamStarted;
      swarm.stop();
      releasePlanStream();

      expect(await tickPromise).toBe(false);
      expect(streamCalls).toBe(1);
      expect(swarm.store.latestSeq()).toBe(seqBefore);
      expect(emit).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('refreshes worker busyness outside store lock after async evaluation and aborts stall alert when a worker wakes mid-scan', async () => {
    let workerBusy = false;
    let insideStoreLock = false;
    const listCallsInsideLock: boolean[] = [];
    const emit = vi.fn();
    const swarm = new TeamSwarm({
      dispatcherId: 'd1',
      team: {
        id: 'team-wd-busy-race',
        name: 'team-wd-busy-race',
        workspace: '/repo',
        closed: new Promise(() => {}),
        leaderBusy: () => false,
        submitLeader: async () => ({ status: 'submitted' }),
        hooks: {} as Team['hooks'],
        members: {
          list: async () => {
            listCallsInsideLock.push(insideStoreLock);
            return [
              {
                name: 'swarm-worker-c',
                status: 'running',
                runtimeStatus: 'ready',
                busy: workerBusy,
                agentRuntime: 'm1',
                intent: 'Worker',
                workspacePath: '/repo',
                branch: null,
              },
            ];
          },
          runtimes: async () => [{ id: 'm1' }],
          spawn: async (input) => {
            const concrete = 'swarm-worker-c';
            await input.onCreated?.(concrete);
            const draft: TeammateLaunchDraft = {
              instructions: [],
              skillSources: [],
              mcpServers: [],
              suppressDefaultMemberChannel: false,
            };
            await swarm.handleTeammateTools(draft, concrete);
            draft.onAccepted?.();
            return {
              status: 'submitted',
              member: {
                name: concrete,
                status: 'running',
                runtimeStatus: 'ready',
                busy: false,
                agentRuntime: 'm1',
                intent: input.intent,
                workspacePath: '/repo',
                branch: null,
              },
            };
          },
          send: async () => ({ status: 'submitted' }),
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
      config: {
        stallCheckIntervalMs: 1_000,
        stallIdleThresholdMs: 5_000,
        stallCooldownMs: 10_000,
      },
      logger: silentLog,
      emit,
    });
    await swarm.handleLeaderInput({
      origin: 'channel',
      text: 'swarm it',
      refreshLaunch: false,
    });
    await swarm.addWorkers(coordinator, {
      name: 'worker',
      brief: 'Handle task',
      agentRuntime: 'm1',
    });
    await swarm.postMessage(coordinator, { text: '@worker follow up' });
    emit.mockClear();
    listCallsInsideLock.length = 0;
    const seqBefore = swarm.store.latestSeq();

    const realWithLock = swarm.store.withLock.bind(swarm.store);
    const lockSpy = vi
      .spyOn(swarm.store, 'withLock')
      .mockImplementation(async (fn) =>
        realWithLock(async () => {
          insideStoreLock = true;
          try {
            return await fn();
          } finally {
            insideStoreLock = false;
          }
        }),
      );

    const realForEach = swarm.store.forEachEntryAfter.bind(swarm.store);
    let enteredStream!: () => void;
    const streamStarted = new Promise<void>((resolve) => {
      enteredStream = resolve;
    });
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const streamSpy = vi
      .spyOn(swarm.store, 'forEachEntryAfter')
      .mockImplementation(async (afterSeq, visitor) => {
        enteredStream();
        await streamGate;
        return realForEach(afterSeq, visitor);
      });

    try {
      const tickPromise = swarm.watchdog.tick(Date.now() + 20_000);
      await streamStarted;
      // Ordinary worker wakes up and starts working while async planning is paused.
      workerBusy = true;
      releaseStream();

      expect(await tickPromise).toBe(false);
      expect(swarm.store.latestSeq()).toBe(seqBefore);
      expect(emit).not.toHaveBeenCalled();
      // Both initial snapshot and post-plan refresh ran strictly OUTSIDE store.withLock.
      expect(listCallsInsideLock).toEqual([false, false]);
    } finally {
      streamSpy.mockRestore();
      lockSpy.mockRestore();
      swarm.stop();
    }
  });

  it('aborts watchdog stall commit via stateVersion when channel archive or read_board mutates swarm.json during Step 4 refresh without changing headSeq', async () => {
    const setupWatchdogSwarm = async (stateDir: string) => {
      const emit = vi.fn();
      let listCallCount = 0;
      let onSecondListCall: (() => Promise<void>) | null = null;
      const swarm = new TeamSwarm({
        dispatcherId: 'd1',
        team: {
          id: 'team-wd-state-version',
          name: 'team-wd-state-version',
          workspace: '/repo',
          closed: new Promise(() => {}),
          leaderBusy: () => false,
          submitLeader: async () => ({ status: 'submitted' }),
          hooks: {} as Team['hooks'],
          members: {
            list: async () => {
              listCallCount += 1;
              if (listCallCount === 2 && onSecondListCall !== null) {
                await onSecondListCall();
              }
              return [
                {
                  name: 'swarm-alice-c',
                  status: 'running',
                  runtimeStatus: 'ready',
                  busy: false,
                  agentRuntime: 'm1',
                  intent: 'Worker',
                  workspacePath: '/repo',
                  branch: null,
                },
              ];
            },
            runtimes: async () => [{ id: 'm1' }],
            spawn: async (input) => {
              const concrete = 'swarm-alice-c';
              await input.onCreated?.(concrete);
              const draft: TeammateLaunchDraft = {
                instructions: [],
                skillSources: [],
                mcpServers: [],
                suppressDefaultMemberChannel: false,
              };
              await swarm.handleTeammateTools(draft, concrete);
              draft.onAccepted?.();
              return {
                status: 'submitted',
                member: {
                  name: concrete,
                  status: 'running',
                  runtimeStatus: 'ready',
                  busy: false,
                  agentRuntime: 'm1',
                  intent: input.intent,
                  workspacePath: '/repo',
                  branch: null,
                },
              };
            },
            send: async () => ({ status: 'submitted' }),
            close: async () => ({
              worktree: {
                path: '/repo',
                branch: null,
                cleanupState: 'not-managed',
              },
            }),
          },
        },
        stateDir,
        skillsDir: stateDir,
        config: {
          stallCheckIntervalMs: 1_000,
          stallIdleThresholdMs: 5_000,
          stallCooldownMs: 10_000,
        },
        logger: silentLog,
        emit,
      });
      await swarm.handleLeaderInput({
        origin: 'channel',
        text: 'swarm it',
        refreshLaunch: false,
      });
      await swarm.manageChannel(coordinator, {
        op: 'create',
        channel: 'topic',
      });
      await swarm.addWorkers(coordinator, {
        name: 'alice',
        brief: 'Watch #topic',
        channels: ['topic'],
        agentRuntime: 'm1',
      });
      await swarm.postMessage(coordinator, {
        channel: 'topic',
        text: 'Plain topic update for alice',
      });
      emit.mockClear();
      listCallCount = 0;
      return {
        swarm,
        emit,
        setOnSecondListCall(fn: () => Promise<void>) {
          onSecondListCall = fn;
        },
      };
    };

    // (a) Coordinator archives #topic while Step 4 awaits listCoreMembers() ->
    // headSeq is unchanged, stateVersion bumped -> Step 5 aborts (zero stall in #topic or #main).
    const archiveDir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-sv1-'));
    try {
      const { swarm, emit, setOnSecondListCall } =
        await setupWatchdogSwarm(archiveDir);
      const seqBefore = swarm.store.latestSeq();
      setOnSecondListCall(async () => {
        await swarm.manageChannel(coordinator, {
          op: 'archive',
          channel: 'topic',
        });
      });

      expect(await swarm.watchdog.tick(Date.now() + 20_000)).toBe(false);
      expect(swarm.store.latestSeq()).toBe(seqBefore);
      expect(emit).not.toHaveBeenCalled();
      swarm.stop();
    } finally {
      await rm(archiveDir, { recursive: true, force: true });
    }

    // (b) Worker @alice calls read_board (advancing readSeq without bumping headSeq) while Step 4 awaits ->
    // stateVersion bumped -> Step 5 aborts (zero stale unread-post alert).
    const readDir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-sv2-'));
    try {
      const { swarm, emit, setOnSecondListCall } =
        await setupWatchdogSwarm(readDir);
      const seqBefore = swarm.store.latestSeq();
      const aliceCaller = {
        role: 'worker' as const,
        alias: 'alice',
        concreteName: swarm.store.currentState().members['alice']!.concreteName,
      };
      setOnSecondListCall(async () => {
        await swarm.readBoard(aliceCaller, { channel: 'topic' });
      });

      expect(await swarm.watchdog.tick(Date.now() + 20_000)).toBe(false);
      expect(swarm.store.latestSeq()).toBe(seqBefore);
      expect(emit).not.toHaveBeenCalled();
      swarm.stop();
    } finally {
      await rm(readDir, { recursive: true, force: true });
    }
  });
});
