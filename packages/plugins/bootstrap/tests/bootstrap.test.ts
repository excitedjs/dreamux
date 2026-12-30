/**
 * The bootstrap plugin against stand-in Dispatcher and Team objects that carry
 * real tapable hooks, the way core hands them to a plugin.
 */
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  Dispatcher,
  DreamuxLogger,
  LaunchDraft,
  ServerHost,
  Team,
  TeamCreateParams,
  TeamLeaderInputContext,
  TeamLeaderLaunchDraft,
  TeammateLaunchDraft,
} from '@excitedjs/dreamux-types';
import {
  AsyncSeriesHook,
  AsyncSeriesWaterfallHook,
  HookMap,
  SyncHook,
} from 'tapable';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import createBootstrapPlugin from '../src/index.js';
import { BOOTSTRAP_GUIDE, renderMemory, renderProfile } from '../src/guide.js';

const silentLog = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
} as unknown as DreamuxLogger;

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'dreamux-bootstrap-'));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

function fakeDispatcher(dispatcherCwd: string): Dispatcher {
  return {
    id: 'flow',
    cwd: dispatcherCwd,
    hooks: Object.freeze({
      launch: new AsyncSeriesHook<[LaunchDraft]>(['draft']),
      teammateLaunch: new AsyncSeriesHook<
        [TeammateLaunchDraft, Readonly<{ teamId: string | null; name: string }>]
      >(['draft', 'scope']),
      createTeam: new AsyncSeriesWaterfallHook<[TeamCreateParams]>(['params']),
      team: new SyncHook<[Team, { readonly origin: 'create' | 'rebuild' }]>([
        'team',
        'ctx',
      ]),
      stop: new SyncHook<[]>([]),
    }),
  };
}

function fakeTeam(): Team {
  return {
    id: 'alpha',
    name: 'alpha',
    workspace: join(cwd, 'alpha'),
    closed: new Promise<void>(() => {}),
    members: {
      list: async () => [],
      runtimes: async () => [],
      spawn: async () => {
        throw new Error('not implemented');
      },
      send: async () => {
        throw new Error('not implemented');
      },
      close: async () => ({
        worktree: {
          path: join(cwd, 'alpha'),
          branch: null,
          cleanupState: 'not-managed',
        },
      }),
    },
    leaderBusy: () => false,
    submitLeader: async () => ({ status: 'stopped' }),
    hooks: Object.freeze({
      leaderLaunch: new AsyncSeriesHook<[TeamLeaderLaunchDraft]>(['draft']),
      leaderInput: new AsyncSeriesHook<[TeamLeaderInputContext]>(['ctx']),
    }),
  };
}

/** Run the plugin's `server` and announce `dispatcher` to it. */
function announce(dispatcher: Dispatcher): void {
  const dispatcherHook = new SyncHook<[Dispatcher]>(['dispatcher']);
  const host: ServerHost = {
    config: undefined,
    stateDir: join(cwd, 'state'),
    logger: silentLog,
    hooks: Object.freeze({
      dispatcher: dispatcherHook,
      plugin: new HookMap(
        () => new SyncHook<[unknown]>(['api']),
      ) as unknown as ServerHost['hooks']['plugin'],
    }),
  };
  createBootstrapPlugin().server?.(host);
  dispatcherHook.call(dispatcher);
}

async function launch(
  hook: AsyncSeriesHook<[LaunchDraft]>,
): Promise<LaunchDraft> {
  const draft: LaunchDraft = {
    instructions: [],
    skillSources: [],
    mcpServers: [],
  };
  await hook.promise(draft);
  return draft;
}

async function launchLeader(
  hook: AsyncSeriesHook<[TeamLeaderLaunchDraft]>,
): Promise<TeamLeaderLaunchDraft> {
  const draft: TeamLeaderLaunchDraft = {
    leaderName: 'alpha-leader',
    instructions: [],
    skillSources: [],
    mcpServers: [],
  };
  await hook.promise(draft);
  return draft;
}

async function writeProfile(files: {
  identity?: string;
  user?: string;
  memory?: string;
}): Promise<void> {
  const dir = join(cwd, '.workspace');
  await mkdir(dir, { recursive: true });
  if (files.identity !== undefined)
    await writeFile(join(dir, 'identity.md'), files.identity);
  if (files.user !== undefined)
    await writeFile(join(dir, 'user.md'), files.user);
  if (files.memory !== undefined)
    await writeFile(join(dir, 'memory.md'), files.memory);
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

describe('bootstrap plugin', () => {
  it('writes the guide and gives it to the Dispatcher while a profile file is missing', async () => {
    await writeProfile({ identity: 'I am the assistant.' });
    const dispatcher = fakeDispatcher(cwd);
    announce(dispatcher);

    const draft = await launch(dispatcher.hooks.launch);

    expect(draft.instructions).toEqual([
      BOOTSTRAP_GUIDE,
      renderMemory(join(cwd, '.workspace'), null),
    ]);
    expect(draft.instructions[1]).toContain('# Personal Memory');
    expect(draft.instructions[1]).not.toContain('## memory.md');
    expect(
      await readFile(join(cwd, '.workspace', 'bootstrap.md'), 'utf8'),
    ).toBe(BOOTSTRAP_GUIDE);
  });

  it('writes the guide and gives it to the Dispatcher while the other profile file is missing', async () => {
    await writeProfile({ user: 'The user ships things.' });
    const dispatcher = fakeDispatcher(cwd);
    announce(dispatcher);

    const draft = await launch(dispatcher.hooks.launch);

    expect(draft.instructions).toEqual([
      BOOTSTRAP_GUIDE,
      renderMemory(join(cwd, '.workspace'), null),
    ]);
    expect(
      await readFile(join(cwd, '.workspace', 'bootstrap.md'), 'utf8'),
    ).toBe(BOOTSTRAP_GUIDE);
  });

  it('creates .workspace when nothing created it yet', async () => {
    const dispatcher = fakeDispatcher(cwd);
    announce(dispatcher);

    const draft = await launch(dispatcher.hooks.launch);

    expect(await exists(join(cwd, '.workspace', 'bootstrap.md'))).toBe(true);
    expect(draft.instructions).toEqual([
      BOOTSTRAP_GUIDE,
      renderMemory(join(cwd, '.workspace'), null),
    ]);
    expect(
      await readFile(join(cwd, '.workspace', 'bootstrap.md'), 'utf8'),
    ).toBe(BOOTSTRAP_GUIDE);
  });

  it('removes the guide and injects both files once both exist', async () => {
    await writeProfile({
      identity: 'I am the assistant.',
      user: 'The user ships things.',
    });
    await writeFile(join(cwd, '.workspace', 'bootstrap.md'), BOOTSTRAP_GUIDE);
    const dispatcher = fakeDispatcher(cwd);
    announce(dispatcher);

    const draft = await launch(dispatcher.hooks.launch);

    expect(await exists(join(cwd, '.workspace', 'bootstrap.md'))).toBe(false);
    expect(draft.instructions).toHaveLength(1);
    expect(draft.instructions[0]).toContain('I am the assistant.');
    expect(draft.instructions[0]).toContain('The user ships things.');
    expect(draft.instructions[0]).not.toContain(BOOTSTRAP_GUIDE);
  });

  it('injects both files without ever writing bootstrap.md when both existed from the start', async () => {
    // The operator hand-writes both profile files before the Dispatcher's
    // first-ever launch: bootstrap.md was never created, so the rm(force)
    // no-op path (not the "remove an existing guide" path) is what runs.
    await writeProfile({
      identity: 'I am the assistant.',
      user: 'The user ships things.',
    });
    const dispatcher = fakeDispatcher(cwd);
    announce(dispatcher);

    const draft = await launch(dispatcher.hooks.launch);

    expect(await exists(join(cwd, '.workspace', 'bootstrap.md'))).toBe(false);
    expect(draft.instructions).toEqual([
      renderProfile(join(cwd, '.workspace'), {
        identity: 'I am the assistant.',
        user: 'The user ships things.',
      }),
    ]);
  });

  it('rejects the Dispatcher launch hook when a profile file read fails for a reason other than ENOENT', async () => {
    // Replace identity.md with a directory of that name so readFile fails
    // with EISDIR, not ENOENT: the non-ENOENT branch that propagates.
    await mkdir(join(cwd, '.workspace', 'identity.md'), { recursive: true });
    const dispatcher = fakeDispatcher(cwd);
    announce(dispatcher);
    const draft: LaunchDraft = {
      instructions: [],
      skillSources: [],
      mcpServers: [],
    };

    await expect(dispatcher.hooks.launch.promise(draft)).rejects.toThrow();

    // The throw happens inside readProfile, before either write branch runs.
    expect(draft.instructions).toEqual([]);
    expect(await exists(join(cwd, '.workspace', 'bootstrap.md'))).toBe(false);
  });

  it('rejects the Dispatcher launch hook when memory.md read fails for a reason other than ENOENT', async () => {
    await writeProfile({
      identity: 'I am the assistant.',
      user: 'The user ships things.',
    });
    await mkdir(join(cwd, '.workspace', 'memory.md'), { recursive: true });
    const dispatcher = fakeDispatcher(cwd);
    announce(dispatcher);
    const draft: LaunchDraft = {
      instructions: [],
      skillSources: [],
      mcpServers: [],
    };

    await expect(dispatcher.hooks.launch.promise(draft)).rejects.toThrow();

    expect(draft.instructions).toEqual([]);
  });

  it('gives TeamLeaders nothing even when identity.md, user.md, and memory.md all exist', async () => {
    await writeProfile({
      identity: 'I am the assistant.',
      user: 'The user ships things.',
      memory: 'Remember quarterly planning.',
    });
    const dispatcher = fakeDispatcher(cwd);
    announce(dispatcher);
    const team = fakeTeam();
    dispatcher.hooks.team.call(team, { origin: 'create' });

    const draft = await launchLeader(team.hooks.leaderLaunch);

    expect(draft.instructions).toEqual([]);
    expect(await exists(join(cwd, '.workspace', 'bootstrap.md'))).toBe(false);
  });

  it('injects non-empty memory.md alongside the complete profile, and omits the memory section body when memory.md is absent or blank', async () => {
    await writeProfile({
      identity: 'I am the assistant.',
      user: 'The user ships things.',
      memory: '  Prefer brief morning digests.\n',
    });
    const dispatcher = fakeDispatcher(cwd);
    announce(dispatcher);

    const withMemory = await launch(dispatcher.hooks.launch);
    expect(withMemory.instructions).toEqual([
      renderProfile(join(cwd, '.workspace'), {
        identity: 'I am the assistant.',
        user: 'The user ships things.',
        memory: '  Prefer brief morning digests.\n',
      }),
    ]);
    expect(withMemory.instructions[0]).toContain('## memory.md');
    expect(withMemory.instructions[0]).toContain(
      'Prefer brief morning digests.',
    );

    await writeProfile({ memory: '   \n\t  ' });
    const withBlankMemory = await launch(dispatcher.hooks.launch);
    expect(withBlankMemory.instructions[0]).toContain('# Personal Memory');
    expect(withBlankMemory.instructions[0]).not.toContain('## memory.md');
  });

  it('injects non-empty memory.md alongside the onboarding guide when a profile file is missing', async () => {
    await writeProfile({
      identity: 'I am the assistant.',
      memory: 'Keep release checklists concise.',
    });
    const dispatcher = fakeDispatcher(cwd);
    announce(dispatcher);

    const draft = await launch(dispatcher.hooks.launch);

    expect(await exists(join(cwd, '.workspace', 'bootstrap.md'))).toBe(true);
    expect(draft.instructions).toEqual([
      BOOTSTRAP_GUIDE,
      renderMemory(join(cwd, '.workspace'), 'Keep release checklists concise.'),
    ]);
  });

  it('re-reads the profile files fresh on every launch call, with no in-memory caching', async () => {
    const dispatcher = fakeDispatcher(cwd);
    announce(dispatcher);

    const first = await launch(dispatcher.hooks.launch);
    expect(first.instructions).toEqual([
      BOOTSTRAP_GUIDE,
      renderMemory(join(cwd, '.workspace'), null),
    ]);
    expect(await exists(join(cwd, '.workspace', 'bootstrap.md'))).toBe(true);

    await writeProfile({
      identity: 'I am the assistant.',
      user: 'The user ships things.',
    });
    const second = await launch(dispatcher.hooks.launch);

    expect(second.instructions).toEqual([
      renderProfile(join(cwd, '.workspace'), {
        identity: 'I am the assistant.',
        user: 'The user ships things.',
      }),
    ]);
    expect(await exists(join(cwd, '.workspace', 'bootstrap.md'))).toBe(false);
  });

  it('returns a plugin object with only a name and a server hook: no contribute, config, or api', () => {
    const plugin = createBootstrapPlugin();

    expect(plugin.name).toBe('bootstrap');
    expect(plugin.contribute).toBeUndefined();
    expect(plugin.config).toBeUndefined();
    expect(plugin.api).toBeUndefined();
    expect(typeof plugin.server).toBe('function');
  });
});

describe('renderProfile', () => {
  it('renders the exact pinned shape, trimming each field', () => {
    const dir = join('some', 'dir');

    const rendered = renderProfile(dir, {
      identity: ' padded \n',
      user: '\nother\n ',
      memory: ' note \n',
    });

    expect(rendered).toBe(
      [
        '# Profile',
        '',
        `These files come from ${dir}. \`identity.md\` describes who you are; \`user.md\` describes the user you work for.`,
        '',
        '## identity.md',
        '',
        'padded',
        '',
        '## user.md',
        '',
        'other',
        '',
        renderMemory(dir, ' note \n'),
      ].join('\n'),
    );
  });
});
