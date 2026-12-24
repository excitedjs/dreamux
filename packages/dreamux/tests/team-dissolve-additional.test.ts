import { execFile } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { teamCreatePayloadHash } from '../src/service/team/create-request.js';
import { createLeaderTeamMcpDelegate } from '../src/service/team/leader-mcp.js';
import { createTeamMcpDelegate } from '../src/service/team/mcp.js';
import type { TeamRecord } from '../src/service/team/types.js';
import { dispatcherFixture, teamRequest } from './helpers/real-dispatcher.js';
import { deferred } from './helpers/controlled-runtime-provider.js';
import { WorktreeManager } from '../src/service/worktree/manager.js';

type Fixture = Awaited<ReturnType<typeof dispatcherFixture>>;
const execFileAsync = promisify(execFile);
async function git(cwd: string, args: string[]) {
  return (await execFileAsync('git', args, { cwd })).stdout;
}
async function managedTeam(fixture: Fixture, prompt?: string) {
  const repo = join(fixture.host.cwd, 'source-repo');
  await mkdir(repo);
  await git(repo, ['init', '-q']);
  // Keep this fixture's LF content stable regardless of the machine's Git defaults.
  await git(repo, ['config', 'core.autocrlf', 'false']);
  await git(repo, ['config', 'user.name', 'Test']);
  await git(repo, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(repo, 'tracked.txt'), 'initial\n');
  await git(repo, ['add', 'tracked.txt']);
  await git(repo, ['commit', '-q', '-m', 'initial']);
  const request = teamRequest('managed-dissolve', prompt);
  const command = {
    ...request.command,
    repo: {
      mode: 'managed' as const,
      path: repo,
      cleanup: 'delete-on-close' as const,
    },
  };
  const created = await fixture.teams.createFromRequest({
    ...request,
    command,
    payloadHash: teamCreatePayloadHash(command),
  });
  return {
    created,
    repo,
    service: await fixture.teams.open(created.team_name),
  };
}
async function diskRecord(fixture: Fixture, name: string) {
  return JSON.parse(
    await readFile(join(fixture.teamRoot, name, 'record.json'), 'utf8'),
  ) as TeamRecord;
}

async function waitForReclaim(fixture: Fixture, name: string) {
  await expect
    .poll(() => diskRecord(fixture, name), { timeout: 10_000 })
    .toMatchObject({
      status: 'closed',
      worktree: { cleanup_state: 'deleted' },
      worktree_cleanup_force: false,
    });
}

describe('Team dissolve through actual owners and Git worktrees', () => {
  it('Team members borrow the managed checkout as reuse-cwd keep and cannot reclaim it on member close', async () => {
    const fixture = await dispatcherFixture();
    const { created, service } = await managedTeam(fixture);
    const spawned = await service.teammates.spawn({
      name: 'borrower',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Work',
    });
    const path = join(
      fixture.teamRoot,
      created.team_name,
      'teammate',
      spawned.teammate.name,
      'identity.json',
    );
    const identity = JSON.parse(await readFile(path, 'utf8')) as {
      worktree: Record<string, unknown>;
    };
    expect(identity.worktree).toEqual({
      mode: 'reuse-cwd',
      slug: null,
      path: created.runtime_cwd,
      branch: null,
      base_ref: null,
      cleanup: 'keep',
      cleanup_state: 'not-managed',
      cleanup_error: null,
    });
    await service.teammates.close({
      name: spawned.teammate.name,
      note: 'Member finished',
    });
    expect(await access(created.runtime_cwd)).toBeUndefined();
    expect(
      await readFile(join(created.runtime_cwd, 'tracked.txt'), 'utf8'),
    ).toBe('initial\n');
  });

  it('dispatcher-scoped TeamMates own and reclaim their separately managed checkout', async () => {
    const fixture = await dispatcherFixture();
    await fixture.host.start();
    const { created, repo } = await managedTeam(fixture);
    const spawned = await fixture.host.teammates.spawn({
      name: 'standalone',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Work',
      cwd: repo,
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    expect(spawned.teammate.repo.mode).toBe('managed');
    expect(spawned.teammate.repo.cleanup).toBe('delete-on-close');
    expect(spawned.teammate.repo.path).not.toBe(created.runtime_cwd);
    await fixture.host.teammates.close({
      name: spawned.teammate.name,
      note: 'Finished',
    });
    await expect(access(spawned.teammate.repo.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await access(created.runtime_cwd)).toBeUndefined();
  });

  it('forced dissolve returns acceptance while its worktree assessment is still pending', async () => {
    const fixture = await dispatcherFixture();
    const created = await fixture.teams.createFromRequest(
      teamRequest('assessment-receipt'),
    );
    const service = await fixture.teams.open(created.team_name);
    const assessment = deferred<void>();
    fixture.releases.push(() => assessment.resolve());
    const original = WorktreeManager.prototype.assessCleanup;
    const spy = vi
      .spyOn(WorktreeManager.prototype, 'assessCleanup')
      .mockImplementation(async function (this: WorktreeManager, identity) {
        await assessment.promise;
        return original.call(this, identity);
      });
    try {
      expect(
        await service.dissolve({
          note: 'Asynchronous assessment',
          force: true,
        }),
      ).toEqual({
        accepted: true,
        team_name: created.team_name,
        status: 'submitted',
      });
      expect((await diskRecord(fixture, created.team_name)).status).toBe(
        'running',
      );
      assessment.resolve();
      await service.closed;
    } finally {
      assessment.resolve();
      spy.mockRestore();
    }
  });

  it(
    'returns the accepted dissolve receipt when a dirty precheck finishes late',
    { timeout: 30_000 },
    async () => {
      const fixture = await dispatcherFixture();
      const { service } = await managedTeam(fixture);
      await writeFile(join(service.workspace, 'dirty.txt'), 'unfinished');
      const assessed = deferred<string>();
      const release = deferred<void>();
      fixture.releases.push(() => release.resolve());
      const assess = WorktreeManager.prototype.assessCleanup;
      const spy = vi
        .spyOn(WorktreeManager.prototype, 'assessCleanup')
        .mockImplementationOnce(async function (this: WorktreeManager, owner) {
          const result = await assess.call(this, owner);
          assessed.resolve(result.status);
          await release.promise;
          return result;
        });
      try {
        const pending = service.dissolve({ note: 'Check first', force: false });
        expect(await assessed.promise).toBe('blocked');
        const receipt = await service.dissolve({
          note: 'Discard',
          force: true,
        });
        release.resolve();
        await expect(pending).resolves.toEqual(receipt);
        await waitForReclaim(fixture, service.id);
        expect((await diskRecord(fixture, service.id)).close_note).toBe(
          'Discard',
        );
      } finally {
        release.resolve();
        spy.mockRestore();
      }
    },
  );

  it(
    'keeps a dirty member checkout until the leader finishes stopping, then force-reclaims both checkouts',
    { timeout: 30_000 },
    async () => {
      const fixture = await dispatcherFixture();
      const allowStop = deferred<void>();
      fixture.releases.push(() => allowStop.resolve());
      fixture.provider.planNext({ stopBarrier: allowStop.promise });
      const { service } = await managedTeam(fixture, 'Start');
      const { teammate } = await service.teammates.spawn({
        name: 'worker',
        agentRuntime: 'controlled',
        intent: 'Work',
        prompt: 'Work',
        worktree: { mode: 'managed' },
      });
      const dirty = join(teammate.repo.path, 'unfinished.txt');
      await writeFile(dirty, 'unfinished');
      await service.dissolve({ note: 'Discard', force: true });
      await fixture.provider.runtimes[0]!.stopStarted.promise;
      expect(fixture.provider.runtimes[1]!.stopCount).toBe(1);
      expect(await readFile(dirty, 'utf8')).toBe('unfinished');
      expect(await access(service.workspace)).toBeUndefined();
      allowStop.resolve();
      await waitForReclaim(fixture, service.id);
      await expect(access(teammate.repo.path)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(access(service.workspace)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  it('concurrent and repeated non-forced dissolve requests dismantle the same Team once', async () => {
    const fixture = await dispatcherFixture();
    const stopping = deferred<void>();
    fixture.releases.push(() => stopping.resolve());
    fixture.provider.planNext({ stopBarrier: stopping.promise });
    const { created, service } = await managedTeam(fixture, 'Start');
    const stop = vi.spyOn(fixture.provider.runtimes[0]!.runtime, 'stop');
    const assessment = vi.spyOn(WorktreeManager.prototype, 'assessCleanup');
    try {
      const input = { note: 'Concurrent finish', force: false };
      const [first, second] = await Promise.all([
        service.dissolve(input),
        service.dissolve(input),
      ]);
      expect(second).toEqual(first);
      await fixture.provider.runtimes[0]!.stopStarted.promise;
      const beforeRepeat = assessment.mock.calls.length;
      expect(await service.dissolve(input)).toEqual(first);
      expect(assessment).toHaveBeenCalledTimes(beforeRepeat);
      expect(stop).toHaveBeenCalledTimes(1);
      stopping.resolve();
      await service.closed;
      await vi.waitFor(async () =>
        expect(
          (await diskRecord(fixture, created.team_name)).worktree.cleanup_state,
        ).toBe('deleted'),
      );
      expect(stop).toHaveBeenCalledTimes(1);
    } finally {
      stopping.resolve();
      assessment.mockRestore();
    }
  });

  it('commits active keep checkouts directly as kept without transient cleanup-pending', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'keep-repo');
    await mkdir(repo);
    await git(repo, ['init', '-q']);
    await git(repo, ['config', 'core.autocrlf', 'false']);
    await git(repo, ['config', 'user.name', 'Test']);
    await git(repo, ['config', 'user.email', 'test@example.com']);
    await writeFile(join(repo, 'tracked.txt'), 'initial\n');
    await git(repo, ['add', 'tracked.txt']);
    await git(repo, ['commit', '-q', '-m', 'initial']);
    const request = teamRequest('managed-keep');
    const command = {
      ...request.command,
      repo: {
        mode: 'managed' as const,
        path: repo,
        cleanup: 'keep' as const,
      },
    };
    const created = await fixture.teams.createFromRequest({
      ...request,
      command,
      payloadHash: teamCreatePayloadHash(command),
    });
    const service = await fixture.teams.open(created.team_name);
    const cleanupSpy = vi.spyOn(WorktreeManager.prototype, 'cleanup');
    try {
      await service.dissolve({ note: 'Keep checkout', force: true });
      await service.closed;
      expect(await diskRecord(fixture, created.team_name)).toMatchObject({
        status: 'closed',
        worktree: { cleanup: 'keep', cleanup_state: 'kept' },
        worktree_cleanup_force: false,
      });
      expect(cleanupSpy).not.toHaveBeenCalled();
      expect(
        await readFile(join(created.runtime_cwd, 'tracked.txt'), 'utf8'),
      ).toBe('initial\n');
    } finally {
      cleanupSpy.mockRestore();
    }
  });
});

/**
 * Reproduce the two durable points at which a daemon can stop during checkout
 * creation. The real leader identity already exists and has never run.
 */
async function interruptedCreation(
  state: 'deleted' | 'preparing',
  status: 'starting' | 'closed' = 'starting',
) {
  const fixture = await dispatcherFixture();
  const { created, repo } = await managedTeam(fixture);
  const { team_name: name, runtime_cwd: path } = created;
  await fixture.host.close();
  const record = await diskRecord(fixture, name);
  if (state === 'deleted') {
    await git(repo, ['worktree', 'remove', path]);
  } else {
    // A killed add can leave a locked registration and incomplete files.
    await git(repo, ['worktree', 'lock', '--reason', 'initializing', path]);
    await writeFile(join(path, 'unfinished.txt'), 'incomplete');
  }
  await writeFile(
    join(fixture.teamRoot, name, 'record.json'),
    JSON.stringify({
      ...record,
      status,
      closed_at: status === 'closed' ? Date.now() : null,
      worktree: { ...record.worktree, cleanup_state: state },
    }),
  );
  return { fixture, name, repo, path, teams: fixture.build().teams };
}

describe('Team checkout recovery', { timeout: 30_000 }, () => {
  it('projects preparing unchanged in both Team status tools, list and history', async () => {
    const { teams, name } = await interruptedCreation('preparing');
    const service = await teams.open(name);
    const dispatcher = createTeamMcpDelegate({ teams });
    const leader = createLeaderTeamMcpDelegate(service);
    const row = { team_name: name, worktree_cleanup: 'preparing' };
    expect(
      await dispatcher.call({ name: 'status', arguments: { team_name: name } }),
    ).toMatchObject({ ok: true, structured: row });
    expect(await leader.call({ name: 'status', arguments: {} })).toMatchObject({
      ok: true,
      structured: row,
    });
    expect(
      await dispatcher.call({ name: 'list', arguments: {} }),
    ).toMatchObject({
      ok: true,
      structured: { teams: [row] },
    });
    expect(
      await dispatcher.call({ name: 'history', arguments: {} }),
    ).toMatchObject({
      ok: true,
      structured: { items: [row] },
    });
  });

  it.each(['deleted', 'preparing'] as const)(
    'rebuilds a starting %s Team without touching Git and prepares one checkout for concurrent turns',
    async (state) => {
      const { fixture, name, repo, path, teams } =
        await interruptedCreation(state);
      const leftover = join(path, 'unfinished.txt');
      const setupLog = join(repo, 'setup.log');
      await writeFile(
        join(repo, '.dreamux-worktree.json'),
        JSON.stringify({
          setup: {
            script: `"${process.execPath}" -e "require('fs/promises').appendFile(require('path').join(process.env.DREAMUX_SOURCE_REPO,'setup.log'),'run')"`,
          },
        }),
      );
      await teams.recover();
      const service = await teams.open(name);
      expect(await teams.summary(name)).toMatchObject({
        status: 'starting',
        worktree_cleanup: state,
      });
      if (state === 'deleted') {
        await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
      } else {
        expect(await readFile(leftover, 'utf8')).toBe('incomplete');
      }
      expect(fixture.provider.runtimes).toHaveLength(0);
      const create = fixture.provider.createRuntime.bind(fixture.provider);
      vi.spyOn(fixture.provider, 'createRuntime').mockImplementationOnce(
        async (context) => {
          expect(await readFile(setupLog, 'utf8')).toBe('run');
          expect((await diskRecord(fixture, name)).worktree.cleanup_state).toBe(
            'managed-active',
          );
          return create(context);
        },
      );
      const turns = await Promise.all([
        service.submitInput({ source: 'task', text: 'First' }),
        service.submitInput({ source: 'task', text: 'Second' }),
      ]);
      expect(turns.map((turn) => turn.status)).toEqual([
        'submitted',
        'submitted',
      ]);
      expect(fixture.provider.runtimes).toHaveLength(1);
      expect(await readFile(setupLog, 'utf8')).toBe('run');
      expect(await readFile(join(path, 'tracked.txt'), 'utf8')).toBe(
        'initial\n',
      );
      await expect(access(leftover)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await teams.summary(name)).toMatchObject({
        status: 'running',
        worktree_cleanup: 'managed-active',
      });
    },
  );

  it.each(['starting', 'closed'] as const)(
    'reclaims the preparing checkout of a %s Team without force or a leader run',
    async (status) => {
      const { fixture, name, repo, path, teams } = await interruptedCreation(
        'preparing',
        status,
      );
      if (status === 'starting') {
        await teams.dissolve(name, { note: 'Cancel', force: false });
      } else {
        await teams.recoverWorktreeCleanup();
      }
      await waitForReclaim(fixture, name);
      await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
      const registrations = await git(repo, [
        'worktree',
        'list',
        '--porcelain',
      ]);
      expect(registrations.match(/^worktree /gm)).toHaveLength(1);
      expect(fixture.provider.runtimes).toHaveLength(0);
    },
  );

  it('cancels lazy setup and finishes rollback before committing the dissolve', async () => {
    const { fixture, name, repo, path, teams } =
      await interruptedCreation('deleted');
    await writeFile(
      join(repo, '.dreamux-worktree.json'),
      JSON.stringify({
        setup: {
          script: `"${process.execPath}" -e "require('fs/promises').writeFile('setup-started','ready'); setInterval(() => {}, 1000)"`,
        },
      }),
    );
    const service = await teams.open(name);
    const admission = service
      .submitInput({ source: 'task', text: 'Resume' })
      .catch((error: unknown) => error);
    await vi.waitFor(
      async () => {
        expect(await readFile(join(path, 'setup-started'), 'utf8')).toBe(
          'ready',
        );
      },
      { timeout: 10_000 },
    );
    expect((await diskRecord(fixture, name)).worktree.cleanup_state).toBe(
      'preparing',
    );
    await service.dissolve({ note: 'Cancel setup', force: false });
    expect(await admission).toBeInstanceOf(Error);
    await service.closed;
    expect(await diskRecord(fixture, name)).toMatchObject({
      status: 'closed',
      worktree: { cleanup_state: 'deleted' },
    });
    await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
    const registrations = await git(repo, ['worktree', 'list', '--porcelain']);
    expect(registrations.match(/^worktree /gm)).toHaveLength(1);
    expect(fixture.provider.runtimes).toHaveLength(0);
  });
});
