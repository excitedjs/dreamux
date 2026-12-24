import { execFile } from 'node:child_process';
import {
  access,
  chmod,
  mkdir,
  readFile,
  realpath,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { teamCreatePayloadHash } from '../src/service/team/create-request.js';
import { normalizeAgentOptions } from '../src/service/workflow-service/protocol.js';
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
  const request = teamRequest('wf-worktrees', prompt);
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

function runtimeAt(fixture: Fixture, cwd: string) {
  return fixture.provider.runtimes.find(
    (runtime) => runtime.context.cwd === cwd,
  );
}

async function waitForWorkflowStatus(
  workflows: { status(input: { run_id: string }): Promise<{ status: string }> },
  runId: string,
  expected: 'completed' | 'failed' | 'stopped',
) {
  let latest: Awaited<ReturnType<typeof workflows.status>> | undefined;
  await expect
    .poll(async () => {
      latest = await workflows.status({ run_id: runId });
      return latest.status;
    })
    .toBe(expected);
  return latest!;
}

describe('Workflow agent worktree options', { timeout: 30_000 }, () => {
  it('validates isolation shorthand and repo option in normalizeAgentOptions', () => {
    expect(normalizeAgentOptions({ isolation: 'worktree' })).toEqual({
      repo: { mode: 'managed' },
    });
    expect(
      normalizeAgentOptions({
        repo: {
          mode: 'managed',
          path: '/tmp/example',
          base_ref: 'HEAD~1',
          branch: 'feat/wf',
          cleanup: 'keep',
        },
      }),
    ).toEqual({
      repo: {
        mode: 'managed',
        path: '/tmp/example',
        base_ref: 'HEAD~1',
        branch: 'feat/wf',
        cleanup: 'keep',
      },
    });
    expect(
      normalizeAgentOptions({
        repo: { mode: 'reuse-cwd', path: '/tmp/shared' },
      }),
    ).toEqual({
      repo: { mode: 'reuse-cwd', path: '/tmp/shared' },
    });

    expect(() =>
      normalizeAgentOptions({
        isolation: 'worktree',
        repo: { mode: 'managed' },
      }),
    ).toThrow(/isolation and repo cannot both be set/);
    expect(() =>
      normalizeAgentOptions({
        isolation: 'remote' as 'worktree',
      }),
    ).toThrow(/isolation must be 'worktree'/);
    expect(() =>
      normalizeAgentOptions({
        repo: { mode: 'managed', baseRef: 'main' } as never,
      }),
    ).toThrow(/baseRef|additional/i);
    expect(() =>
      normalizeAgentOptions({
        repo: { mode: 'managed', branch: 'b'.repeat(257) },
      }),
    ).toThrow(/256|length|maxLength/i);
    expect(() =>
      normalizeAgentOptions({
        repo: { mode: 'managed', base_ref: 'r'.repeat(257) },
      }),
    ).toThrow(/256|length|maxLength/i);
    expect(() =>
      normalizeAgentOptions({
        repo: { mode: 'managed', path: 'p'.repeat(4097) },
      }),
    ).toThrow(/4096|length|maxLength/i);
    expect(() =>
      normalizeAgentOptions({
        repo: { mode: 'reuse-cwd', cleanup: 'keep' } as never,
      }),
    ).toThrow(/only accepted for a managed repository/);
    expect(() =>
      normalizeAgentOptions({
        repo: { mode: 'managed', path: '   ' },
      }),
    ).toThrow(/non-empty string/);
  });

  it('supports isolation shorthand, explicit repo, retention, and Team dissolve cleanup in Team-scoped workflows', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    const siblingRepo = join(fixture.host.cwd, 'sibling-repo');
    const reuseDir = join(fixture.host.cwd, 'reuse-dir');
    await initGitRepo(repo, 'main.txt');
    await initGitRepo(siblingRepo, 'sibling.txt');
    await mkdir(reuseDir, { recursive: true });

    const { created, service } = await managedTeam(fixture, repo);
    await writeFile(join(created.runtime_cwd, 'team-step.txt'), 'v2\n');
    await git(created.runtime_cwd, ['add', 'team-step.txt']);
    await git(created.runtime_cwd, ['commit', '-q', '-m', 'team head']);
    const teamHead = (
      await git(created.runtime_cwd, ['rev-parse', 'HEAD'])
    ).trim();

    const script = `
      export const meta = {
        name: 'worktree-variants',
        description: 'Run isolated and explicit-repo workflow agents',
        phases: [{ title: 'work' }],
      };
      phase('work');
      const [cleanRes, dirtyRes, siblingRes, reuseRes] = await parallel([
        () => agent('clean work', { label: 'wf-clean', phase: 'work', isolation: 'worktree' }),
        () => agent('dirty work', { label: 'wf-dirty', phase: 'work', isolation: 'worktree' }),
        () => agent('sibling work', {
          label: 'wf-sibling',
          phase: 'work',
          repo: {
            mode: 'managed',
            path: args.siblingRepo,
            branch: 'wf-sibling-branch',
            cleanup: 'keep',
          },
        }),
        () => agent('reuse work', {
          label: 'wf-reuse',
          phase: 'work',
          repo: { mode: 'reuse-cwd', path: args.reuseDir },
        }),
      ]);
      return { cleanRes, dirtyRes, siblingRes, reuseRes };
    `;

    const accepted = await service.workflows.run({
      script,
      args: { siblingRepo, reuseDir },
      max_concurrency: 4,
    });

    await expect
      .poll(async () => {
        const snap = await service.workflows.status({
          run_id: accepted.run_id,
        });
        return snap.agents.filter((a) => a.name !== null).length;
      })
      .toBe(4);

    const runningSnap = await service.workflows.status({
      run_id: accepted.run_id,
    });
    const byLabel = new Map(runningSnap.agents.map((a) => [a.label!, a.name!]));
    const cleanName = byLabel.get('wf-clean')!;
    const dirtyName = byLabel.get('wf-dirty')!;
    const siblingName = byLabel.get('wf-sibling')!;
    const reuseName = byLabel.get('wf-reuse')!;

    const cleanStatus = await service.teammates.status(cleanName);
    const dirtyStatus = await service.teammates.status(dirtyName);
    const siblingStatus = await service.teammates.status(siblingName);
    const reuseStatus = await service.teammates.status(reuseName);

    for (const status of [
      cleanStatus,
      dirtyStatus,
      siblingStatus,
      reuseStatus,
    ]) {
      await expect
        .poll(
          () => runtimeAt(fixture, status.repo.path)?.submissions.length ?? 0,
        )
        .toBe(1);
    }

    // Clean and dirty agents both branch from Team HEAD in isolated worktrees.
    expect(cleanStatus.repo.mode).toBe('managed');
    expect(cleanStatus.repo.path).not.toBe(created.runtime_cwd);
    expect(
      (await git(cleanStatus.repo.path, ['rev-parse', 'HEAD'])).trim(),
    ).toBe(teamHead);
    expect(dirtyStatus.repo.mode).toBe('managed');
    expect(dirtyStatus.repo.path).not.toBe(cleanStatus.repo.path);
    expect(
      (await git(dirtyStatus.repo.path, ['rev-parse', 'HEAD'])).trim(),
    ).toBe(teamHead);

    // Sibling repo and reuse-cwd agents target their respective directories.
    expect(siblingStatus.repo.mode).toBe('managed');
    expect(siblingStatus.repo.branch).toBe('wf-sibling-branch');
    expect(siblingStatus.repo.cleanup).toBe('keep');
    expect(await realpath(siblingStatus.repo.source_repo!)).toBe(
      await realpath(siblingRepo),
    );
    await expect(
      access(join(siblingStatus.repo.path, 'sibling.txt')),
    ).resolves.toBeUndefined();
    await expect(
      access(join(siblingStatus.repo.path, 'main.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await realpath(reuseStatus.repo.path)).toBe(
      await realpath(reuseDir),
    );
    expect(reuseStatus.repo.mode).toBe('reuse-cwd');

    // Leave a commit + dirty file in the dirty workflow agent's worktree.
    await writeFile(join(dirtyStatus.repo.path, 'output.txt'), 'committed\n');
    await git(dirtyStatus.repo.path, ['add', 'output.txt']);
    await git(dirtyStatus.repo.path, ['commit', '-q', '-m', 'workflow output']);
    const dirtyCommit = (
      await git(dirtyStatus.repo.path, ['rev-parse', 'HEAD'])
    ).trim();
    await writeFile(join(dirtyStatus.repo.path, 'scratch.txt'), 'untracked\n');

    // Complete all four workflow agents.
    runtimeAt(fixture, cleanStatus.repo.path)!.submissions[0]!.complete(
      'clean-ok',
    );
    runtimeAt(fixture, dirtyStatus.repo.path)!.submissions[0]!.complete(
      'dirty-ok',
    );
    runtimeAt(fixture, siblingStatus.repo.path)!.submissions[0]!.complete(
      'sibling-ok',
    );
    runtimeAt(fixture, reuseStatus.repo.path)!.submissions[0]!.complete(
      'reuse-ok',
    );

    await waitForWorkflowStatus(
      service.workflows,
      accepted.run_id,
      'completed',
    );

    // Clean worktree was deleted on workflow close; dirty was retained; keep and reuse preserved.
    const cleanAfter = await service.teammates.status(cleanName);
    expect(cleanAfter.repo.cleanup_state).toBe('deleted');
    await expect(access(cleanStatus.repo.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const dirtyAfter = await service.teammates.status(dirtyName);
    expect(dirtyAfter.repo.cleanup_state).toBe('retained-dirty');
    await expect(access(dirtyStatus.repo.path)).resolves.toBeUndefined();

    const siblingAfter = await service.teammates.status(siblingName);
    expect(siblingAfter.repo.cleanup_state).toBe('managed-active');
    await expect(access(siblingStatus.repo.path)).resolves.toBeUndefined();

    await expect(access(reuseDir)).resolves.toBeUndefined();

    // Non-forced Team dissolve blocks on the retained dirty workflow agent.
    await expect(
      service.dissolve({ note: 'Try dissolve', force: false }),
    ).rejects.toThrow(new RegExp(dirtyName));

    // Forced Team dissolve removes the retained workflow worktree while keeping
    // the sibling `keep` checkout, reuse dir, and dirty agent's branch/commit.
    const forced = await service.dissolve({
      note: 'Force dissolve',
      force: true,
    });
    expect(forced.status).toBe('submitted');

    await expect
      .poll(async () => {
        try {
          await access(dirtyStatus.repo.path);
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

    // Branch/commit from dirty workflow agent survived in source repo.
    expect(
      (await git(repo, ['rev-parse', dirtyStatus.repo.branch!])).trim(),
    ).toBe(dirtyCommit);
    await expect(access(siblingStatus.repo.path)).resolves.toBeUndefined();
    await expect(access(reuseDir)).resolves.toBeUndefined();
  });

  it('supports isolation shorthand and explicit repo in Dispatcher-scoped workflows', async () => {
    const fixture = await dispatcherFixture();
    await fixture.host.start();
    const dispatcherWorkspace = await fixture.host.workspace();
    await initGitRepo(dispatcherWorkspace, 'disp.txt');
    const externalRepo = join(fixture.host.cwd, 'external-repo');
    await initGitRepo(externalRepo, 'ext.txt');

    const script = `
      export const meta = {
        name: 'dispatcher-worktree',
        description: 'Run isolated workflow agents at Dispatcher root',
      };
      const [localRes, extRes] = await parallel([
        () => agent('local', { label: 'disp-local', isolation: 'worktree' }),
        () => agent('external', {
          label: 'disp-ext',
          repo: { mode: 'managed', path: args.externalRepo, cleanup: 'keep' },
        }),
      ]);
      return { localRes, extRes };
    `;

    const accepted = await fixture.host.workflows.run({
      script,
      args: { externalRepo },
    });

    await expect
      .poll(async () => {
        const snap = await fixture.host.workflows.status({
          run_id: accepted.run_id,
        });
        return snap.agents.filter((a) => a.name !== null).length;
      })
      .toBe(2);

    const runningSnap = await fixture.host.workflows.status({
      run_id: accepted.run_id,
    });
    const byLabel = new Map(runningSnap.agents.map((a) => [a.label!, a.name!]));
    const localName = byLabel.get('disp-local')!;
    const extName = byLabel.get('disp-ext')!;

    const localStatus = await fixture.host.teammates.status(localName);
    const extStatus = await fixture.host.teammates.status(extName);
    for (const status of [localStatus, extStatus]) {
      await expect
        .poll(
          () => runtimeAt(fixture, status.repo.path)?.submissions.length ?? 0,
        )
        .toBe(1);
    }
    expect(localStatus.repo.mode).toBe('managed');
    expect(localStatus.repo.path).not.toBe(dispatcherWorkspace);
    expect(await realpath(localStatus.repo.source_repo!)).toBe(
      await realpath(dispatcherWorkspace),
    );
    await expect(
      access(join(localStatus.repo.path, 'disp.txt')),
    ).resolves.toBeUndefined();
    expect(extStatus.repo.mode).toBe('managed');
    expect(extStatus.repo.cleanup).toBe('keep');
    expect(await realpath(extStatus.repo.source_repo!)).toBe(
      await realpath(externalRepo),
    );
    await expect(
      access(join(extStatus.repo.path, 'ext.txt')),
    ).resolves.toBeUndefined();
    await expect(
      access(join(extStatus.repo.path, 'disp.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    runtimeAt(fixture, localStatus.repo.path)!.submissions[0]!.complete(
      'ok-local',
    );
    runtimeAt(fixture, extStatus.repo.path)!.submissions[0]!.complete('ok-ext');

    await waitForWorkflowStatus(
      fixture.host.workflows,
      accepted.run_id,
      'completed',
    );

    await expect(access(localStatus.repo.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(access(extStatus.repo.path)).resolves.toBeUndefined();
  });

  it('defers workflow agent worktree deletion until after TeamLeader stops during Team dissolve', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);

    const leaderStop = deferred<void>();
    fixture.releases.push(() => leaderStop.resolve());
    fixture.provider.planNext({ stopBarrier: leaderStop.promise });
    const { created, service } = await managedTeam(fixture, repo, 'Start');
    const leaderRuntime = fixture.provider.runtimes[0]!;

    const script = `
      export const meta = {
        name: 'running-wf',
        description: 'Active workflow stopped by Team dissolve',
      };
      return await agent('long work', { label: 'wf-active', isolation: 'worktree' });
    `;
    const accepted = await service.workflows.run({ script });

    let agentName: string | null = null;
    await expect
      .poll(async () => {
        const snap = await service.workflows.status({
          run_id: accepted.run_id,
        });
        agentName = snap.agents[0]?.name ?? null;
        return agentName;
      })
      .not.toBeNull();
    const wfStatus = await service.teammates.status(agentName!);
    const wfPath = wfStatus.repo.path;
    expect(wfStatus.repo.mode).toBe('managed');
    await expect
      .poll(() => runtimeAt(fixture, wfPath)?.submissions.length ?? 0)
      .toBe(1);

    // Start forced dissolve while workflow agent is running and leader stop is blocked.
    const dissolveReceipt = await service.dissolve({
      note: 'Dissolve while workflow active',
      force: true,
    });
    expect(dissolveReceipt.status).toBe('submitted');

    // Wait until leader.stop() has been entered (meaning workflow stopAll already finished).
    await leaderRuntime.stopStarted.promise;

    // Workflow agent's worktree MUST still exist while leader is still stopping!
    await expect(access(wfPath)).resolves.toBeUndefined();

    // Release leader stop; now deferred member worktree cleanup removes both checkouts.
    leaderStop.resolve();
    await expect
      .poll(async () => {
        try {
          await access(wfPath);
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
    // Wait for Team worktree cleanup record settlement so git.exe has exited
    // before afterEach deletes `source-repo/.git` on Windows.
    await expect
      .poll(async () => (await service.status()).worktree_cleanup)
      .toBe('deleted');
  });

  it('aborts hanging foreground worktree setup immediately on Team dissolve and proves child exit + rollback', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const pidFile = join(fixture.host.cwd, 'wf-setup.pid');
    const { created, service } = await managedTeam(fixture, repo, 'Start');
    const leaderRuntime = fixture.provider.runtimes[0]!;

    // Add a cross-platform hanging foreground setup script AFTER Team creation.
    const hangCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
    )}`;
    await writeFile(
      join(repo, '.dreamux-worktree.json'),
      JSON.stringify({ setup: { script: hangCmd } }),
    );
    await git(repo, ['add', '.dreamux-worktree.json']);
    await git(repo, ['commit', '-q', '-m', 'add hanging setup']);

    const script = `
      export const meta = {
        name: 'hanging-setup-wf',
        description: 'One running agent and one agent stuck in foreground setup',
      };
      return await parallel([
        () => agent('running agent', { label: 'wf-running' }),
        () => agent('hanging setup agent', { label: 'wf-hanging', isolation: 'worktree' }),
      ]);
    `;
    await service.workflows.run({
      script,
      max_concurrency: 2,
    });

    await expect
      .poll(
        () =>
          fixture.provider.runtimes.filter(
            (r) =>
              r.context.cwd === created.runtime_cwd &&
              r.submissions.length >= 1,
          ).length,
      )
      .toBe(2);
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
      note: 'Dissolve while setup hanging',
      force: true,
    });
    expect(receipt.status).toBe('submitted');

    await leaderRuntime.stopStarted.promise;
    await service.closed;

    // Setup child PID must be dead, aborted checkout removed, and git unregistered.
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
          await access(created.runtime_cwd);
          return 'present';
        } catch {
          return 'gone';
        }
      })
      .toBe('gone');
    expect(await git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(
      'wf-hanging',
    );
  });

  it('aborts hanging foreground setup when workflow fails before any stop call', async () => {
    const fixture = await dispatcherFixture();
    await fixture.host.start();
    const dispatcherWorkspace = await fixture.host.workspace();
    await initGitRepo(dispatcherWorkspace, 'disp.txt');

    const pidFile = join(fixture.host.cwd, 'wf-fail-setup.pid');
    const hangCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
    )}`;
    await writeFile(
      join(dispatcherWorkspace, '.dreamux-worktree.json'),
      JSON.stringify({ setup: { script: hangCmd } }),
    );

    const script = `
      export const meta = {
        name: 'fail-with-hanging-setup',
        description: 'Start hanging isolated agent then throw once trigger completes',
      };
      void agent('hang', { label: 'wf-fail-hang', isolation: 'worktree' }).catch(() => null);
      await agent('trigger', { label: 'wf-fail-trigger' });
      throw new Error('script exploded while setup running');
    `;
    const accepted = await fixture.host.workflows.run({
      script,
      max_concurrency: 2,
    });

    // Wait deterministically until the setup child is alive AND trigger agent is submitted.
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
    let triggerName: string | null = null;
    await expect
      .poll(async () => {
        const snap = await fixture.host.workflows.status({
          run_id: accepted.run_id,
        });
        triggerName =
          snap.agents.find((a) => a.label === 'wf-fail-trigger')?.name ?? null;
        return triggerName;
      })
      .not.toBeNull();
    const triggerStatus = await fixture.host.teammates.status(triggerName!);
    await expect
      .poll(
        () =>
          fixture.provider.runtimes.filter(
            (r) =>
              r.context.cwd === triggerStatus.repo.path &&
              r.submissions.length >= 1,
          ).length,
      )
      .toBeGreaterThanOrEqual(1);

    // Complete trigger so the workflow script throws -> enters `failed` while setup is live.
    const triggerRuntime = fixture.provider.runtimes.find(
      (r) =>
        r.context.cwd === triggerStatus.repo.path &&
        r.inputs.some((t) => t.includes('trigger')),
    )!;
    triggerRuntime.submissions[0]!.complete('go');

    await waitForWorkflowStatus(
      fixture.host.workflows,
      accepted.run_id,
      'failed',
    );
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
    expect(
      await git(dispatcherWorkspace, ['worktree', 'list', '--porcelain']),
    ).not.toContain('wf-fail-hang');
  });

  it.each(['workflow_stop', 'natural_complete'] as const)(
    'defers workflow agent worktree cleanup until after leader stop when %s already started before dissolve',
    async (mode) => {
      const fixture = await dispatcherFixture();
      const repo = join(fixture.host.cwd, 'source-repo');
      await initGitRepo(repo);

      const leaderStop = deferred<void>();
      const agentStop = deferred<void>();
      fixture.releases.push(() => {
        agentStop.resolve();
        leaderStop.resolve();
      });
      fixture.provider.planNext({ stopBarrier: leaderStop.promise });
      const { created, service } = await managedTeam(fixture, repo, 'Start');
      const leaderRuntime = fixture.provider.runtimes[0]!;

      fixture.provider.planNext({ stopBarrier: agentStop.promise });
      const script = `
        export const meta = {
          name: 'race-finalize',
          description: 'Race workflow finalize against Team dissolve',
        };
        return await agent('work', { label: 'wf-race', isolation: 'worktree' });
      `;
      const accepted = await service.workflows.run({ script });

      let agentName: string | null = null;
      await expect
        .poll(async () => {
          const snap = await service.workflows.status({
            run_id: accepted.run_id,
          });
          agentName = snap.agents[0]?.name ?? null;
          return agentName;
        })
        .not.toBeNull();
      const wfStatus = await service.teammates.status(agentName!);
      const wfPath = wfStatus.repo.path;
      await expect
        .poll(() => runtimeAt(fixture, wfPath)?.submissions.length ?? 0)
        .toBe(1);
      const wfRuntime = runtimeAt(fixture, wfPath)!;

      // Start workflow_stop or natural completion so finalize enters handle.close() / runtime.stop().
      let stopPromise: Promise<unknown> | null = null;
      if (mode === 'workflow_stop') {
        stopPromise = service.workflows.stop({ run_id: accepted.run_id });
      } else {
        wfRuntime.submissions[0]!.complete('done');
      }
      await wfRuntime.stopStarted.promise;

      // Dissolve arrives while the workflow agent is still blocked in runtime.stop().
      const dissolveReceipt = await service.dissolve({
        note: 'Dissolve during workflow finalize',
        force: true,
      });
      expect(dissolveReceipt.status).toBe('submitted');
      await expect
        .poll(async () => (await service.status()).status)
        .toBe('closed');

      // Release agent stop; workflow finalize must observe the committed closed Team record and skip deletion.
      agentStop.resolve();
      if (stopPromise !== null) await stopPromise;
      await leaderRuntime.stopStarted.promise;
      await expect(access(wfPath)).resolves.toBeUndefined();

      // Release leader stop; now post-stop cleanup removes both checkouts.
      leaderStop.resolve();
      await expect
        .poll(async () => {
          try {
            await access(wfPath);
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
      // Wait for Team worktree cleanup record settlement so git.exe has exited
      // before afterEach deletes `source-repo/.git` on Windows.
      await expect
        .poll(async () => (await service.status()).worktree_cleanup)
        .toBe('deleted');
    },
  );

  it('cleans up clean worktree and retains dirty worktree on ordinary workflow_stop', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { service } = await managedTeam(fixture, repo);

    const script = `
      export const meta = {
        name: 'manual-stop',
        description: 'Verify workflow_stop cleanup semantics',
      };
      return await parallel([
        () => agent('clean', { label: 'stop-clean', isolation: 'worktree' }),
        () => agent('dirty', { label: 'stop-dirty', isolation: 'worktree' }),
      ]);
    `;
    const accepted = await service.workflows.run({
      script,
      max_concurrency: 2,
    });
    await expect
      .poll(async () => {
        const snap = await service.workflows.status({
          run_id: accepted.run_id,
        });
        return snap.agents.filter((a) => a.name !== null).length;
      })
      .toBe(2);

    const snap = await service.workflows.status({ run_id: accepted.run_id });
    const byLabel = new Map(snap.agents.map((a) => [a.label!, a.name!]));
    const cleanName = byLabel.get('stop-clean')!;
    const dirtyName = byLabel.get('stop-dirty')!;
    const cleanStatus = await service.teammates.status(cleanName);
    const dirtyStatus = await service.teammates.status(dirtyName);
    await expect
      .poll(
        () =>
          runtimeAt(fixture, cleanStatus.repo.path)?.submissions.length ?? 0,
      )
      .toBe(1);
    await expect
      .poll(
        () =>
          runtimeAt(fixture, dirtyStatus.repo.path)?.submissions.length ?? 0,
      )
      .toBe(1);

    await writeFile(join(dirtyStatus.repo.path, 'wip.txt'), 'uncommitted\n');

    const stopped = await service.workflows.stop({ run_id: accepted.run_id });
    expect(stopped.status).toBe('stopped');

    expect((await service.teammates.status(cleanName)).repo.cleanup_state).toBe(
      'deleted',
    );
    await expect(access(cleanStatus.repo.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect((await service.teammates.status(dirtyName)).repo.cleanup_state).toBe(
      'retained-dirty',
    );
    await expect(access(dirtyStatus.repo.path)).resolves.toBeUndefined();
  });

  it('cleans up managed worktree when Host stops during Dispatcher workflow createLocked', async () => {
    const fixture = await dispatcherFixture();
    await fixture.host.start();
    const dispatcherWorkspace = await fixture.host.workspace();
    await initGitRepo(dispatcherWorkspace, 'disp.txt');

    const entered = deferred<void>();
    const release = deferred<void>();
    fixture.releases.push(() => release.resolve());
    fixture.host.hooks.teammateLaunch.tapPromise('hold-wf-create', async () => {
      entered.resolve();
      await release.promise;
    });

    const { TeammateCollection } =
      await import('../src/service/agent/index.js');
    const members = fixture.host.teammates;
    expect(members).toBeInstanceOf(TeammateCollection);

    const createPromise = (members as InstanceType<typeof TeammateCollection>)
      .createLocked({
        name: 'host-stop-wf',
        agentRuntime: 'controlled',
        prompt: 'Work',
        intent: 'Host stop mid-create',
        worktree: { mode: 'managed', cleanup: 'delete-on-close' },
      })
      .catch((err: unknown) => err);

    await entered.promise;
    const closing = fixture.host.close();
    release.resolve();

    const err = await createPromise;
    expect(err).toMatchObject({ code: 'SERVER_SHUTTING_DOWN' });
    await closing;

    // Verify no orphaned managed-active worktree remains in dispatcher workspace.
    const worktreesOut = await git(dispatcherWorkspace, [
      'worktree',
      'list',
      '--porcelain',
    ]);
    expect(worktreesOut).not.toContain('host-stop-wf');
  });

  it('cancels a hanging git worktree add post-checkout hook on Team dissolve and cleans up the partial checkout', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);

    const { created, service } = await managedTeam(fixture, repo, 'Start');
    const leaderRuntime = fixture.provider.runtimes[0]!;

    // Install a hanging `post-checkout` hook AFTER Team creation so only the
    // workflow agent's `git worktree add` hits it.
    const pidFile = join(fixture.host.cwd, 'git-hook.pid');
    const hookPath = join(repo, '.git', 'hooks', 'post-checkout');
    await mkdir(join(repo, '.git', 'hooks'), { recursive: true });
    await writeFile(
      hookPath,
      `#!/usr/bin/env sh\nexec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
      )}\n`,
    );
    await chmod(hookPath, 0o755);

    let abortedHookCheckout: string | null = null;
    const origRollback = WorktreeManager.prototype.rollbackCreatedWorktree;
    const rollbackSpy = vi
      .spyOn(WorktreeManager.prototype, 'rollbackCreatedWorktree')
      .mockImplementation(async function (
        this: WorktreeManager,
        r,
        p,
        expectedAdminDir,
      ) {
        abortedHookCheckout = p;
        return origRollback.call(this, r, p, expectedAdminDir);
      });

    try {
      const script = `
        export const meta = {
          name: 'hanging-git-hook',
          description: 'git worktree add hangs inside post-checkout hook',
        };
        return await agent('hook hang', { label: 'wf-hook-hang', isolation: 'worktree' });
      `;
      await service.workflows.run({ script });

      let hookPid = 0;
      await expect
        .poll(async () => {
          try {
            hookPid = Number((await readFile(pidFile, 'utf8')).trim());
            return hookPid > 0;
          } catch {
            return false;
          }
        })
        .toBe(true);

      const receipt = await service.dissolve({
        note: 'Dissolve during hanging git post-checkout hook',
        force: true,
      });
      expect(receipt.status).toBe('submitted');

      await leaderRuntime.stopStarted.promise;
      await service.closed;

      await expect
        .poll(() => {
          try {
            process.kill(hookPid, 0);
            return 'alive';
          } catch {
            return 'dead';
          }
        })
        .toBe('dead');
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
      expect(
        await git(repo, ['worktree', 'list', '--porcelain']),
      ).not.toContain('wf-hook-hang');
      expect(abortedHookCheckout).not.toBeNull();
      await expect(access(abortedHookCheckout!)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      rollbackSpy.mockRestore();
    }
  });
});
