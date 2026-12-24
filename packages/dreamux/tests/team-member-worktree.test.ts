import { execFile } from 'node:child_process';
import {
  access,
  chmod,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { quoteModelValue } from '@excitedjs/dreamux-utils';
import { createTeamMateMcpDelegate } from '../src/service/agent/mcp.js';
import { teamCreatePayloadHash } from '../src/service/team/create-request.js';
import { WorktreeManager } from '../src/service/worktree/manager.js';
import { deferred } from './helpers/controlled-runtime-provider.js';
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

async function createMergeConflict(worktreePath: string, repoPath: string) {
  // Commit a conflicting edit in worktree, and a diverging edit on a temp branch.
  await writeFile(join(worktreePath, 'tracked.txt'), 'ours-change\n');
  await git(worktreePath, ['add', 'tracked.txt']);
  await git(worktreePath, ['commit', '-q', '-m', 'ours']);

  await git(worktreePath, ['checkout', '-q', '-b', 'conflict-other', 'HEAD~1']);
  await writeFile(join(worktreePath, 'tracked.txt'), 'theirs-change\n');
  await git(worktreePath, ['add', 'tracked.txt']);
  await git(worktreePath, ['commit', '-q', '-m', 'theirs']);
  const theirsSha = (await git(worktreePath, ['rev-parse', 'HEAD'])).trim();
  await git(worktreePath, ['checkout', '-q', '-']);
  await git(repoPath, ['branch', '-D', 'conflict-other']);

  await execFileAsync('git', ['merge', theirsSha], {
    cwd: worktreePath,
  }).catch(() => undefined);
  expect((await git(worktreePath, ['ls-files', '-u'])).trim()).not.toBe('');
}

async function memberIdentity(
  fixture: Fixture,
  teamName: string,
  memberName: string,
) {
  return JSON.parse(
    await readFile(
      join(fixture.teamRoot, teamName, 'teammate', memberName, 'identity.json'),
      'utf8',
    ),
  ) as {
    status: string;
    closed_at: number | null;
    close_note: string | null;
    source_repo: string | null;
    runtime_cwd: string;
    worktree: {
      mode: string;
      path: string;
      branch: string | null;
      base_ref: string | null;
      cleanup: string;
      cleanup_state: string;
      cleanup_error: string | null;
    };
  };
}

describe('Team-scoped isolated member worktrees', { timeout: 30_000 }, () => {
  it('branches from Team HEAD against the real source repo, runs setup, and preserves unique commits across close and reopen', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    await writeFile(
      join(repo, '.dreamux-worktree.json'),
      JSON.stringify({
        setup: {
          script:
            "node -e \"require('fs').writeFileSync('setup-marker.txt', process.env.DREAMUX_SOURCE_REPO)\"",
        },
      }),
    );
    await git(repo, ['add', '.dreamux-worktree.json']);
    await git(repo, ['commit', '-q', '-m', 'add setup script']);

    const { created, service } = await managedTeam(fixture, repo);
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
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) throw new Error(spawned.message);

    const structured = spawned.structured as {
      name: string;
      status: string;
      repo: { path: string; branch: string };
    };
    expect(structured.status).toBe('submitted');
    expect(structured.repo.path).not.toBe(created.runtime_cwd);
    expect(structured.repo.branch).toBe(`dreamux/${structured.name}`);
    expect(spawned.text).toContain(quoteModelValue(structured.repo.path));
    expect(spawned.text).toContain(quoteModelValue(structured.repo.branch));

    expect(
      await readFile(join(structured.repo.path, 'team-only.txt'), 'utf8'),
    ).toBe('from-team\n');
    expect(
      await realpath(
        await readFile(join(structured.repo.path, 'setup-marker.txt'), 'utf8'),
      ),
    ).toBe(await realpath(repo));

    // Commit member-unique work on the member branch before closing.
    await rm(join(structured.repo.path, 'setup-marker.txt'));
    await writeFile(join(structured.repo.path, 'slice-a.txt'), 'unique-a\n');
    await git(structured.repo.path, ['add', 'slice-a.txt']);
    await git(structured.repo.path, ['commit', '-q', '-m', 'slice a commit']);
    const memberCommit = (
      await git(structured.repo.path, ['rev-parse', 'HEAD'])
    ).trim();
    expect(memberCommit).not.toBe(teamHead);

    const identity = await memberIdentity(
      fixture,
      created.team_name,
      structured.name,
    );
    expect(await realpath(identity.source_repo!)).toBe(await realpath(repo));
    expect(identity.worktree).toMatchObject({
      mode: 'managed',
      branch: `dreamux/${structured.name}`,
      base_ref: teamHead,
      cleanup: 'delete-on-close',
      cleanup_state: 'managed-active',
    });

    await service.teammates.close({
      name: structured.name,
      note: 'Slice A merged',
    });
    await expect(access(structured.repo.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(
      (await git(repo, ['rev-parse', structured.repo.branch])).trim(),
    ).toBe(memberCommit);

    // Reopening via send re-checks out the existing branch and preserves the unique commit.
    await rm(join(repo, '.dreamux-worktree.json'));
    const reopened = await service.teammates.send({
      name: structured.name,
      prompt: 'Follow-up fix',
    });
    expect(reopened.status).toBe('submitted');
    expect(
      (await git(structured.repo.path, ['branch', '--show-current'])).trim(),
    ).toBe(structured.repo.branch);
    expect(
      (await git(structured.repo.path, ['rev-parse', 'HEAD'])).trim(),
    ).toBe(memberCommit);
    expect(
      await readFile(join(structured.repo.path, 'slice-a.txt'), 'utf8'),
    ).toBe('unique-a\n');
  });

  it('supports explicit base_ref, branch, omitted-path reuse-cwd, sibling repos, and fails loudly in non-git Teams', async () => {
    const fixture = await dispatcherFixture();
    const teamRepo = join(fixture.host.cwd, 'repo-a');
    const siblingRepo = join(fixture.host.cwd, 'repo-b');
    const siblingDir = join(fixture.host.cwd, 'plain-dir');
    await initGitRepo(teamRepo, 'a.txt');
    const initialSha = (await git(teamRepo, ['rev-parse', 'HEAD'])).trim();
    await initGitRepo(siblingRepo, 'b.txt');
    await mkdir(siblingDir, { recursive: true });

    const { created, service } = await managedTeam(fixture, teamRepo);
    await writeFile(join(created.runtime_cwd, 'team-extra.txt'), 'extra\n');
    await git(created.runtime_cwd, ['add', 'team-extra.txt']);
    await git(created.runtime_cwd, ['commit', '-q', '-m', 'team extra']);

    const delegate = createTeamMateMcpDelegate({
      kind: 'team_leader',
      team: service,
    });

    // Explicit base_ref & custom branch name.
    const customBranch = await delegate.call({
      name: 'spawn',
      arguments: {
        name_prefix: 'custom',
        agent_runtime: 'controlled',
        prompt: 'Start from initial commit',
        intent: 'Custom base and branch',
        repo: {
          mode: 'managed',
          base_ref: initialSha,
          branch: 'feature/custom-member',
        },
      },
    });
    expect(customBranch.ok).toBe(true);
    if (!customBranch.ok) throw new Error(customBranch.message);
    const customInfo = customBranch.structured as {
      repo: { path: string; branch: string };
    };
    expect(customInfo.repo.branch).toBe('feature/custom-member');
    expect(
      (await git(customInfo.repo.path, ['rev-parse', 'HEAD'])).trim(),
    ).toBe(initialSha);
    await expect(
      access(join(customInfo.repo.path, 'team-extra.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // Omitted-path reuse-cwd runs in Team's runtime_cwd.
    const teamReuse = await delegate.call({
      name: 'spawn',
      arguments: {
        name_prefix: 'reuse-team',
        agent_runtime: 'controlled',
        prompt: 'Inspect Team dir',
        intent: 'Reuse Team dir',
        repo: { mode: 'reuse-cwd' },
      },
    });
    expect(teamReuse.ok).toBe(true);
    if (!teamReuse.ok) throw new Error(teamReuse.message);
    expect(teamReuse.structured).toMatchObject({
      repo: { path: created.runtime_cwd, branch: null },
    });

    // Sibling repository managed worktree.
    const siblingManaged = await delegate.call({
      name: 'spawn',
      arguments: {
        name_prefix: 'sibling',
        agent_runtime: 'controlled',
        prompt: 'Inspect repo B',
        intent: 'Sibling repo work',
        repo: { mode: 'managed', path: siblingRepo, cleanup: 'keep' },
      },
    });
    expect(siblingManaged.ok).toBe(true);
    if (!siblingManaged.ok) throw new Error(siblingManaged.message);
    const siblingInfo = siblingManaged.structured as {
      repo: { path: string; branch: string };
    };
    expect(await readFile(join(siblingInfo.repo.path, 'b.txt'), 'utf8')).toBe(
      'initial\n',
    );
    await expect(
      access(join(siblingInfo.repo.path, 'a.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // Explicit external directory via reuse-cwd.
    const reused = await delegate.call({
      name: 'spawn',
      arguments: {
        name_prefix: 'dir-reader',
        agent_runtime: 'controlled',
        prompt: 'Read plain dir',
        intent: 'Plain dir work',
        repo: { mode: 'reuse-cwd', path: siblingDir },
      },
    });
    expect(reused.ok).toBe(true);
    if (!reused.ok) throw new Error(reused.message);
    expect(reused.structured).toMatchObject({
      repo: { path: siblingDir, branch: null },
    });

    // Non-git Team omitting repo.path under mode: 'managed' fails with a Git repository error.
    const nonGitTeam = await fixture.teams.createFromRequest(
      teamRequest('non-git'),
    );
    const nonGitService = await fixture.teams.open(nonGitTeam.team_name);
    await expect(
      nonGitService.teammates.spawn({
        name: 'bad',
        agentRuntime: 'controlled',
        prompt: 'Fail',
        intent: 'Should fail',
        worktree: { mode: 'managed' },
      }),
    ).rejects.toThrow(/not a git repository/i);
  });

  it('persists main repo root when spawning from a linked worktree so child close and reopen survive parent deletion', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo);

    const parentMember = await service.teammates.spawn({
      name: 'parent-wt',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Parent worktree',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    await writeFile(
      join(parentMember.teammate.repo.path, 'from-parent.txt'),
      'parent-data\n',
    );
    await git(parentMember.teammate.repo.path, ['add', 'from-parent.txt']);
    await git(parentMember.teammate.repo.path, [
      'commit',
      '-q',
      '-m',
      'parent',
    ]);

    // Spawn child member explicitly targeting parent's linked worktree path.
    const childMember = await service.teammates.spawn({
      name: 'child-wt',
      agentRuntime: 'controlled',
      prompt: 'Build on parent',
      intent: 'Child worktree',
      cwd: parentMember.teammate.repo.path,
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    expect(
      await readFile(
        join(childMember.teammate.repo.path, 'from-parent.txt'),
        'utf8',
      ),
    ).toBe('parent-data\n');
    const childId = await memberIdentity(
      fixture,
      created.team_name,
      childMember.teammate.name,
    );
    expect(await realpath(childId.source_repo!)).toBe(await realpath(repo));

    // Commit unique work in child, then delete parent checkout first.
    await writeFile(
      join(childMember.teammate.repo.path, 'from-child.txt'),
      'child-data\n',
    );
    await git(childMember.teammate.repo.path, ['add', 'from-child.txt']);
    await git(childMember.teammate.repo.path, ['commit', '-q', '-m', 'child']);
    const childCommit = (
      await git(childMember.teammate.repo.path, ['rev-parse', 'HEAD'])
    ).trim();

    await service.teammates.close({
      name: parentMember.teammate.name,
      note: 'Parent done',
    });
    await expect(access(parentMember.teammate.repo.path)).rejects.toMatchObject(
      { code: 'ENOENT' },
    );

    // Child close and later reopen still succeed after parent worktree is gone.
    const closedChild = await service.teammates.close({
      name: childMember.teammate.name,
      note: 'Child done',
    });
    expect(closedChild.teammate.repo.cleanup_state).toBe('deleted');
    await expect(access(childMember.teammate.repo.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const reopenedChild = await service.teammates.send({
      name: childMember.teammate.name,
      prompt: 'Resume child',
    });
    expect(reopenedChild.status).toBe('submitted');
    expect(
      (await git(childMember.teammate.repo.path, ['rev-parse', 'HEAD'])).trim(),
    ).toBe(childCommit);
  });

  it('rolls back a freshly prepared member worktree if identity persistence fails before claiming it', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { service } = await managedTeam(fixture, repo);

    let preparedPath: string | null = null;
    const origPrepare = WorktreeManager.prototype.prepare;
    const prepareSpy = vi
      .spyOn(WorktreeManager.prototype, 'prepare')
      .mockImplementation(async function (this: WorktreeManager, input) {
        const result = await origPrepare.call(this, input);
        preparedPath = result.runtimeCwd;
        return result;
      });
    // Force failure inside AgentIdentityStore.create after worktree preparation.
    const { AgentIdentityStore } =
      await import('../src/service/agent/store.js');
    const createSpy = vi
      .spyOn(AgentIdentityStore.prototype, 'create')
      .mockRejectedValueOnce(new Error('disk full'));
    try {
      await expect(
        service.teammates.spawn({
          name: 'orphan-check',
          agentRuntime: 'controlled',
          prompt: 'Work',
          intent: 'Fail persistence',
          worktree: { mode: 'managed', cleanup: 'delete-on-close' },
        }),
      ).rejects.toThrow('disk full');
      expect(preparedPath).not.toBeNull();
      await expect(access(preparedPath!)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      prepareSpy.mockRestore();
      createSpy.mockRestore();
    }
  });

  it('blocks non-forced dissolve on dirty live, unmerged cold, and retained-dirty closed members and cleans all on forced dissolve', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    const siblingRepo = join(fixture.host.cwd, 'sibling-repo');
    await initGitRepo(repo);
    await initGitRepo(siblingRepo, 'sib.txt');
    const { created, service } = await managedTeam(fixture, repo, 'Start');

    const liveMember = await service.teammates.spawn({
      name: 'live-wt',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Live isolated',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    await writeFile(
      join(liveMember.teammate.repo.path, 'live-only.txt'),
      '1\n',
    );
    await git(liveMember.teammate.repo.path, ['add', 'live-only.txt']);
    await git(liveMember.teammate.repo.path, ['commit', '-q', '-m', 'live']);
    const liveSha = (
      await git(liveMember.teammate.repo.path, ['rev-parse', 'HEAD'])
    ).trim();

    // Previously closed member with residual retained-dirty checkout.
    const residualMember = await service.teammates.spawn({
      name: 'residual-wt',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Residual dirty',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    await writeFile(
      join(residualMember.teammate.repo.path, 'res-only.txt'),
      '2\n',
    );
    await git(residualMember.teammate.repo.path, ['add', 'res-only.txt']);
    await git(residualMember.teammate.repo.path, ['commit', '-q', '-m', 'res']);
    const residualSha = (
      await git(residualMember.teammate.repo.path, ['rev-parse', 'HEAD'])
    ).trim();
    await writeFile(
      join(residualMember.teammate.repo.path, 'leftover.txt'),
      'dirty\n',
    );
    const closedResidual = await service.teammates.close({
      name: residualMember.teammate.name,
      note: 'Closed while dirty',
    });
    expect(closedResidual.teammate.repo.cleanup_state).toBe('retained-dirty');
    const residualBeforeDissolve = await memberIdentity(
      fixture,
      created.team_name,
      residualMember.teammate.name,
    );

    // Already-closed keep member and already-closed deleted member (must stay byte-for-byte unchanged).
    const closedKeep = await service.teammates.spawn({
      name: 'closed-keep',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Closed keep',
      cwd: siblingRepo,
      worktree: { mode: 'managed', cleanup: 'keep' },
    });
    await writeFile(
      join(closedKeep.teammate.repo.path, 'keep-dirty.txt'),
      'keep\n',
    );
    await service.teammates.close({
      name: closedKeep.teammate.name,
      note: 'Keep closed',
    });
    const closedKeepIdPath = join(
      fixture.teamRoot,
      created.team_name,
      'teammate',
      closedKeep.teammate.name,
      'identity.json',
    );
    const closedKeepRaw = await readFile(closedKeepIdPath, 'utf8');

    const closedDeleted = await service.teammates.spawn({
      name: 'closed-deleted',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Closed deleted',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    await service.teammates.close({
      name: closedDeleted.teammate.name,
      note: 'Cleanly deleted',
    });
    const closedDeletedIdPath = join(
      fixture.teamRoot,
      created.team_name,
      'teammate',
      closedDeleted.teammate.name,
      'identity.json',
    );
    const closedDeletedRaw = await readFile(closedDeletedIdPath, 'utf8');

    // Already-closed shared (reuse-cwd) member must also remain byte-for-byte unchanged across full dissolve.
    const sharedClosed = await service.teammates.spawn({
      name: 'shared-closed',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Shared closed',
    });
    await service.teammates.close({
      name: sharedClosed.teammate.name,
      note: 'Shared done',
    });
    const sharedClosedIdPath = join(
      fixture.teamRoot,
      created.team_name,
      'teammate',
      sharedClosed.teammate.name,
      'identity.json',
    );
    const sharedClosedRaw = await readFile(sharedClosedIdPath, 'utf8');

    // Cold/never-materialized open member with a REAL unmerged conflict.
    const coldMember = await service.teammates.spawn({
      name: 'cold-unmerged',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Cold unmerged',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    await createMergeConflict(coldMember.teammate.repo.path, repo);

    // Restart host so coldMember stays cold while liveMember is materialized.
    await fixture.host.close();
    const restarted = fixture.build();
    const launchHook = vi.fn();
    restarted.host.hooks.teammateLaunch.tap(
      'observe-cold-dissolve',
      launchHook,
    );
    const reopenedTeam = await restarted.teams.open(created.team_name);
    await reopenedTeam.teammates.send({
      name: liveMember.teammate.name,
      prompt: 'Wake live member',
    });
    const liveStopSpy = vi.spyOn(
      fixture.provider.runtimes.at(-1)!.runtime,
      'stop',
    );
    launchHook.mockClear();

    await writeFile(
      join(liveMember.teammate.repo.path, 'live-dirty.txt'),
      'x\n',
    );

    const blockedErr = await reopenedTeam
      .dissolve({ note: 'Should block', force: false })
      .catch((error: unknown) => error);
    expect(blockedErr).toMatchObject({ code: 'TEAM_DISSOLVE_BLOCKED' });
    const message = (blockedErr as Error).message;
    expect(message).toContain(
      `TeamMate ${JSON.stringify(liveMember.teammate.name)} (dirty)`,
    );
    expect(message).toContain(
      `TeamMate ${JSON.stringify(coldMember.teammate.name)} (unmerged)`,
    );
    expect(message).toContain(
      `TeamMate ${JSON.stringify(residualMember.teammate.name)} (dirty)`,
    );
    expect(message).not.toContain(closedKeep.teammate.name);
    expect(liveStopSpy).not.toHaveBeenCalled();

    // Team remains open and usable after blocked precheck.
    expect(
      (
        await restarted.teams.submitToLeader(created.team_name, {
          source: 'task',
          text: 'Still open',
          deliverCompletionToDispatcher: false,
        })
      ).status,
    ).toBe('submitted');

    // Forced dissolve removes all delete-on-close checkouts without launching hooks for cold/closed members.
    const receipt = await reopenedTeam.dissolve({
      note: 'Force dissolve',
      force: true,
    });
    expect(receipt).toEqual({
      accepted: true,
      team_name: created.team_name,
      status: 'submitted',
    });
    await reopenedTeam.closed;
    expect(launchHook).not.toHaveBeenCalled();

    for (const path of [
      liveMember.teammate.repo.path,
      coldMember.teammate.repo.path,
      residualMember.teammate.repo.path,
      created.runtime_cwd,
    ]) {
      await vi.waitFor(async () => {
        await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
      });
    }

    // Residual closed member kept original close metadata while updating cleanup_state.
    const residualAfter = await memberIdentity(
      fixture,
      created.team_name,
      residualMember.teammate.name,
    );
    expect(residualAfter.status).toBe('closed');
    expect(residualAfter.closed_at).toBe(residualBeforeDissolve.closed_at);
    expect(residualAfter.close_note).toBe('Closed while dirty');
    expect(residualAfter.worktree.cleanup_state).toBe('deleted');

    // Already-closed keep, deleted, and shared member identities remained byte-for-byte unchanged.
    expect(await readFile(closedKeepIdPath, 'utf8')).toBe(closedKeepRaw);
    expect(await readFile(closedDeletedIdPath, 'utf8')).toBe(closedDeletedRaw);
    expect(await readFile(sharedClosedIdPath, 'utf8')).toBe(sharedClosedRaw);

    // Keep checkout survived; every member's individual branch and unique commit survived.
    expect(
      await readFile(
        join(closedKeep.teammate.repo.path, 'keep-dirty.txt'),
        'utf8',
      ),
    ).toBe('keep\n');
    expect(
      (await git(repo, ['rev-parse', liveMember.teammate.repo.branch!])).trim(),
    ).toBe(liveSha);
    expect(
      (
        await git(repo, ['rev-parse', residualMember.teammate.repo.branch!])
      ).trim(),
    ).toBe(residualSha);
    expect(
      (
        await git(repo, ['branch', '--list', coldMember.teammate.repo.branch!])
      ).trim(),
    ).not.toBe('');
  });

  it('non-forced dissolve removes clean cold and previously-retained-now-clean member worktrees', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo);

    const coldClean = await service.teammates.spawn({
      name: 'cold-clean',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Cold clean',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    const cleanedLater = await service.teammates.spawn({
      name: 'cleaned-later',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Dirty then cleaned',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    await writeFile(
      join(cleanedLater.teammate.repo.path, 'temp.txt'),
      'dirty\n',
    );
    await service.teammates.close({
      name: cleanedLater.teammate.name,
      note: 'Closed dirty',
    });
    const before = await memberIdentity(
      fixture,
      created.team_name,
      cleanedLater.teammate.name,
    );
    await rm(join(cleanedLater.teammate.repo.path, 'temp.txt'));

    await fixture.host.close();
    const restarted = fixture.build();
    const reopenedTeam = await restarted.teams.open(created.team_name);

    await reopenedTeam.dissolve({ note: 'All clean', force: false });
    await reopenedTeam.closed;

    for (const memberName of [
      coldClean.teammate.name,
      cleanedLater.teammate.name,
    ]) {
      await vi.waitFor(async () => {
        expect(
          (await memberIdentity(fixture, created.team_name, memberName))
            .worktree.cleanup_state,
        ).toBe('deleted');
      });
    }
    for (const path of [
      coldClean.teammate.repo.path,
      cleanedLater.teammate.repo.path,
      created.runtime_cwd,
    ]) {
      await vi.waitFor(async () => {
        await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
      });
    }
    const cleanedAfter = await memberIdentity(
      fixture,
      created.team_name,
      cleanedLater.teammate.name,
    );
    expect(cleanedAfter.closed_at).toBe(before.closed_at);
    expect(cleanedAfter.close_note).toBe('Closed dirty');
    expect(cleanedAfter.worktree.cleanup_state).toBe('deleted');
    expect(
      (
        await memberIdentity(
          fixture,
          created.team_name,
          coldClean.teammate.name,
        )
      ).worktree.cleanup_state,
    ).toBe('deleted');
  });

  it('force-cleans a dirty held member whose normal close was in flight when forced dissolve arrived, and skips members whose stop failed', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo);

    const stopBarrier = deferred<void>();
    fixture.releases.push(() => stopBarrier.resolve());
    fixture.provider.planNext({ stopBarrier: stopBarrier.promise });
    const racingMember = await service.teammates.spawn({
      name: 'racing-close',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Race close vs forced dissolve',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    await writeFile(
      join(racingMember.teammate.repo.path, 'dirty.txt'),
      'discard on force\n',
    );

    // Second held member whose runtime.stop fails: must NOT be record-closed or cleaned.
    fixture.provider.planNext({
      stopFailures: [new Error('runtime stop failed')],
    });
    const stuckMember = await service.teammates.spawn({
      name: 'stuck-stop',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Stop fails',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });

    // Deterministically observe dissolve joining the in-flight close before releasing stopBarrier.
    const { AgentService } = await import('../src/service/agent/service.js');
    const dissolveJoinedClose = deferred<void>();
    const origClose = AgentService.prototype.close;
    let racingCloseCalls = 0;
    const closeSpy = vi
      .spyOn(AgentService.prototype, 'close')
      .mockImplementation(function (
        this: InstanceType<typeof AgentService>,
        input,
      ) {
        if (this.name === racingMember.teammate.name) {
          racingCloseCalls += 1;
          if (racingCloseCalls >= 2) dissolveJoinedClose.resolve();
        }
        return origClose.call(this, input);
      });

    try {
      // Start normal (non-forced) close and pause while its runtime.stop is pending.
      const normalClose = service.teammates.close({
        name: racingMember.teammate.name,
        note: 'Original close note',
      });
      await fixture.provider.runtimes[0]!.stopStarted.promise;

      // Issue forced dissolve while normalClose is still stopping and wait until dissolve joins close().
      const receipt = await service.dissolve({
        note: 'Force dissolve',
        force: true,
      });
      expect(receipt.status).toBe('submitted');
      await dissolveJoinedClose.promise;
      stopBarrier.resolve();
      await normalClose;
      await service.closed;
    } finally {
      closeSpy.mockRestore();
    }

    // Racing member's dirty worktree and Team checkout MUST be force-removed while keeping original close note.
    await vi.waitFor(async () => {
      expect(
        (
          await memberIdentity(
            fixture,
            created.team_name,
            racingMember.teammate.name,
          )
        ).worktree.cleanup_state,
      ).toBe('deleted');
    });
    for (const path of [racingMember.teammate.repo.path, created.runtime_cwd]) {
      await vi.waitFor(async () => {
        await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
      });
    }
    const racingAfter = await memberIdentity(
      fixture,
      created.team_name,
      racingMember.teammate.name,
    );
    expect(racingAfter.status).toBe('closed');
    expect(racingAfter.close_note).toBe('Original close note');
    expect(racingAfter.worktree.cleanup_state).toBe('deleted');

    // Member whose runtime stop failed was NOT record-closed and its worktree was NOT deleted.
    const stuckAfter = await memberIdentity(
      fixture,
      created.team_name,
      stuckMember.teammate.name,
    );
    expect(stuckAfter.status).not.toBe('closed');
    expect(await access(stuckMember.teammate.repo.path)).toBeUndefined();
  });

  it('stops all runtimes before deleting member worktrees and logs retained-error when Git refuses removal', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);

    const leaderStop = deferred<void>();
    fixture.releases.push(() => leaderStop.resolve());
    fixture.provider.planNext({ stopBarrier: leaderStop.promise });
    const { created, service } = await managedTeam(fixture, repo, 'Start');

    const lockedMember = await service.teammates.spawn({
      name: 'locked-wt',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Locked worktree',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    await git(repo, [
      'worktree',
      'lock',
      lockedMember.teammate.repo.path,
      '--reason',
      'simulate external lock',
    ]);

    const order: string[] = [];
    const origCleanup = WorktreeManager.prototype.cleanup;
    const cleanupSpy = vi
      .spyOn(WorktreeManager.prototype, 'cleanup')
      .mockImplementation(async function (this: WorktreeManager, id, opts) {
        order.push(`cleanup:${id.worktree.slug}`);
        return origCleanup.call(this, id, opts);
      });
    const errorLogged = deferred<void>();
    const origError = fixture.log.error;
    const errorSpy = vi
      .spyOn(fixture.log, 'error')
      .mockImplementation((...args: unknown[]) => {
        Reflect.apply(origError, fixture.log, args);
        if (args[1] === 'Team member managed worktree cleanup failed') {
          errorLogged.resolve();
        }
      });

    try {
      await service.dissolve({ note: 'Dissolve with lock', force: false });
      await fixture.provider.runtimes[0]!.stopStarted.promise;
      // While TeamLeader is still stopping, no worktree cleanup has started yet.
      expect(order).toEqual([]);
      order.push('leader-stopped');
      leaderStop.resolve();
      await service.closed;
      await errorLogged.promise;
      await vi.waitFor(async () => {
        await expect(access(created.runtime_cwd)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      });

      expect(order[0]).toBe('leader-stopped');
      expect(order).toContain(`cleanup:${lockedMember.teammate.name}`);
      expect(
        (
          await memberIdentity(
            fixture,
            created.team_name,
            lockedMember.teammate.name,
          )
        ).worktree.cleanup_state,
      ).toBe('retained-error');
    } finally {
      cleanupSpy.mockRestore();
      errorSpy.mockRestore();
      await git(repo, [
        'worktree',
        'unlock',
        lockedMember.teammate.repo.path,
      ]).catch(() => undefined);
    }
  });

  it('joins an accepted concurrent forced dissolve when non-forced precheck finishes blocked after dissolve started', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo);

    const dirtyMember = await service.teammates.spawn({
      name: 'precheck-race',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Precheck race',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    await writeFile(
      join(dirtyMember.teammate.repo.path, 'dirty.txt'),
      'race\n',
    );

    const gate = deferred<void>();
    const entered = deferred<void>();
    fixture.releases.push(() => gate.resolve());
    const origAssess = WorktreeManager.prototype.assessCleanup;
    let paused = false;
    const assessSpy = vi
      .spyOn(WorktreeManager.prototype, 'assessCleanup')
      .mockImplementation(async function (this: WorktreeManager, identity) {
        const result = await origAssess.call(this, identity);
        if (
          !paused &&
          identity.worktree.slug === dirtyMember.teammate.name &&
          result.status === 'blocked'
        ) {
          paused = true;
          entered.resolve();
          await gate.promise;
        }
        return result;
      });

    try {
      const nonForced = service.dissolve({
        note: 'Non-forced first',
        force: false,
      });
      await entered.promise;

      const forced = await service.dissolve({
        note: 'Forced overtakes',
        force: true,
      });
      expect(forced).toEqual({
        accepted: true,
        team_name: created.team_name,
        status: 'submitted',
      });

      gate.resolve();
      // Must join the already-accepted dissolve rather than throwing TEAM_DISSOLVE_BLOCKED.
      await expect(nonForced).resolves.toEqual(forced);
      await service.closed;
      for (const path of [
        dirtyMember.teammate.repo.path,
        created.runtime_cwd,
      ]) {
        await vi.waitFor(async () => {
          await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
        });
      }
    } finally {
      assessSpy.mockRestore();
    }
  });

  it('resolves explicit HEAD and HEAD~1 base_ref in the selected linked worktree rather than the main repository', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo);

    await writeFile(join(created.runtime_cwd, 'step1.txt'), 's1\n');
    await git(created.runtime_cwd, ['add', 'step1.txt']);
    await git(created.runtime_cwd, ['commit', '-q', '-m', 'team step 1']);
    const teamPrev = (
      await git(created.runtime_cwd, ['rev-parse', 'HEAD'])
    ).trim();

    await writeFile(join(created.runtime_cwd, 'step2.txt'), 's2\n');
    await git(created.runtime_cwd, ['add', 'step2.txt']);
    await git(created.runtime_cwd, ['commit', '-q', '-m', 'team step 2']);
    const teamHead = (
      await git(created.runtime_cwd, ['rev-parse', 'HEAD'])
    ).trim();

    const fromHead = await service.teammates.spawn({
      name: 'explicit-head',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Explicit HEAD',
      worktree: { mode: 'managed', base_ref: 'HEAD' },
    });
    expect(
      (await git(fromHead.teammate.repo.path, ['rev-parse', 'HEAD'])).trim(),
    ).toBe(teamHead);

    const fromPrev = await service.teammates.spawn({
      name: 'explicit-prev',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Explicit HEAD~1',
      worktree: { mode: 'managed', base_ref: 'HEAD~1' },
    });
    expect(
      (await git(fromPrev.teammate.repo.path, ['rev-parse', 'HEAD'])).trim(),
    ).toBe(teamPrev);
  });

  it('supports bare-backed linked worktrees across spawn, close, and reopen with setup', async () => {
    const fixture = await dispatcherFixture();
    const seed = join(fixture.host.cwd, 'seed-repo');
    await initGitRepo(seed, 'bare-seed.txt');
    await writeFile(
      join(seed, '.dreamux-worktree.json'),
      JSON.stringify({
        setup: { script: 'echo setup-ran > setup-marker.txt' },
      }),
    );
    await git(seed, ['add', '.dreamux-worktree.json']);
    await git(seed, ['commit', '-q', '-m', 'add setup']);
    const bareRepo = join(fixture.host.cwd, 'origin.git');
    await git(fixture.host.cwd, ['clone', '--bare', '-q', seed, bareRepo]);
    await git(bareRepo, ['config', 'user.name', 'Test']);
    await git(bareRepo, ['config', 'user.email', 'test@example.com']);
    const linkedTeamDir = join(fixture.host.cwd, 'linked-team');
    await git(bareRepo, [
      'worktree',
      'add',
      '-q',
      '-b',
      'team-bare',
      linkedTeamDir,
    ]);

    const request = teamRequest('bare-team');
    const command = {
      ...request.command,
      repo: { mode: 'reuse-cwd' as const, path: linkedTeamDir },
    };
    const created = await fixture.teams.createFromRequest({
      ...request,
      command,
      payloadHash: teamCreatePayloadHash(command),
    });
    const service = await fixture.teams.open(created.team_name);

    const spawned = await service.teammates.spawn({
      name: 'bare-worker',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Bare-backed member',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    const baseCommit = (
      await git(spawned.teammate.repo.path, ['rev-parse', 'HEAD'])
    ).trim();
    expect(
      (
        await readFile(
          join(spawned.teammate.repo.path, 'setup-marker.txt'),
          'utf8',
        )
      ).trim(),
    ).toBe('setup-ran');
    await rm(join(spawned.teammate.repo.path, 'setup-marker.txt'));

    // Commit a DIFFERENT untrusted setup config on the member's own branch.
    // Reopen must NEVER execute the member branch's setup instead of the
    // trusted originating source checkout (and must not switch repos if a
    // different repository is later placed at the old linkedTeamDir path).
    await writeFile(
      join(spawned.teammate.repo.path, '.dreamux-worktree.json'),
      JSON.stringify({
        setup: { script: 'echo untrusted-branch > untrusted-marker.txt' },
      }),
    );
    await git(spawned.teammate.repo.path, ['add', '.dreamux-worktree.json']);
    await git(spawned.teammate.repo.path, [
      'commit',
      '-q',
      '-m',
      'member untrusted setup',
    ]);
    const memberBranchCommit = (
      await git(spawned.teammate.repo.path, ['rev-parse', 'HEAD'])
    ).trim();
    // Fast-forward the bare default branch so close() deletes the clean checkout.
    const defaultBranch = (
      await git(bareRepo, ['symbolic-ref', '--short', 'HEAD'])
    ).trim();
    await git(bareRepo, ['branch', '-f', defaultBranch, memberBranchCommit]);

    const closed = await service.teammates.close({
      name: spawned.teammate.name,
      note: 'Done',
    });
    expect(closed.teammate.repo.cleanup_state).toBe('deleted');
    await expect(access(spawned.teammate.repo.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    // Reopen while linked parent checkout still exists: runs parent setup, NOT member branch setup.
    const reopened = await service.teammates.send({
      name: spawned.teammate.name,
      prompt: 'Resume bare member',
    });
    expect(reopened.status).toBe('submitted');
    expect(
      (await git(spawned.teammate.repo.path, ['rev-parse', 'HEAD'])).trim(),
    ).toBe(memberBranchCommit);
    expect(
      (
        await readFile(
          join(spawned.teammate.repo.path, 'setup-marker.txt'),
          'utf8',
        )
      ).trim(),
    ).toBe('setup-ran');
    await expect(
      access(join(spawned.teammate.repo.path, 'untrusted-marker.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await rm(join(spawned.teammate.repo.path, 'setup-marker.txt'));

    // Close again, remove the originating linked checkout, and reopen via bare repo.
    const closedAgain = await service.teammates.close({
      name: spawned.teammate.name,
      note: 'Done again',
    });
    expect(closedAgain.teammate.repo.cleanup_state).toBe('deleted');
    await git(bareRepo, ['worktree', 'remove', '--force', linkedTeamDir]);

    // Place a DIFFERENT repository at the old linkedTeamDir path: reopen must
    // reject the impostor and stay on the original bare source_repo.
    await initGitRepo(linkedTeamDir, 'impostor.txt');
    await writeFile(
      join(linkedTeamDir, '.dreamux-worktree.json'),
      JSON.stringify({
        setup: { script: 'echo impostor > impostor-marker.txt' },
      }),
    );

    const reopenedAfterParentGone = await service.teammates.send({
      name: spawned.teammate.name,
      prompt: 'Resume bare member after parent replaced',
    });
    expect(reopenedAfterParentGone.status).toBe('submitted');
    expect(
      (await git(spawned.teammate.repo.path, ['rev-parse', 'HEAD'])).trim(),
    ).toBe(memberBranchCommit);
    // Neither the member's untrusted branch setup nor the impostor repo setup ran.
    await expect(
      access(join(spawned.teammate.repo.path, 'untrusted-marker.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      access(join(spawned.teammate.repo.path, 'impostor-marker.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      access(join(spawned.teammate.repo.path, 'bare-seed.txt')),
    ).resolves.toBeUndefined();
    expect(baseCommit).not.toBe(memberBranchCommit);
  });

  it('supports --separate-git-dir repositories across spawn, close, and reopen', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'separate-work');
    const gitMeta = join(fixture.host.cwd, 'separate-meta.git');
    await mkdir(repo, { recursive: true });
    await git(repo, ['init', '-q', `--separate-git-dir=${gitMeta}`]);
    await git(repo, ['config', 'core.autocrlf', 'false']);
    await git(repo, ['config', 'user.name', 'Test']);
    await git(repo, ['config', 'user.email', 'test@example.com']);
    await writeFile(join(repo, 'tracked.txt'), 'separate\n');
    await writeFile(
      join(repo, '.dreamux-worktree.json'),
      JSON.stringify({ setup: { script: 'echo sep-setup > sep-marker.txt' } }),
    );
    await git(repo, ['add', 'tracked.txt', '.dreamux-worktree.json']);
    await git(repo, ['commit', '-q', '-m', 'init separate']);

    const { service } = await managedTeam(fixture, repo);
    const spawned = await service.teammates.spawn({
      name: 'sep-worker',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Separate git dir member',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    expect(
      (
        await readFile(
          join(spawned.teammate.repo.path, 'sep-marker.txt'),
          'utf8',
        )
      ).trim(),
    ).toBe('sep-setup');
    await rm(join(spawned.teammate.repo.path, 'sep-marker.txt'));

    const closed = await service.teammates.close({
      name: spawned.teammate.name,
      note: 'Done',
    });
    expect(closed.teammate.repo.cleanup_state).toBe('deleted');

    const reopened = await service.teammates.send({
      name: spawned.teammate.name,
      prompt: 'Resume separate member',
    });
    expect(reopened.status).toBe('submitted');
    expect(
      (
        await readFile(
          join(spawned.teammate.repo.path, 'sep-marker.txt'),
          'utf8',
        )
      ).trim(),
    ).toBe('sep-setup');
  });

  it('defers member worktree cleanup until after leader stop even when dissolve races an in-flight reopen', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);

    const leaderStop = deferred<void>();
    fixture.releases.push(() => leaderStop.resolve());
    fixture.provider.planNext({ stopBarrier: leaderStop.promise });
    const { created, service } = await managedTeam(fixture, repo, 'Start');

    const member = await service.teammates.spawn({
      name: 'reopen-race',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Reopen race',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    await service.teammates.close({
      name: member.teammate.name,
      note: 'Closed before reopen',
    });

    const reopenEntered = deferred<void>();
    const reopenGate = deferred<void>();
    fixture.releases.push(() => reopenGate.resolve());
    const origPrepare = WorktreeManager.prototype.prepare;
    let blockedOnce = false;
    const prepareSpy = vi
      .spyOn(WorktreeManager.prototype, 'prepare')
      .mockImplementation(async function (this: WorktreeManager, input) {
        const result = await origPrepare.call(this, input);
        if (!blockedOnce && input.teammateName === member.teammate.name) {
          blockedOnce = true;
          reopenEntered.resolve();
          await reopenGate.promise;
        }
        return result;
      });
    const order: string[] = [];
    const origCleanup = WorktreeManager.prototype.cleanup;
    const cleanupSpy = vi
      .spyOn(WorktreeManager.prototype, 'cleanup')
      .mockImplementation(async function (this: WorktreeManager, id, opts) {
        order.push(`cleanup:${id.worktree.slug}`);
        return origCleanup.call(this, id, opts);
      });

    try {
      const sending = service.teammates
        .send({ name: member.teammate.name, prompt: 'Reopen me' })
        .catch(() => undefined);
      await reopenEntered.promise;

      await service.dissolve({ note: 'Dissolve during reopen', force: false });
      reopenGate.resolve();
      await fixture.provider.runtimes[0]!.stopStarted.promise;
      // Leader is still stopping: member worktree must NOT have been cleaned yet.
      expect(order).toEqual([]);
      order.push('leader-stopped');
      leaderStop.resolve();
      await sending;
      await service.closed;
      await vi.waitFor(async () => {
        expect(
          (
            await memberIdentity(
              fixture,
              created.team_name,
              member.teammate.name,
            )
          ).worktree.cleanup_state,
        ).toBe('deleted');
      });
      await vi.waitFor(async () => {
        await expect(access(created.runtime_cwd)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      });
      expect(order[0]).toBe('leader-stopped');
      expect(order).toContain(`cleanup:${member.teammate.name}`);
    } finally {
      prepareSpy.mockRestore();
      cleanupSpy.mockRestore();
    }
  });

  it('continues closing and cleaning other members when one member identity read fails during dissolve', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo);

    const healthy = await service.teammates.spawn({
      name: 'healthy-wt',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Healthy member',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    const broken = await service.teammates.spawn({
      name: 'broken-id',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Broken identity member',
    });
    await fixture.host.close();

    const restarted = fixture.build();
    const reopenedTeam = await restarted.teams.open(created.team_name);
    const { AgentIdentityStore } =
      await import('../src/service/agent/store.js');
    const origRead = AgentIdentityStore.prototype.read;
    const readSpy = vi
      .spyOn(AgentIdentityStore.prototype, 'read')
      .mockImplementation(async function (
        this: InstanceType<typeof AgentIdentityStore>,
      ) {
        const result = await origRead.call(this);
        if (result?.name === broken.teammate.name) {
          throw new Error('simulated EACCES');
        }
        return result;
      });
    try {
      await reopenedTeam.dissolve({
        note: 'Force with broken sibling',
        force: true,
      });
      await reopenedTeam.closed;
      await vi.waitFor(async () => {
        expect(
          (
            await memberIdentity(
              fixture,
              created.team_name,
              healthy.teammate.name,
            )
          ).worktree.cleanup_state,
        ).toBe('deleted');
      });
      await expect(access(healthy.teammate.repo.path)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await vi.waitFor(async () => {
        await expect(access(created.runtime_cwd)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      });
    } finally {
      readSpy.mockRestore();
    }
  });

  it('cleans up managed member worktrees when abandoned Team creation closes children', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);

    let memberPath: string | null = null;
    const { TeamService } = await import('../src/service/team/service.js');
    const origStart = TeamService.prototype.startCreated;
    const startSpy = vi
      .spyOn(TeamService.prototype, 'startCreated')
      .mockImplementationOnce(async function (
        this: typeof TeamService.prototype,
        input,
      ) {
        const spawned = await this.teammates.spawn({
          name: 'early-member',
          agentRuntime: 'controlled',
          prompt: 'Work',
          intent: 'Spawned before creation failed',
          worktree: { mode: 'managed', cleanup: 'delete-on-close' },
        });
        memberPath = spawned.teammate.repo.path;
        fixture.provider.planNext({
          delayedAdmission: Promise.resolve({
            status: 'ambiguous',
            error: new Error('initial leader submit failed'),
          }),
        });
        return origStart.call(this, {
          ...input,
          prompt: 'Fail initial prompt',
        });
      });
    const request = teamRequest('abandon-member', 'Initial prompt');
    const command = {
      ...request.command,
      repo: {
        mode: 'managed' as const,
        path: repo,
        cleanup: 'delete-on-close' as const,
      },
    };
    try {
      await expect(
        fixture.teams.createFromRequest({
          ...request,
          command,
          payloadHash: teamCreatePayloadHash(command),
        }),
      ).rejects.toThrow('initial leader submit failed');
      expect(memberPath).not.toBeNull();
      await expect(access(memberPath!)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      startSpy.mockRestore();
    }
  });

  it('defers member worktree deletion until after leader stop when normal teammate.close was already in flight', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);

    const leaderStop = deferred<void>();
    const memberStop = deferred<void>();
    fixture.releases.push(() => {
      memberStop.resolve();
      leaderStop.resolve();
    });
    fixture.provider.planNext({ stopBarrier: leaderStop.promise });
    const { created, service } = await managedTeam(fixture, repo, 'Start');
    const leaderRuntime = fixture.provider.runtimes[0]!;

    fixture.provider.planNext({ stopBarrier: memberStop.promise });
    const member = await service.teammates.spawn({
      name: 'in-flight-normal-close',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'In-flight normal close race',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    const memberRuntime = fixture.provider.runtimes[1]!;

    const events: string[] = [];
    const origCleanup = WorktreeManager.prototype.cleanup;
    const cleanupSpy = vi
      .spyOn(WorktreeManager.prototype, 'cleanup')
      .mockImplementation(async function (
        this: WorktreeManager,
        identity,
        opts,
      ) {
        if (identity.worktree.path === member.teammate.repo.path) {
          events.push('member-cleanup');
        }
        return origCleanup.call(this, identity, opts);
      });

    try {
      const normalClose = service.teammates.close({
        name: member.teammate.name,
        note: 'Normal close first',
      });
      await memberRuntime.stopStarted.promise;

      const dissolveReceipt = await service.dissolve({
        note: 'Forced dissolve joins normal close',
        force: true,
      });
      expect(dissolveReceipt.status).toBe('submitted');
      await expect
        .poll(async () => (await service.status()).status)
        .toBe('closed');

      memberStop.resolve();
      await normalClose;
      await leaderRuntime.stopStarted.promise;

      // Normal close must have observed the committed closed Team record and skipped immediate cleanup.
      expect(events).toEqual([]);
      await expect(access(member.teammate.repo.path)).resolves.toBeUndefined();

      events.push('leader-stop-finish');
      leaderStop.resolve();

      await expect
        .poll(async () => {
          const id = await memberIdentity(
            fixture,
            created.team_name,
            member.teammate.name,
          );
          return id.worktree.cleanup_state;
        })
        .toBe('deleted');
      await expect
        .poll(async () => {
          try {
            await access(created.runtime_cwd);
            return 'present';
          } catch {
            return 'gone';
          }
        })
        .toBe('gone');
      await expect
        .poll(async () => (await service.status()).worktree_cleanup)
        .toBe('deleted');
      expect(events).toEqual(['leader-stop-finish', 'member-cleanup']);
    } finally {
      cleanupSpy.mockRestore();
    }
  });

  it('rolls back a freshly prepared reopen checkout if sibling check or identity commit fails', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo);

    const member = await service.teammates.spawn({
      name: 'reopen-rollback',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Reopen rollback test',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    const memberPath = member.teammate.repo.path;
    await service.teammates.close({
      name: member.teammate.name,
      note: 'Closed cleanly',
    });
    await expect(access(memberPath)).rejects.toMatchObject({ code: 'ENOENT' });

    const { AgentEntityCollectionStore, AgentIdentityStore } =
      await import('../src/service/agent/store.js');

    // Case 1: sibling occupancy check throws EACCES after checkout is prepared.
    const occSpy = vi
      .spyOn(AgentEntityCollectionStore.prototype, 'findManagedWorktreeOwner')
      .mockRejectedValueOnce(new Error('EACCES: sibling read denied'));
    try {
      await expect(
        service.teammates.send({
          name: member.teammate.name,
          prompt: 'Reopen fails occupancy',
        }),
      ).rejects.toThrow('EACCES: sibling read denied');
      await expect(access(memberPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      const idAfterOcc = await memberIdentity(
        fixture,
        created.team_name,
        member.teammate.name,
      );
      expect(idAfterOcc.status).toBe('closed');
      expect(idAfterOcc.worktree.cleanup_state).toBe('deleted');
    } finally {
      occSpy.mockRestore();
    }

    // Case 2: identity commit throws ENOSPC after prepare and occupancy succeed.
    const updateSpy = vi
      .spyOn(AgentIdentityStore.prototype, 'update')
      .mockImplementationOnce(async function (
        this: InstanceType<typeof AgentIdentityStore>,
        change,
      ) {
        if (typeof change === 'function') {
          const current = await this.read();
          if (current !== null) await change(current);
        }
        throw new Error('ENOSPC: no space left on device');
      });
    try {
      await expect(
        service.teammates.send({
          name: member.teammate.name,
          prompt: 'Reopen fails commit',
        }),
      ).rejects.toThrow('ENOSPC: no space left on device');
      await expect(access(memberPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      const idAfterCommit = await memberIdentity(
        fixture,
        created.team_name,
        member.teammate.name,
      );
      expect(idAfterCommit.status).toBe('closed');
      expect(idAfterCommit.worktree.cleanup_state).toBe('deleted');
    } finally {
      updateSpy.mockRestore();
    }
  });

  it('rejects explicit whitespace repo.path instead of silently using default workspace', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { service } = await managedTeam(fixture, repo);

    const delegate = createTeamMateMcpDelegate({
      kind: 'team_leader',
      team: {
        teammates: service.teammates,
        workflows: service.workflows,
        admitLeaderTools: (op) => op(),
      },
    });
    await expect(
      delegate.call({
        name: 'spawn',
        arguments: {
          name_prefix: 'blank-path',
          prompt: 'Work',
          intent: 'Blank path test',
          repo: { mode: 'reuse-cwd', path: '   ' },
        },
      }),
    ).rejects.toThrow(/non-empty string/);
    await expect(
      service.teammates.spawn({
        name: 'blank-cwd',
        agentRuntime: 'controlled',
        prompt: 'Work',
        intent: 'Blank cwd test',
        cwd: '   ',
        worktree: { mode: 'reuse-cwd' },
      }),
    ).rejects.toThrow(/non-empty string/);
  });

  it('reports retained-error instead of retained-dirty when forced cleanup fails on a locked dirty worktree', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { service } = await managedTeam(fixture, repo);

    const member = await service.teammates.spawn({
      name: 'locked-dirty',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Locked dirty worktree',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    await writeFile(
      join(member.teammate.repo.path, 'dirty.txt'),
      'uncommitted\n',
    );
    await git(repo, ['worktree', 'lock', member.teammate.repo.path]);

    try {
      const manager = new WorktreeManager();
      const result = await manager.cleanup(
        {
          source_cwd: repo,
          source_repo: repo,
          worktree: {
            mode: 'managed',
            slug: member.teammate.name,
            path: member.teammate.repo.path,
            branch: member.teammate.repo.branch,
            base_ref: 'HEAD',
            cleanup: 'delete-on-close',
            cleanup_state: 'managed-active',
            cleanup_error: null,
          },
        },
        { force: true },
      );
      expect(result.cleanup_state).toBe('retained-error');
      expect(result.cleanup_error).toBeTruthy();
    } finally {
      await git(repo, ['worktree', 'unlock', member.teammate.repo.path]).catch(
        () => undefined,
      );
    }
  });

  it('aborts hanging foreground setup during send reopen on Team dissolve and proves child exit + rollback', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo, 'Start');
    const leaderRuntime = fixture.provider.runtimes[0]!;

    const member = await service.teammates.spawn({
      name: 'reopen-hang',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Reopen hanging setup',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    const memberPath = member.teammate.repo.path;
    await service.teammates.close({
      name: member.teammate.name,
      note: 'Close before reopen hang',
    });
    await expect(access(memberPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const priorClosed = await memberIdentity(
      fixture,
      created.team_name,
      member.teammate.name,
    );
    expect(priorClosed.status).toBe('closed');
    expect(priorClosed.close_note).toBe('Close before reopen hang');

    const pidFile = join(fixture.host.cwd, 'reopen-setup.pid');
    const hangCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
    )}`;
    await writeFile(
      join(repo, '.dreamux-worktree.json'),
      JSON.stringify({ setup: { script: hangCmd } }),
    );

    const reopenPromise = service.teammates
      .send({ name: member.teammate.name, prompt: 'Reopen into hang' })
      .catch((err: unknown) => err);

    let setupPid = 0;
    await expect
      .poll(async () => {
        try {
          setupPid = Number((await readFile(pidFile, 'utf8')).trim());
          return setupPid > 0;
        } catch {
          return false;
        }
      })
      .toBe(true);

    const receipt = await service.dissolve({
      note: 'Dissolve during reopen hang',
      force: true,
    });
    expect(receipt.status).toBe('submitted');

    await leaderRuntime.stopStarted.promise;
    await service.closed;
    await reopenPromise;

    // Setup child process must be dead and aborted checkout rolled back.
    await expect
      .poll(() => {
        try {
          process.kill(setupPid, 0);
          return 'alive';
        } catch {
          return 'dead';
        }
      })
      .toBe('dead');
    await expect
      .poll(async () => {
        try {
          await access(memberPath);
          return 'present';
        } catch {
          return 'gone';
        }
      })
      .toBe('gone');
    await expect
      .poll(async () => {
        try {
          await access(created.runtime_cwd);
          return 'present';
        } catch {
          return 'gone';
        }
      })
      .toBe('gone');
    expect(await git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(
      member.teammate.name,
    );
    // Original closed history must NOT be overwritten by cancelling the reopen.
    const afterDissolve = await memberIdentity(
      fixture,
      created.team_name,
      member.teammate.name,
    );
    expect(afterDissolve.closed_at).toBe(priorClosed.closed_at);
    expect(afterDissolve.close_note).toBe('Close before reopen hang');
    expect(afterDissolve.worktree.cleanup_state).toBe('deleted');
  });

  it('completes normal teammate.close cleanup if a concurrent dissolve fails to commit closed', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);

    const memberStop = deferred<void>();
    fixture.releases.push(() => memberStop.resolve());
    const { created, service } = await managedTeam(fixture, repo, 'Start');

    fixture.provider.planNext({ stopBarrier: memberStop.promise });
    const member = await service.teammates.spawn({
      name: 'commit-fail-race',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Commit failure handoff race',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    const memberRuntime = fixture.provider.runtimes[1]!;

    const { TeamService } = await import('../src/service/team/service.js');
    const commitEntered = deferred<void>();
    const commitGate = deferred<void>();
    fixture.releases.push(() => commitGate.resolve());
    const updateSpy = vi
      .spyOn(
        TeamService.prototype as unknown as {
          updateRecord: (...args: unknown[]) => Promise<unknown>;
        },
        'updateRecord',
      )
      .mockImplementationOnce(async () => {
        commitEntered.resolve();
        await commitGate.promise;
        throw new Error('ENOSPC: team record commit failed');
      });

    const cleanupSpy = vi.spyOn(WorktreeManager.prototype, 'cleanup');

    try {
      const normalClose = service.teammates.close({
        name: member.teammate.name,
        note: 'Normal close during failed dissolve',
      });
      await memberRuntime.stopStarted.promise;

      const receipt = await service.dissolve({
        note: 'Dissolve whose commit fails',
        force: true,
      });
      expect(receipt.status).toBe('submitted');
      await commitEntered.promise;

      // While dissolve commit has not succeeded, the Team record is not yet
      // closed so normal close never skips cleanup even if dissolve commit fails.
      memberStop.resolve();
      const closeResult = await normalClose;
      expect(cleanupSpy).toHaveBeenCalledTimes(1);
      expect(closeResult.teammate.status).toBe('closed');
      expect(closeResult.teammate.repo.cleanup_state).toBe('deleted');
      await expect(access(member.teammate.repo.path)).rejects.toMatchObject({
        code: 'ENOENT',
      });

      commitGate.resolve();

      // Team reverted to open/not-closing after the failed commit.
      await expect.poll(() => service.isClosing()).toBe(false);
      expect((await service.status()).status).toBe('running');
      expect(
        (await memberIdentity(fixture, created.team_name, member.teammate.name))
          .worktree.cleanup_state,
      ).toBe('deleted');
    } finally {
      cleanupSpy.mockRestore();
      updateSpy.mockRestore();
    }
  });

  it('refuses reopen on a real sibling occupancy conflict while preserving the sibling checkout', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo);

    const sibling = await service.teammates.spawn({
      name: 'owner-sibling',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Sibling owner',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    const member = await service.teammates.spawn({
      name: 'reopen-conflict',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Reopen conflict target',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    const memberPath = member.teammate.repo.path;
    await service.teammates.close({
      name: member.teammate.name,
      note: 'Close before occupancy conflict',
    });

    // Mutate the sibling's persisted identity on disk so the REAL
    // `findManagedWorktreeOwner()` directory scan observes `sibling` owning
    // `memberPath` (no mock on `findManagedWorktreeOwner`).
    const siblingIdentityPath = join(
      fixture.teamRoot,
      created.team_name,
      'teammate',
      sibling.teammate.name,
      'identity.json',
    );
    const siblingJson = JSON.parse(
      await readFile(siblingIdentityPath, 'utf8'),
    ) as { worktree: { path: string } };
    const originalSiblingPath = siblingJson.worktree.path;
    siblingJson.worktree.path = memberPath;
    await writeFile(siblingIdentityPath, JSON.stringify(siblingJson, null, 2));

    await expect(
      service.teammates.send({
        name: member.teammate.name,
        prompt: 'Should fail real occupancy',
      }),
    ).rejects.toThrow(new RegExp(sibling.teammate.name));
    // Newly created candidate checkout rolled back; existing sibling checkout untouched.
    await expect(access(memberPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(access(originalSiblingPath)).resolves.toBeUndefined();
    expect(
      (await memberIdentity(fixture, created.team_name, member.teammate.name))
        .worktree.cleanup_state,
    ).toBe('deleted');
  });

  it('surfaces WorktreeTerminationError and skips unsafe deletion when setup stop fails', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const pidFile = join(fixture.host.cwd, 'unstoppable-setup.pid');
    const hangCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
    )}`;
    await writeFile(
      join(repo, '.dreamux-worktree.json'),
      JSON.stringify({ setup: { script: hangCmd } }),
    );

    const { SupervisedChild } = await import('@excitedjs/dreamux-utils');
    const { WorktreeTerminationError } =
      await import('../src/service/worktree/setup.js');
    const stopSpy = vi
      .spyOn(SupervisedChild.prototype, 'stop')
      .mockRejectedValueOnce(new Error('process group stuck after SIGKILL'));

    const rollbackSpy = vi.spyOn(
      WorktreeManager.prototype,
      'rollbackCreatedWorktree',
    );
    const controller = new AbortController();
    const manager = new WorktreeManager();
    let setupPid = 0;
    try {
      const workspace = await fixture.host.workspace();
      const preparing = manager.prepare({
        dispatcherId: 'test',
        teammateName: 'tm-unstoppable-1234',
        cwd: repo,
        dispatcherWorkspace: workspace,
        request: { mode: 'managed', cleanup: 'delete-on-close' },
        signal: controller.signal,
      });

      await expect
        .poll(async () => {
          try {
            setupPid = Number((await readFile(pidFile, 'utf8')).trim());
            return setupPid > 0;
          } catch {
            return false;
          }
        })
        .toBe(true);
      controller.abort(new Error('cancel setup'));

      const err = await preparing.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WorktreeTerminationError);
      expect((err as Error).message).toMatch(
        /process group stuck after SIGKILL/,
      );
      // Rollback must NOT run when process-tree termination could not be proven.
      expect(rollbackSpy).not.toHaveBeenCalled();
      expect(await git(repo, ['worktree', 'list', '--porcelain'])).toContain(
        'tm-unstoppable-1234',
      );
    } finally {
      rollbackSpy.mockRestore();
      stopSpy.mockRestore();
      if (setupPid > 0) {
        try {
          process.kill(-setupPid, 'SIGKILL');
        } catch {
          try {
            process.kill(setupPid, 'SIGKILL');
          } catch {
            // already dead
          }
        }
        await expect
          .poll(() => {
            try {
              process.kill(setupPid, 0);
              return 'alive';
            } catch {
              return 'dead';
            }
          })
          .toBe('dead');
        // Allow the Windows cmd.exe shell wrapper to exit and release its
        // worktree cwd handle before afterEach removes the temp directory.
        if (process.platform === 'win32') {
          await new Promise((r) => setTimeout(r, 150));
        }
      }
    }
  });

  it('propagates real Git metadata errors in probeGitRoot and handles non-English non-repo diagnostics', async () => {
    const fixture = await dispatcherFixture();
    const manager = new WorktreeManager();
    const plainDir = join(fixture.host.cwd, 'not-a-repo');
    await mkdir(plainDir, { recursive: true });

    // Non-repo directory must return null even when host locale is non-English.
    vi.stubEnv('LC_ALL', 'zh_CN.UTF-8');
    vi.stubEnv('LANG', 'zh_CN.UTF-8');
    expect(await manager.probeGitRoot(plainDir)).toBeNull();

    // Corrupt `.git` pointer file fails loudly across all platforms (POSIX + Windows).
    const corruptDir = join(fixture.host.cwd, 'corrupt-gitfile');
    await mkdir(corruptDir, { recursive: true });
    await writeFile(join(corruptDir, '.git'), 'corrupt-header\n', 'utf8');
    await expect(manager.probeGitRoot(corruptDir)).rejects.toThrow();

    // Unreadable `.git` directory propagates loudly on POSIX non-root environments.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const brokenDir = join(fixture.host.cwd, 'broken-git-meta');
      await initGitRepo(brokenDir);
      const gitDir = join(brokenDir, '.git');
      await chmod(gitDir, 0o000);
      try {
        await expect(manager.probeGitRoot(brokenDir)).rejects.toThrow();
      } finally {
        await chmod(gitDir, 0o755).catch(() => undefined);
      }
    }
  });

  it('does not delete a retried reopen checkout when a prior failed dissolve did not commit closed', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo, 'Start');

    const member = await service.teammates.spawn({
      name: 'retry-after-failed-dissolve',
      agentRuntime: 'controlled',
      prompt: 'Work',
      intent: 'Retry after failed dissolve commit',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    const memberPath = member.teammate.repo.path;
    await service.teammates.close({
      name: member.teammate.name,
      note: 'Closed before retry',
    });
    await expect(access(memberPath)).rejects.toMatchObject({ code: 'ENOENT' });

    const { TeamService } = await import('../src/service/team/service.js');
    const { AgentIdentityStore } =
      await import('../src/service/agent/store.js');
    const commitEntered = deferred<void>();
    const commitGate = deferred<void>();
    fixture.releases.push(() => commitGate.resolve());
    const teamUpdateSpy = vi
      .spyOn(
        TeamService.prototype as unknown as {
          updateRecord: (...args: unknown[]) => Promise<unknown>;
        },
        'updateRecord',
      )
      .mockImplementationOnce(async () => {
        commitEntered.resolve();
        await commitGate.promise;
        throw new Error('ENOSPC: team dissolve commit failed');
      });

    const reopenUpdateEntered = deferred<void>();
    const reopenUpdateGate = deferred<void>();
    fixture.releases.push(() => reopenUpdateGate.resolve());
    const memberUpdateSpy = vi
      .spyOn(AgentIdentityStore.prototype, 'update')
      .mockImplementationOnce(async function (
        this: InstanceType<typeof AgentIdentityStore>,
        change,
      ) {
        if (typeof change === 'function') {
          const current = await this.read();
          if (current !== null) await change(current);
        }
        reopenUpdateEntered.resolve();
        await reopenUpdateGate.promise;
        throw new Error('ENOSPC: member reopen commit failed');
      });

    try {
      const failedReopen = service.teammates
        .send({ name: member.teammate.name, prompt: 'First reopen' })
        .catch((e: unknown) => e);
      await reopenUpdateEntered.promise;

      await service.dissolve({ note: 'Failing dissolve', force: true });
      await commitEntered.promise;
      reopenUpdateGate.resolve();
      commitGate.resolve();

      const reopenErr = await failedReopen;
      expect(reopenErr).toBeInstanceOf(Error);
      await expect.poll(() => service.isClosing()).toBe(false);

      // Failed reopen MUST have rolled back inline since dissolve did NOT commit.
      await expect(access(memberPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });

      const retried = await service.teammates.send({
        name: member.teammate.name,
        prompt: 'Retry reopen succeeds',
      });
      expect(retried.status).toBe('submitted');
      await expect(access(memberPath)).resolves.toBeUndefined();

      const wf = await service.workflows.run({
        script: `export const meta = { name: 'noop', description: 'noop' }; return 'ok';`,
      });
      await expect
        .poll(
          async () =>
            (await service.workflows.status({ run_id: wf.run_id })).status,
        )
        .toBe('completed');

      await expect(access(memberPath)).resolves.toBeUndefined();
      expect(
        (await memberIdentity(fixture, created.team_name, member.teammate.name))
          .worktree.cleanup_state,
      ).toBe('managed-active');
    } finally {
      teamUpdateSpy.mockRestore();
      memberUpdateSpy.mockRestore();
    }
  });

  it('never deletes a concurrently created checkout on another branch when git worktree add collides', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const workspace = await fixture.host.workspace();
    const canonicalRepo = await realpath(repo);
    const { managedWorktreePath } =
      await import('../src/service/worktree/paths.js');
    const targetPath = managedWorktreePath({
      dispatcherWorkspace: await realpath(workspace),
      canonicalRepoRoot: canonicalRepo,
      slug: 'tm-collide-1234',
    });

    const manager = new WorktreeManager();
    const origBoundary = (
      manager as unknown as {
        ensureWorkspaceBoundary: (ws: string) => Promise<void>;
      }
    ).ensureWorkspaceBoundary;
    // Inject the competing checkout AFTER `pathExists(targetPath) === false`
    // (inside the `!exists` branch right before `git worktree add`).
    const spy = vi
      .spyOn(
        manager as unknown as {
          ensureWorkspaceBoundary: (ws: string) => Promise<void>;
        },
        'ensureWorkspaceBoundary',
      )
      .mockImplementationOnce(async function (
        this: WorktreeManager,
        ws: string,
      ) {
        await origBoundary.call(this, ws);
        await mkdir(join(targetPath, '..'), { recursive: true });
        await git(repo, [
          'worktree',
          'add',
          '-q',
          '-b',
          'other-owner-branch',
          targetPath,
        ]);
        await writeFile(join(targetPath, 'other-owner.txt'), 'keep me\n');
      });
    try {
      await expect(
        manager.prepare({
          dispatcherId: 'test',
          teammateName: 'tm-collide-1234',
          cwd: repo,
          dispatcherWorkspace: workspace,
          request: { mode: 'managed', branch: 'dreamux/tm-collide-1234' },
        }),
      ).rejects.toThrow(/already exists/);
      await expect(
        access(join(targetPath, 'other-owner.txt')),
      ).resolves.toBeUndefined();
      expect(await git(repo, ['worktree', 'list', '--porcelain'])).toContain(
        'other-owner-branch',
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('rolls back a failed post-checkout hook even if hook stderr mentions already exists, so retry runs setup', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    const workspace = join(fixture.host.cwd, 'dispatcher-ws');
    await initGitRepo(repo);
    await mkdir(workspace, { recursive: true });

    const setupMarker = join(fixture.host.cwd, 'hook-retry-setup.txt');
    await writeFile(
      join(repo, '.dreamux-worktree.json'),
      JSON.stringify({
        setup: {
          script: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
            `require("node:fs").writeFileSync(${JSON.stringify(setupMarker)}, "setup-ran");`,
          )}`,
        },
      }),
      'utf8',
    );

    const hookFlag = join(fixture.host.cwd, 'fail-hook.flag');
    await writeFile(hookFlag, 'fail\n', 'utf8');
    const hookPath = join(repo, '.git', 'hooks', 'post-checkout');
    await mkdir(join(repo, '.git', 'hooks'), { recursive: true });
    await writeFile(
      hookPath,
      `#!/bin/sh\nif [ -f ${JSON.stringify(hookFlag)} ]; then echo "EEXIST: file already exists" >&2; exit 1; fi\nexit 0\n`,
      'utf8',
    );
    await chmod(hookPath, 0o755);

    const manager = new WorktreeManager();
    await expect(
      manager.prepare({
        dispatcherId: 'test',
        teammateName: 'tm-hook-eexist',
        cwd: repo,
        dispatcherWorkspace: workspace,
        request: { mode: 'managed', branch: 'dreamux/tm-hook-eexist' },
      }),
    ).rejects.toThrow(/already exists|failed/i);

    // Failed creation must have rolled back completely so retry creates fresh
    // and runs `.dreamux-worktree.json` setup.
    expect(await git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(
      'tm-hook-eexist',
    );
    await expect(access(setupMarker)).rejects.toMatchObject({ code: 'ENOENT' });

    await rm(hookFlag, { force: true });
    const retry = await manager.prepare({
      dispatcherId: 'test',
      teammateName: 'tm-hook-eexist',
      cwd: repo,
      dispatcherWorkspace: workspace,
      request: { mode: 'managed', branch: 'dreamux/tm-hook-eexist' },
    });
    expect(retry.createdCheckout).toBe(true);
    expect(await readFile(setupMarker, 'utf8')).toBe('setup-ran');
  });

  it('proves creation ownership on rollback: never deletes replacement dirs, same-branch checkouts, moved entries, or unrelated worktrees', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    const workspace = join(fixture.host.cwd, 'dispatcher-ws');
    await initGitRepo(repo);
    await mkdir(workspace, { recursive: true });

    const manager = new WorktreeManager();

    // Case 1: Checkout prepared with holdCreationLock, then replaced by ANOTHER
    // checkout on the SAME branch before rollback runs: replacement checkout
    // does not carry our preparing lock token and must never be deleted.
    const sameBranchRes = await manager.prepare({
      dispatcherId: 'test',
      teammateName: 'tm-own-same-branch',
      cwd: repo,
      dispatcherWorkspace: workspace,
      request: { mode: 'managed', branch: 'dreamux/tm-own-same-branch' },
      holdCreationLock: true,
    });
    expect(sameBranchRes.creationClaim).toBeDefined();
    await git(repo, [
      'worktree',
      'remove',
      '--force',
      '--force',
      sameBranchRes.runtimeCwd,
    ]);
    await git(repo, [
      'worktree',
      'add',
      '-q',
      sameBranchRes.runtimeCwd,
      'dreamux/tm-own-same-branch',
    ]);
    await writeFile(
      join(sameBranchRes.runtimeCwd, 'new-owner.txt'),
      'keep same branch\n',
    );
    await sameBranchRes.creationClaim!.rollback();
    expect(
      await readFile(join(sameBranchRes.runtimeCwd, 'new-owner.txt'), 'utf8'),
    ).toBe('keep same branch\n');

    // Case 2: Checkout moved via `git worktree move --force --force` before
    // rollback runs: rollback sees `gitdir` now points elsewhere and
    // preserves BOTH the moved checkout and its admin metadata.
    const moveRes = await manager.prepare({
      dispatcherId: 'test',
      teammateName: 'tm-own-moved',
      cwd: repo,
      dispatcherWorkspace: workspace,
      request: { mode: 'managed', branch: 'dreamux/tm-own-moved' },
      holdCreationLock: true,
    });
    const movedTarget = join(fixture.host.cwd, 'moved-checkout');
    await git(repo, [
      'worktree',
      'move',
      '--force',
      '--force',
      moveRes.runtimeCwd,
      movedTarget,
    ]);
    await writeFile(join(movedTarget, 'moved-work.txt'), 'alive\n');
    await moveRes.creationClaim!.rollback();
    expect(await readFile(join(movedTarget, 'moved-work.txt'), 'utf8')).toBe(
      'alive\n',
    );
    expect(await git(movedTarget, ['status', '--short'])).toContain(
      'moved-work.txt',
    );
    await git(repo, ['worktree', 'unlock', movedTarget]);

    // Case 3: Checkout still holding an unfinished `dreamux-preparing:` lock
    // (e.g. after setup failure whose rollback could not remove it) is REFUSED
    // by a subsequent `prepare()` instead of silently skipping setup.
    const unfinishedRes = await manager.prepare({
      dispatcherId: 'test',
      teammateName: 'tm-own-unfinished',
      cwd: repo,
      dispatcherWorkspace: workspace,
      request: { mode: 'managed', branch: 'dreamux/tm-own-unfinished' },
      holdCreationLock: true,
    });
    await expect(
      manager.prepare({
        dispatcherId: 'test',
        teammateName: 'tm-own-unfinished',
        cwd: repo,
        dispatcherWorkspace: workspace,
        request: { mode: 'managed', branch: 'dreamux/tm-own-unfinished' },
      }),
    ).rejects.toThrow(/unfinished preparation lock/);
    await unfinishedRes.creationClaim!.rollback();

    // Case 4: Orphaned preparing admin entry (checkout directory gone, gitdir
    // still pointing to the original target) is surgically removed without
    // pruning an unrelated unmounted worktree.
    const unrelatedPath = join(fixture.host.cwd, 'unrelated-unmounted');
    await git(repo, [
      'worktree',
      'add',
      '-q',
      '-b',
      'unrelated-branch',
      unrelatedPath,
    ]);
    await rm(unrelatedPath, { recursive: true, force: true });

    const orphanRes = await manager.prepare({
      dispatcherId: 'test',
      teammateName: 'tm-own-orphan',
      cwd: repo,
      dispatcherWorkspace: workspace,
      request: { mode: 'managed', branch: 'dreamux/tm-own-orphan' },
      holdCreationLock: true,
    });
    await rm(orphanRes.runtimeCwd, { recursive: true, force: true });
    await orphanRes.creationClaim!.rollback();

    const listAfter = await git(repo, ['worktree', 'list', '--porcelain']);
    expect(listAfter).not.toContain('dreamux/tm-own-orphan');
    expect(listAfter).toContain('unrelated-branch');
  });

  it('surfaces WorktreeTerminationError if abort arrives during non-zero exit pipe flush window', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);

    // Use `.cjs` script files rather than nested `node -e` quotes so Windows
    // `cmd.exe` executes the script cleanly without quote-escaping issues.
    const descendantPidFile = join(fixture.host.cwd, 'pipe-desc.pid');
    const descScriptPath = join(fixture.host.cwd, 'pipe-desc.cjs');
    const parentScriptPath = join(fixture.host.cwd, 'pipe-parent.cjs');
    await writeFile(
      descScriptPath,
      `require('node:fs').writeFileSync(${JSON.stringify(descendantPidFile)}, String(process.pid));\n` +
        'setTimeout(() => {}, 5000);\n',
      'utf8',
    );
    await writeFile(
      parentScriptPath,
      "const fs = require('node:fs');\n" +
        "const { spawn } = require('node:child_process');\n" +
        `const d = spawn(process.execPath, [${JSON.stringify(descScriptPath)}], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });\n` +
        'd.unref();\n' +
        `const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(descendantPidFile)})) { clearInterval(timer); process.exit(1); } }, 5);\n`,
      'utf8',
    );
    const script = `${JSON.stringify(process.execPath)} ${JSON.stringify(parentScriptPath)}`;

    const { SupervisedChild } = await import('@excitedjs/dreamux-utils');
    const { runWorktreeSetup, WorktreeTerminationError } =
      await import('../src/service/worktree/setup.js');
    const stopSpy = vi
      .spyOn(SupervisedChild.prototype, 'stop')
      .mockRejectedValueOnce(new Error('late stop failed'));

    const controller = new AbortController();
    let sawNonZeroExit = false;
    const origOnExit = SupervisedChild.prototype.onExit;
    const onExitSpy = vi
      .spyOn(SupervisedChild.prototype, 'onExit')
      .mockImplementation(function (
        this: InstanceType<typeof SupervisedChild>,
        listener,
      ) {
        return origOnExit.call(this, (info) => {
          listener(info);
          if (info.code === 1) {
            sawNonZeroExit = true;
            setTimeout(() => controller.abort(new Error('late abort')), 0);
          }
        });
      });

    let descPid = 0;
    try {
      const err = await runWorktreeSetup({
        setup: { script, background: false },
        sourceRepo: repo,
        worktreePath: repo,
        signal: controller.signal,
      }).catch((e: unknown) => e);

      expect(sawNonZeroExit).toBe(true);
      expect(err).toBeInstanceOf(WorktreeTerminationError);
      expect((err as Error).message).toMatch(/late stop failed/);
    } finally {
      onExitSpy.mockRestore();
      stopSpy.mockRestore();
      try {
        descPid = Number((await readFile(descendantPidFile, 'utf8')).trim());
      } catch {
        // ignore
      }
      if (descPid > 0) {
        try {
          process.kill(descPid, 'SIGKILL');
        } catch {
          // already dead
        }
        await expect
          .poll(() => {
            try {
              process.kill(descPid, 0);
              return 'alive';
            } catch {
              return 'dead';
            }
          })
          .toBe('dead');
      }
    }
  });

  it('never persists managed-active identity when preparation lock commit fails on spawn or reopen', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo, 'Start');
    const { AgentEntityCollectionStore } =
      await import('../src/service/agent/store.js');

    // Scenario A: Spawn — checkout is replaced by a foreign checkout before
    // `creationClaim.commit()` runs; spawn must reject WITHOUT persisting a
    // member identity and WITHOUT deleting the foreign checkout.
    const origFind =
      AgentEntityCollectionStore.prototype.findManagedWorktreeOwner;
    let spawnTargetPath = '';
    const spawnSpy = vi
      .spyOn(AgentEntityCollectionStore.prototype, 'findManagedWorktreeOwner')
      .mockImplementationOnce(async function (
        this: InstanceType<typeof AgentEntityCollectionStore>,
        candidatePath,
        excludeName,
      ) {
        spawnTargetPath = candidatePath;
        await git(repo, [
          'worktree',
          'remove',
          '--force',
          '--force',
          candidatePath,
        ]);
        await git(repo, [
          'worktree',
          'add',
          '-q',
          '-b',
          'foreign-spawn-branch',
          candidatePath,
        ]);
        await writeFile(
          join(candidatePath, 'foreign-spawn.txt'),
          'foreign owner\n',
        );
        return origFind.call(this, candidatePath, excludeName);
      });
    try {
      await expect(
        service.teammates.spawn({
          name: 'lock-lost-spawn',
          agentRuntime: 'controlled',
          prompt: 'Work',
          intent: 'Spawn lock lost before commit',
          worktree: { mode: 'managed', cleanup: 'delete-on-close' },
        }),
      ).rejects.toThrow(/preparation lock was lost or replaced/);
    } finally {
      spawnSpy.mockRestore();
    }
    expect(spawnTargetPath).not.toBe('');
    expect(
      (await service.teammates.list()).some((m) =>
        m.name.includes('lock-lost-spawn'),
      ),
    ).toBe(false);
    expect(
      await readFile(join(spawnTargetPath, 'foreign-spawn.txt'), 'utf8'),
    ).toBe('foreign owner\n');

    // Scenario B: Reopen — closed/deleted member's freshly prepared checkout is
    // replaced before `creationClaim.commit()`; send must reject, identity must
    // remain `closed / deleted`, and the foreign checkout must survive.
    const member = await service.teammates.spawn({
      name: 'lock-lost-reopen',
      agentRuntime: 'controlled',
      prompt: 'Initial',
      intent: 'Reopen lock lost before commit',
      worktree: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    const closed = await service.teammates.close({
      name: member.teammate.name,
      note: 'Close before reopen test',
    });
    expect(closed.teammate.repo.cleanup_state).toBe('deleted');

    let reopenTargetPath = '';
    const reopenSpy = vi
      .spyOn(AgentEntityCollectionStore.prototype, 'findManagedWorktreeOwner')
      .mockImplementationOnce(async function (
        this: InstanceType<typeof AgentEntityCollectionStore>,
        candidatePath,
        excludeName,
      ) {
        reopenTargetPath = candidatePath;
        await git(repo, [
          'worktree',
          'remove',
          '--force',
          '--force',
          candidatePath,
        ]);
        await git(repo, [
          'worktree',
          'add',
          '-q',
          '-b',
          'foreign-reopen-branch',
          candidatePath,
        ]);
        await writeFile(
          join(candidatePath, 'foreign-reopen.txt'),
          'foreign reopen owner\n',
        );
        return origFind.call(this, candidatePath, excludeName);
      });
    try {
      await expect(
        service.teammates.send({
          name: member.teammate.name,
          prompt: 'Reopen now',
        }),
      ).rejects.toThrow(/preparation lock was lost or replaced/);
    } finally {
      reopenSpy.mockRestore();
    }
    const afterReopenFail = await memberIdentity(
      fixture,
      created.team_name,
      member.teammate.name,
    );
    expect(afterReopenFail.status).toBe('closed');
    expect(afterReopenFail.worktree.cleanup_state).toBe('deleted');
    expect(
      await readFile(join(reopenTargetPath, 'foreign-reopen.txt'), 'utf8'),
    ).toBe('foreign reopen owner\n');
  });

  it('refuses to remove a foreign replacement checkout even if replaced between lock check and git worktree remove', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    const workspace = join(fixture.host.cwd, 'dispatcher-ws');
    await initGitRepo(repo);
    await mkdir(workspace, { recursive: true });

    const manager = new WorktreeManager();
    const prepared = await manager.prepare({
      dispatcherId: 'test',
      teammateName: 'tm-mid-rollback-race',
      cwd: repo,
      dispatcherWorkspace: workspace,
      request: { mode: 'managed', branch: 'dreamux/tm-mid-rollback-race' },
      holdCreationLock: true,
    });

    // Replace the checkout with a locked foreign checkout on a different admin
    // dir AFTER rollbackPreparedWorktreeLock checked the UUID and unlocked our
    // admin dir, right before `rollbackCreatedWorktree` runs Git removal.
    const origRollback = WorktreeManager.prototype.rollbackCreatedWorktree;
    const raceSpy = vi
      .spyOn(WorktreeManager.prototype, 'rollbackCreatedWorktree')
      .mockImplementationOnce(async function (
        this: WorktreeManager,
        sourceRepo,
        path,
        expectedAdminDir,
      ) {
        await git(repo, ['worktree', 'remove', '--force', path]);
        // Replace with a locked foreign checkout; single `--force` removal must
        // refuse to bypass the foreign lock and `flag: 'wx'` must not overwrite it.
        await git(repo, [
          'worktree',
          'add',
          '-q',
          '--lock',
          '--reason',
          'foreign-owner',
          '-b',
          'foreign-locked-branch',
          path,
        ]);
        await writeFile(join(path, 'foreign-locked.txt'), 'must survive\n');
        return origRollback.call(this, sourceRepo, path, expectedAdminDir);
      });
    try {
      await prepared.creationClaim!.rollback();
    } finally {
      raceSpy.mockRestore();
    }

    expect(
      await readFile(join(prepared.runtimeCwd, 'foreign-locked.txt'), 'utf8'),
    ).toBe('must survive\n');
    expect(await git(repo, ['worktree', 'list', '--porcelain'])).toContain(
      'foreign-locked-branch',
    );
    await git(repo, ['worktree', 'unlock', prepared.runtimeCwd]);
  });
});
