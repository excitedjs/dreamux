import { execFile } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { LegacyStateError } from '../src/platform/errors.js';
import { TeammateCollection } from '../src/service/agent/index.js';
import { AgentIdentityStore } from '../src/service/agent/store.js';
import type { TeammateOps } from '../src/service/agent/types.js';
import { reuseCwdWorktree } from '../src/service/worktree/manager.js';
import { createTeamMateMcpDelegate } from '../src/service/agent/mcp.js';
import { validateMcpToolCatalog } from '../src/service/mcp/catalog.js';
import { dispatcherFixture, teamRequest } from './helpers/real-dispatcher.js';
afterEach(() => vi.restoreAllMocks());

async function membersFixture() {
  const f = await dispatcherFixture();
  const created = await f.teams.createFromRequest(teamRequest());
  const team = await f.teams.open(created.team_name);
  const members = team.teammates;
  if (!(members instanceof TeammateCollection))
    throw new Error('expected real member owner');
  const identityPath = (name: string) =>
    join(f.teamRoot, created.team_name, 'teammate', name, 'identity.json');
  const read = async (name: string) =>
    JSON.parse(await readFile(identityPath(name), 'utf8'));
  async function seed(
    name: string,
    status: 'running' | 'degraded' | 'closed' = 'running',
  ) {
    const store = new AgentIdentityStore({
      dir: join(f.teamRoot, created.team_name, 'teammate', name),
      dispatcherId: 'test',
      expectedName: name,
      log: f.log,
    });
    await store.create({
      name,
      teamId: created.team_name,
      agentRuntime: 'controlled',
      sourceCwd: f.host.cwd,
      sourceRepo: null,
      cwd: f.host.cwd,
      runtimeCwd: f.host.cwd,
      worktree: reuseCwdWorktree(f.host.cwd),
      status,
    });
    if (status === 'closed')
      await store.update({
        status: 'closed',
        closedAt: 1234,
        closeNote: 'already closed',
      });
    return store;
  }
  return { ...f, team, members, identityPath, read, seed };
}

describe('Team member destruction through the current collection owner', () => {
  it('closes every held member through its own AgentService and stops the actual runtime', async () => {
    const f = await membersFixture();
    const spawned = await f.members.spawn({
      name: 'held',
      prompt: 'Work',
      intent: 'Test close ownership',
    });
    const held = f.members.materializedEntities();
    expect(held).toHaveLength(1);
    const close = vi.spyOn(held[0]!, 'close');
    const stop = vi.spyOn(f.provider.runtimes[0]!.runtime, 'stop');
    await f.members.closeAll('Team dissolved');
    await f.members.reclaimWorktrees(false);
    expect(close).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledWith({ note: 'Team dissolved' });
    expect(stop).toHaveBeenCalledOnce();
    expect((await f.read(spawned.teammate.name)).status).toBe('closed');
    expect(f.members.materializedEntities()).toEqual([]);
  });

  it('closes cold open member identities without constructing services, launching hooks or starting runtimes', async () => {
    const f = await membersFixture();
    await f.seed('cold-one');
    await f.seed('cold-two', 'degraded');
    const launch = vi.fn();
    f.host.hooks.teammateLaunch.tap('observe-unbuilt', launch);
    await f.members.closeAll('Team dissolved');
    await f.members.reclaimWorktrees(false);
    for (const name of ['cold-one', 'cold-two']) {
      expect(await f.read(name)).toMatchObject({
        status: 'closed',
        close_note: 'Team dissolved',
        closed_at: expect.any(Number),
      });
    }
    expect(f.members.materializedEntities()).toEqual([]);
    expect(f.provider.runtimes).toHaveLength(0);
    expect(launch).not.toHaveBeenCalled();
  });

  it('leaves an already-closed member identity byte-for-byte unchanged', async () => {
    const f = await membersFixture();
    await f.seed('already-closed', 'closed');
    const before = await readFile(f.identityPath('already-closed'), 'utf8');
    await f.members.closeAll('New note must not replace old note');
    await f.members.reclaimWorktrees(false);
    expect(await readFile(f.identityPath('already-closed'), 'utf8')).toBe(
      before,
    );
    expect(f.provider.runtimes).toHaveLength(0);
  });

  it('never record-closes a held member whose runtime stop fails and still closes cold members', async () => {
    const f = await membersFixture();
    f.provider.planNext({ stopFailures: [new Error('runtime stop failed')] });
    const held = await f.members.spawn({
      name: 'held-fails',
      prompt: 'Work',
      intent: 'Stop failure ownership',
    });
    await f.seed('cold-survivor');
    await expect(f.members.closeAll('Team dissolved')).rejects.toThrow(
      'runtime stop failed',
    );
    await f.members.reclaimWorktrees(false);
    expect((await f.read(held.teammate.name)).status).not.toBe('closed');
    expect((await f.read('cold-survivor')).status).toBe('closed');
  });

  it('reports an unreadable identity without stranding later members or their checkouts', async () => {
    const f = await membersFixture();
    const cwd = f.host.cwd;
    const git = (...args: string[]) =>
      promisify(execFile)('git', args, { cwd });
    await git('init', '-q');
    await git('config', 'user.email', 'test@example.com');
    await git('config', 'user.name', 'Test');
    await git('commit', '--allow-empty', '-qm', 'initial');
    const { teammate } = await f.members.spawn({
      name: 'retained',
      prompt: 'Work',
      intent: 'Test member cleanup',
      cwd,
      worktree: { mode: 'managed' },
    });
    const dirty = join(teammate.repo.path, 'dirty');
    await writeFile(dirty, 'uncommitted');
    await f.seed('a-broken');
    await f.seed('cold-survivor');
    // This shape makes the real loader throw instead of skipping the file.
    await writeFile(
      f.identityPath('a-broken'),
      JSON.stringify({ provider_ref: 'builtin:controlled' }),
    );
    // An inert directory without identity.json (such as legacy turn.jsonl
    // residue) is not a member and must never block assessment or teardown.
    const residueDir = join(
      f.teamRoot,
      f.team.id,
      'teammate',
      'a-inert-residue',
    );
    await mkdir(residueDir, { recursive: true });
    await writeFile(join(residueDir, 'turn.jsonl'), '{}\n');

    await expect(f.members.assessWorktrees()).rejects.toBeInstanceOf(
      LegacyStateError,
    );
    await expect(f.members.closeAll('Team dissolved')).rejects.toBeInstanceOf(
      LegacyStateError,
    );
    expect((await f.read('cold-survivor')).status).toBe('closed');
    expect(await f.read(teammate.name)).toMatchObject({
      status: 'closed',
      worktree: { cleanup_state: 'retained-dirty' },
    });
    expect(await readFile(dirty, 'utf8')).toBe('uncommitted');
    await expect(f.members.reclaimWorktrees(true)).rejects.toBeInstanceOf(
      LegacyStateError,
    );
    expect((await f.read(teammate.name)).worktree.cleanup_state).toBe(
      'deleted',
    );
    await expect(access(teammate.repo.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const { stdout } = await git('worktree', 'list', '--porcelain');
    expect(stdout).not.toContain(`branch refs/heads/${teammate.repo.branch}`);

    // Once the legacy file is removed, inert directories without identity.json
    // neither block precheck nor throw not-found during closeAll or reclaim.
    await writeFile(f.identityPath('a-broken'), '{ malformed residue');
    await expect(f.members.assessWorktrees()).resolves.toEqual([]);
    await expect(f.members.closeAll('Team dissolved')).resolves.toBeUndefined();
    await expect(f.members.reclaimWorktrees(false)).resolves.toBeUndefined();
  });

  it('refuses bulk destruction of a dispatcher-scoped member collection', async () => {
    const f = await dispatcherFixture();
    const members = f.host.teammates;
    if (!(members instanceof TeammateCollection))
      throw new Error('expected concrete dispatcher members');
    await expect(members.closeAll('Forbidden bulk close')).rejects.toThrow(
      'bulk member dissolve is a Team capability',
    );
    await expect(members.reclaimWorktrees(true)).rejects.toThrow(
      'bulk member dissolve is a Team capability',
    );
    expect(f.provider.runtimes).toHaveLength(0);
  });

  it('exposes no bulk-dissolve verb through the dispatcher TeamMate operations contract', async () => {
    expectTypeOf<
      Extract<
        keyof TeammateOps,
        | 'destroy'
        | 'closeAll'
        | 'reclaimWorktrees'
        | 'closeAllForDissolve'
        | 'stopAllForDissolve'
      >
    >().toEqualTypeOf<never>();
    const f = await dispatcherFixture();
    const catalog = validateMcpToolCatalog(
      createTeamMateMcpDelegate({
        kind: 'dispatcher',
        dispatcher: f.host,
      }).describe().tools,
      'teammate',
    );
    expect(catalog.map((tool) => tool.name)).toEqual([
      'spawn',
      'send',
      'close',
      'history',
      'list',
      'status',
      'last',
      'get_capabilities',
      'workflow_run',
      'workflow_status',
      'workflow_stop',
      'workflow_list',
    ]);
  });
});
