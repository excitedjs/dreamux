import { execFile } from 'node:child_process';
import {
  access,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { quoteModelValue } from '@excitedjs/dreamux-utils';
import { describe, expect, it, vi } from 'vitest';

import type { AgentEntityIdentity } from '../src/service/agent/identity.js';
import { createTeamMateMcpDelegate } from '../src/service/agent/mcp.js';
import { AgentNameRegistry } from '../src/service/agent/store.js';
import { teamCreatePayloadHash } from '../src/service/team/create-request.js';
import type { TeamService } from '../src/service/team/service.js';
import { managedWorktreePath } from '../src/service/worktree/paths.js';
import { dispatcherFixture, teamRequest } from './helpers/real-dispatcher.js';

type Fixture = Awaited<ReturnType<typeof dispatcherFixture>>;
const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd })).stdout;
}

async function initGitRepo(dir: string, filename = 'tracked.txt') {
  await mkdir(dir, { recursive: true });
  await git(dir, ['init', '-q']);
  await git(dir, ['config', 'core.autocrlf', 'false']);
  await git(dir, ['config', 'user.name', 'Test']);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(dir, filename), 'initial\n');
  await git(dir, ['add', filename]);
  await git(dir, ['commit', '-q', '-m', 'initial']);
}

async function managedTeam(fixture: Fixture, repo: string, prompt?: string) {
  const request = teamRequest('isolated-members', prompt);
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
    service: await fixture.teams.open(created.team_name),
  };
}

function memberIdentityPath(
  fixture: Fixture,
  teamName: string,
  memberName: string,
) {
  return join(
    fixture.teamRoot,
    teamName,
    'teammate',
    memberName,
    'identity.json',
  );
}

async function memberIdentity(
  fixture: Fixture,
  teamName: string,
  memberName: string,
) {
  return JSON.parse(
    await readFile(memberIdentityPath(fixture, teamName, memberName), 'utf8'),
  ) as AgentEntityIdentity;
}

async function spawnManaged(
  service: TeamService,
  prefix: string,
  repo: { branch?: string; base_ref?: string; cleanup?: 'keep' } = {},
) {
  const delegate = createTeamMateMcpDelegate({
    kind: 'team_leader',
    team: service,
  });
  const spawned = await delegate.call({
    name: 'spawn',
    arguments: {
      name_prefix: prefix,
      agent_runtime: 'controlled',
      prompt: 'Work',
      intent: 'Isolated work',
      repo: { mode: 'managed', ...repo },
    },
  });
  if (!spawned.ok) throw new Error(spawned.message);
  return spawned.structured as {
    name: string;
    status: string;
    repo: { path: string; branch: string };
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Cross-platform shell command running `js` with this Node binary; the body is
 * base64 so POSIX shells and cmd.exe see the same argument.
 */
function nodeScript(js: string): string {
  const encoded = Buffer.from(js, 'utf8').toString('base64');
  return `"${process.execPath}" -e "eval(Buffer.from('${encoded}','base64').toString())"`;
}

/** A setup script that starts a long-lived grandchild and then never exits. */
function hangingSetup(pidFile: string): string {
  return nodeScript(`
    const fs = require('node:fs');
    const cp = require('node:child_process');
    const grandchild = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
    setInterval(() => {}, 1000);
  `);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => Promise<boolean> | boolean, label: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe('Team-scoped isolated member worktrees', { timeout: 30_000 }, () => {
  it('branches from Team HEAD against the source repository, runs setup, and keeps the branch across close and reopen', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo);
    await writeFile(
      join(repo, '.dreamux-worktree.json'),
      JSON.stringify({
        setup: {
          script: nodeScript(
            "require('fs').writeFileSync('setup-marker.txt', process.env.DREAMUX_SOURCE_REPO)",
          ),
        },
      }),
    );
    await writeFile(join(created.runtime_cwd, 'team-only.txt'), 'from-team\n');
    await git(created.runtime_cwd, ['add', 'team-only.txt']);
    await git(created.runtime_cwd, ['commit', '-q', '-m', 'team commit']);
    const teamHead = (
      await git(created.runtime_cwd, ['rev-parse', 'HEAD'])
    ).trim();

    const delegate = createTeamMateMcpDelegate({
      kind: 'team_leader',
      team: service,
    });
    const spawned = await delegate.call({
      name: 'spawn',
      arguments: {
        name_prefix: 'worker',
        agent_runtime: 'controlled',
        prompt: 'Implement slice A',
        intent: 'Slice A',
        repo: { mode: 'managed' },
      },
    });
    if (!spawned.ok) throw new Error(spawned.message);
    const member = spawned.structured as {
      name: string;
      status: string;
      repo: { path: string; branch: string };
    };
    expect(member.status).toBe('submitted');
    expect(member.repo.path).not.toBe(created.runtime_cwd);
    expect(member.repo.branch).toBe(`dreamux/${member.name}`);
    expect(spawned.text).toContain(quoteModelValue(member.repo.path));
    expect(
      await readFile(join(member.repo.path, 'team-only.txt'), 'utf8'),
    ).toBe('from-team\n');
    expect(
      await realpath(
        await readFile(join(member.repo.path, 'setup-marker.txt'), 'utf8'),
      ),
    ).toBe(await realpath(repo));

    const identity = await memberIdentity(
      fixture,
      created.team_name,
      member.name,
    );
    expect(await realpath(identity.source_repo!)).toBe(await realpath(repo));
    expect(identity.worktree).toMatchObject({
      mode: 'managed',
      base_ref: teamHead,
      cleanup: 'delete-on-close',
      cleanup_state: 'managed-active',
    });

    await rm(join(member.repo.path, 'setup-marker.txt'));
    await writeFile(join(member.repo.path, 'slice-a.txt'), 'unique-a\n');
    await git(member.repo.path, ['add', 'slice-a.txt']);
    await git(member.repo.path, ['commit', '-q', '-m', 'slice a']);
    const memberCommit = (
      await git(member.repo.path, ['rev-parse', 'HEAD'])
    ).trim();

    await service.teammates.close({ name: member.name, note: 'Slice merged' });
    expect(await exists(member.repo.path)).toBe(false);
    expect(
      (await memberIdentity(fixture, created.team_name, member.name)).worktree
        .cleanup_state,
    ).toBe('deleted');
    expect((await git(repo, ['rev-parse', member.repo.branch])).trim()).toBe(
      memberCommit,
    );

    // Reopen creates the checkout again from the surviving branch.
    await rm(join(repo, '.dreamux-worktree.json'));
    const reopened = await service.teammates.send({
      name: member.name,
      prompt: 'Follow-up fix',
    });
    expect(reopened.status).toBe('submitted');
    expect((await git(member.repo.path, ['rev-parse', 'HEAD'])).trim()).toBe(
      memberCommit,
    );
    expect(
      (await memberIdentity(fixture, created.team_name, member.name)).worktree
        .cleanup_state,
    ).toBe('managed-active');
  });

  it('resolves explicit HEAD~1 in the Team checkout and ignores base_ref for an existing branch', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo);
    await git(created.runtime_cwd, ['commit', '--allow-empty', '-m', 'one']);
    const first = (
      await git(created.runtime_cwd, ['rev-parse', 'HEAD'])
    ).trim();
    await git(created.runtime_cwd, ['commit', '--allow-empty', '-m', 'two']);
    const member = await spawnManaged(service, 'from-parent', {
      base_ref: 'HEAD~1',
    });
    expect((await git(member.repo.path, ['rev-parse', 'HEAD'])).trim()).toBe(
      first,
    );
    expect(
      (await memberIdentity(fixture, created.team_name, member.name)).worktree
        .base_ref,
    ).toBe(first);

    await git(repo, ['branch', 'existing', first]);
    const existing = await spawnManaged(service, 'on-existing', {
      branch: 'existing',
      base_ref: 'missing-base',
    });
    expect((await git(existing.repo.path, ['rev-parse', 'HEAD'])).trim()).toBe(
      first,
    );
    expect(existing.repo.branch).toBe('existing');
  });

  it.each([false, true])(
    'uses the Git repository containing a default Team workspace (workspace.enabled = %s)',
    async (enabled) => {
      const fixture = await dispatcherFixture();
      await initGitRepo(fixture.host.cwd);
      fixture.config.dispatchers[0]!.workspace.enabled = enabled;
      const created = await fixture.teams.createFromRequest(
        teamRequest('default-in-git'),
      );
      expect(created.source_repo).toBeNull();
      const service = await fixture.teams.open(created.team_name);
      const member = await spawnManaged(service, 'default-worker');
      expect(
        await readFile(join(member.repo.path, 'tracked.txt'), 'utf8'),
      ).toBe('initial\n');
      const identity = await memberIdentity(
        fixture,
        created.team_name,
        member.name,
      );
      expect(await realpath(identity.source_repo!)).toBe(
        await realpath(fixture.host.cwd),
      );
    },
  );

  it('keeps the shared directory without echoing repo when repo is omitted, and refuses managed in a non-Git Team', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo);
    const delegate = createTeamMateMcpDelegate({
      kind: 'team_leader',
      team: service,
    });
    const shared = await delegate.call({
      name: 'spawn',
      arguments: {
        name_prefix: 'shared',
        agent_runtime: 'controlled',
        prompt: 'Work here',
        intent: 'Shared work',
      },
    });
    if (!shared.ok) throw new Error(shared.message);
    expect(shared.structured).not.toHaveProperty('repo');
    const sharedName = (shared.structured as { name: string }).name;
    expect(
      (await memberIdentity(fixture, created.team_name, sharedName)).worktree,
    ).toMatchObject({ mode: 'reuse-cwd', path: created.runtime_cwd });

    const nonGitTeam = await fixture.teams.createFromRequest(
      teamRequest('non-git'),
    );
    const nonGit = await fixture.teams.open(nonGitTeam.team_name);
    await expect(
      nonGit.teammates.spawn({
        name: 'bad',
        agentRuntime: 'controlled',
        prompt: 'Fail',
        intent: 'Should fail',
        worktree: { mode: 'managed' },
      }),
    ).rejects.toThrow(/needs a Git repository/);
  });

  it('never adopts or removes a colliding checkout on failed fresh spawn or forced dissolve', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo);
    const name = 'tm-collision-1234';
    const path = managedWorktreePath({
      dispatcherWorkspace: await realpath(fixture.host.cwd),
      canonicalRepoRoot: await realpath(repo),
      slug: name,
    });
    const branch = `dreamux/${name}`;
    // Match both path and branch, and keep it clean so an erroneous ordinary
    // cleanup would actually delete it. Pin only the randomized name.
    await git(repo, ['worktree', 'add', '-b', branch, path]);
    const allocate = vi
      .spyOn(AgentNameRegistry.prototype, 'allocate')
      .mockResolvedValueOnce(name);
    try {
      await expect(
        service.teammates.spawn({
          name: 'collision',
          prompt: 'Must fail',
          intent: 'Collision',
          worktree: { mode: 'managed' },
        }),
      ).rejects.toThrow(path);
    } finally {
      allocate.mockRestore();
    }
    expect(
      await memberIdentity(fixture, created.team_name, name),
    ).toMatchObject({
      status: 'closed',
      worktree: { path, cleanup_state: 'deleted' },
    });
    expect((await git(path, ['branch', '--show-current'])).trim()).toBe(branch);
    expect(fixture.provider.runtimes).toHaveLength(0);

    await service.dissolve({ note: 'Finish', force: true });
    await service.closed;
    await waitFor(
      async () =>
        (await fixture.teams.summary(created.team_name)).worktree_cleanup ===
        'deleted',
      'Team checkout reclaim',
    );
    expect((await git(path, ['branch', '--show-current'])).trim()).toBe(branch);
    expect(await readFile(join(path, 'tracked.txt'), 'utf8')).toBe('initial\n');
  });

  it('reopens under the current dispatcher workspace and repairs its ignore boundary', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo);
    const member = await spawnManaged(service, 'moving', {
      branch: 'my-branch',
    });
    const name = member.name;
    await service.teammates.close({ name, note: 'Paused' });
    // The same workspace guard applies on reopen as on first creation.
    const moved = join(fixture.host.cwd, 'moved');
    fixture.config.dispatchers[0]!.cwd = fixture.teamRoot;
    await expect(
      service.teammates.send({ name, prompt: 'Resume' }),
    ).rejects.toThrow(/must not be created under the Dreamux home/);
    expect(await exists(member.repo.path)).toBe(false);
    await fixture.host.close();

    fixture.config.dispatchers[0]!.cwd = moved;
    await initGitRepo(moved);
    await mkdir(join(moved, '.workspace'), { recursive: true });
    const boundary = join(moved, '.workspace', '.gitignore');
    await writeFile(boundary, '*\n!worktree/\n!worktree/**\n');
    const rebuilt = await fixture.build().teams.open(created.team_name);
    const reopened = await rebuilt.teammates.send({ name, prompt: 'Continue' });
    const path = managedWorktreePath({
      dispatcherWorkspace: await realpath(moved),
      canonicalRepoRoot: await realpath(repo),
      slug: name,
    });
    expect(reopened.status).toBe('submitted');
    expect(fixture.provider.runtimes.at(-1)!.context.cwd).toBe(path);
    expect(
      await memberIdentity(fixture, created.team_name, name),
    ).toMatchObject({
      cwd: path,
      runtime_cwd: path,
      worktree: { path, branch: 'my-branch', cleanup_state: 'managed-active' },
    });
    expect((await git(path, ['branch', '--show-current'])).trim()).toBe(
      'my-branch',
    );
    expect(await exists(member.repo.path)).toBe(false);
    await git(moved, ['check-ignore', '-q', path]);
  });

  it.each([
    ['send', 'reopen'],
    ['dissolve', 'reopen'],
    ['close', 'first start'],
  ])(
    '%s reclaims a preparing checkout interrupted during %s',
    async (operation, start) => {
      const fixture = await dispatcherFixture();
      const repo = join(fixture.host.cwd, 'source-repo');
      await initGitRepo(repo);
      const { created, service } = await managedTeam(fixture, repo);
      const member = await spawnManaged(
        service,
        'interrupted',
        start === 'reopen' ? {} : { cleanup: 'keep' },
      );
      const {
        name,
        repo: { path, branch },
      } = member;
      if (start === 'reopen') {
        await service.teammates.close({ name, note: 'Paused' });
        await git(repo, ['worktree', 'add', path, branch]);
      }
      await fixture.host.close();
      // Simulate a crash after Git registered the checkout and setup wrote a
      // file, before activation. An interrupted reopen is still closed.
      const identity = await memberIdentity(fixture, created.team_name, name);
      identity.worktree.cleanup_state = 'preparing';
      await writeFile(
        memberIdentityPath(fixture, created.team_name, name),
        JSON.stringify(identity),
      );
      const residue = join(path, 'unfinished-setup');
      await writeFile(residue, 'partial');

      const { teams } = fixture.build();
      const rebuilt = await teams.open(created.team_name);
      expect(await exists(residue)).toBe(true);
      if (operation === 'send') {
        // Both calls resolve the same cold closed record. Only the send may
        // reclaim it, or a late close can remove the new running checkout.
        const [closed, result] = await Promise.all([
          rebuilt.teammates.close({ name, note: 'Already closed' }),
          rebuilt.teammates.send({ name, prompt: 'Try again' }),
        ]);
        expect(closed.teammate.status).toBe('closed');
        expect(closed.teammate.repo.cleanup_state).toBe('preparing');
        expect(result.status).toBe('submitted');
        expect(result.teammate.repo.cleanup_state).toBe('managed-active');
        expect(await exists(residue)).toBe(false);
        expect((await git(path, ['branch', '--show-current'])).trim()).toBe(
          branch,
        );
      } else {
        const result = await rebuilt.teammates.close({ name, note: 'Finish' });
        expect(result.teammate.status).toBe('closed');
        if (operation === 'dissolve') {
          expect(result.teammate.repo.cleanup_state).toBe('preparing');
          expect(
            await memberIdentity(fixture, created.team_name, name),
          ).toEqual(identity);
          expect(await readFile(residue, 'utf8')).toBe('partial');
          await rebuilt.dissolve({ note: 'Done', force: false });
          await waitFor(
            async () =>
              (await teams.summary(created.team_name)).worktree_cleanup ===
              'deleted',
            'Team checkout reclaim',
          );
          expect(
            (await memberIdentity(fixture, created.team_name, name)).worktree
              .cleanup_state,
          ).toBe('deleted');
        } else {
          expect(result.teammate.repo.cleanup_state).toBe('deleted');
        }
        expect(await exists(path)).toBe(false);
        expect(
          await git(repo, ['worktree', 'list', '--porcelain']),
        ).not.toContain(branch);
        expect((await git(repo, ['branch', '--list', branch])).trim()).toBe(
          branch,
        );
      }
    },
  );

  it('refuses a non-forced dissolve naming every blocked member, and a forced dissolve reclaims live and closed member checkouts', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo);
    const live = await spawnManaged(service, 'live');
    const closed = await spawnManaged(service, 'closed');
    await writeFile(join(live.repo.path, 'scratch.txt'), 'live work\n');
    await writeFile(join(closed.repo.path, 'scratch.txt'), 'closed work\n');
    await service.teammates.close({ name: closed.name, note: 'Paused' });
    expect(
      (await memberIdentity(fixture, created.team_name, closed.name)).worktree
        .cleanup_state,
    ).toBe('retained-dirty');

    await expect(
      service.dissolve({ note: 'Done', force: false }),
    ).rejects.toMatchObject({
      code: 'TEAM_DISSOLVE_BLOCKED',
      message: expect.stringMatching(
        new RegExp(`${live.name}.*${closed.name}|${closed.name}.*${live.name}`),
      ),
    });
    expect((await fixture.teams.summary(created.team_name)).status).toBe(
      'running',
    );
    expect(await exists(live.repo.path)).toBe(true);

    await service.dissolve({ note: 'Discard scratch work', force: true });
    await service.closed;
    // Physical reclaim continues after closed resolves. The Team checkout
    // settles last, including the Git registration and the record write.
    await waitFor(
      async () =>
        (await fixture.teams.summary(created.team_name)).worktree_cleanup ===
        'deleted',
      'Team checkout reclaim',
    );
    expect(await exists(created.runtime_cwd)).toBe(false);
    for (const member of [live, closed]) {
      expect(await exists(member.repo.path)).toBe(false);
      const identity = await memberIdentity(
        fixture,
        created.team_name,
        member.name,
      );
      expect(identity.status).toBe('closed');
      expect(identity.worktree.cleanup_state).toBe('deleted');
      // Force discards the checkout, never the branch.
      expect(
        (await git(repo, ['branch', '--list', member.repo.branch])).trim(),
      ).not.toBe('');
    }
  });

  it('a close during member setup ends the setup process tree and leaves no checkout', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo);
    const pidFile = join(fixture.host.cwd, 'grandchild.pid');
    await writeFile(
      join(repo, '.dreamux-worktree.json'),
      JSON.stringify({ setup: { script: hangingSetup(pidFile) } }),
    );

    const spawning = service.teammates
      .spawn({
        name: 'hang',
        agentRuntime: 'controlled',
        prompt: 'Never starts',
        intent: 'Hanging setup',
        worktree: { mode: 'managed' },
      })
      .then(
        (result) => ({ result, error: null }),
        (error: unknown) => ({ result: null, error }),
      );
    await waitFor(() => exists(pidFile), 'setup grandchild');
    const grandchild = Number(await readFile(pidFile, 'utf8'));
    expect(isAlive(grandchild)).toBe(true);
    const [member] = await service.teammates.list();
    const identity = await memberIdentity(
      fixture,
      created.team_name,
      member!.name,
    );
    expect(identity.worktree.cleanup_state).toBe('preparing');
    const delegate = createTeamMateMcpDelegate({
      kind: 'team_leader',
      team: service,
    });
    expect(
      await delegate.call({
        name: 'status',
        arguments: { name: member!.name },
      }),
    ).toMatchObject({
      ok: true,
      structured: { teammate: { repo: { cleanup_state: 'preparing' } } },
    });

    await service.teammates.close({ name: member!.name, note: 'Not needed' });
    const outcome = await spawning;
    expect(outcome.result?.status ?? 'rejected').not.toBe('submitted');
    await waitFor(() => !isAlive(grandchild), 'grandchild exit');
    expect(await exists(identity.worktree.path)).toBe(false);
    expect(await git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(
      identity.worktree.path,
    );
    expect(
      (await memberIdentity(fixture, created.team_name, member!.name)).worktree
        .cleanup_state,
    ).toBe('deleted');
    // The Team was created without a prompt, and the member never got past
    // its checkout: no runtime ever started.
    expect(fixture.provider.runtimes).toHaveLength(0);
  });

  it('a host stop during Team checkout setup ends the setup tree and closes the Team record without a checkout', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const pidFile = join(fixture.host.cwd, 'team-grandchild.pid');
    await writeFile(
      join(repo, '.dreamux-worktree.json'),
      JSON.stringify({ setup: { script: hangingSetup(pidFile) } }),
    );
    const creating = managedTeam(fixture, repo, 'Never sent').then(
      () => null,
      (error: unknown) => error,
    );
    await waitFor(() => exists(pidFile), 'setup grandchild');
    const grandchild = Number(await readFile(pidFile, 'utf8'));
    await fixture.host.close();
    expect(await creating).toBeInstanceOf(Error);
    await waitFor(() => !isAlive(grandchild), 'grandchild exit');
    expect(fixture.provider.runtimes).toHaveLength(0);
    const [record] = await fixture.build().teams.list();
    expect(record).toMatchObject({
      status: 'closed',
      worktree_cleanup: 'deleted',
    });
    const listed = (await git(repo, ['worktree', 'list', '--porcelain']))
      .split('\n')
      .filter((line) => line.startsWith('worktree '));
    expect(listed).toHaveLength(1);
  });
});
