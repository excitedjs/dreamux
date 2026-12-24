import { execFile } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

import { teamCreatePayloadHash } from '../src/service/team/create-request.js';
import { normalizeAgentOptions } from '../src/service/workflow-service/protocol.js';
import { dispatcherFixture, teamRequest } from './helpers/real-dispatcher.js';

type Fixture = Awaited<ReturnType<typeof dispatcherFixture>>;
const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd })).stdout;
}

async function initGitRepo(dir: string) {
  await mkdir(dir, { recursive: true });
  await git(dir, ['init', '-q']);
  await git(dir, ['config', 'core.autocrlf', 'false']);
  await git(dir, ['config', 'user.name', 'Test']);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(dir, 'tracked.txt'), 'initial\n');
  await git(dir, ['add', 'tracked.txt']);
  await git(dir, ['commit', '-q', '-m', 'initial']);
}

async function managedTeam(fixture: Fixture, repo: string) {
  const request = teamRequest('wf-worktrees');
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
  return { created, service: await fixture.teams.open(created.team_name) };
}

function nodeScript(js: string): string {
  const encoded = Buffer.from(js, 'utf8').toString('base64');
  return `"${process.execPath}" -e "eval(Buffer.from('${encoded}','base64').toString())"`;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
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

  it('isolates a Dispatcher Workflow agent from the dispatcher checkout and removes its worktree on completion', async () => {
    const { host, provider } = await dispatcherFixture();
    await initGitRepo(host.cwd);
    await host.start();
    const run = await host.workflows.run({
      script: `
        export const meta = { name: 'isolated', description: 'Dispatcher worktree' };
        return await agent('work alone', { label: 'wf-dispatch', isolation: 'worktree' });
      `,
    });
    await expect
      .poll(() => provider.runtimes[0]?.submissions.length, { timeout: 10_000 })
      .toBe(1);
    const agent = provider.runtimes[0]!;
    const checkout = agent.context.cwd;
    expect(checkout).not.toBe(host.cwd);
    const branch = (await git(checkout, ['branch', '--show-current'])).trim();
    expect(branch).toMatch(/^dreamux\/.*wf-dispatch/);
    const head = await git(host.cwd, ['rev-parse', 'HEAD']);
    expect(await git(checkout, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(host.cwd, ['worktree', 'list', '--porcelain'])).toContain(
      `branch refs/heads/${branch}`,
    );

    agent.submissions[0]!.complete('done');
    await expect
      .poll(
        async () =>
          (await host.workflows.status({ run_id: run.run_id })).status,
        { timeout: 10_000 },
      )
      .toBe('completed');
    expect(await exists(checkout)).toBe(false);
    expect(await git(host.cwd, ['rev-parse', branch])).toBe(head);
  });

  it('isolation: "worktree" runs the agent in its own checkout, and workflow_stop ends a hanging setup and leaves no checkout', async () => {
    const fixture = await dispatcherFixture();
    const repo = join(fixture.host.cwd, 'source-repo');
    await initGitRepo(repo);
    const { created, service } = await managedTeam(fixture, repo);

    const isolated = await service.workflows.run({
      script: `
        export const meta = { name: 'isolated', description: 'One isolated agent' };
        return await agent('work alone', { label: 'wf-isolated', isolation: 'worktree' });
      `,
    });
    await expect
      .poll(() =>
        fixture.provider.runtimes.some(
          (runtime) =>
            runtime.context.cwd !== created.runtime_cwd &&
            runtime.context.cwd.includes('wf-isolated'),
        ),
      )
      .toBe(true);
    const isolatedRuntime = fixture.provider.runtimes.find((runtime) =>
      runtime.context.cwd.includes('wf-isolated'),
    )!;
    expect(
      (
        await git(isolatedRuntime.context.cwd, ['branch', '--show-current'])
      ).trim(),
    ).toMatch(/^dreamux\/.*wf-isolated/);
    await service.workflows.stop({ run_id: isolated.run_id });

    const pidFile = join(fixture.host.cwd, 'wf-grandchild.pid');
    await writeFile(
      join(repo, '.dreamux-worktree.json'),
      JSON.stringify({
        setup: {
          script: nodeScript(`
            const fs = require('node:fs');
            const cp = require('node:child_process');
            const grandchild = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
            fs.writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
            setInterval(() => {}, 1000);
          `),
        },
      }),
    );
    const runtimesBefore = fixture.provider.runtimes.length;
    const hanging = await service.workflows.run({
      script: `
        export const meta = { name: 'hanging', description: 'Setup never finishes' };
        return await agent('never starts', { label: 'wf-hanging', isolation: 'worktree' });
      `,
    });
    await expect.poll(() => exists(pidFile)).toBe(true);
    const grandchild = Number(await readFile(pidFile, 'utf8'));
    expect(isAlive(grandchild)).toBe(true);

    await service.workflows.stop({ run_id: hanging.run_id });
    await expect
      .poll(
        async () =>
          (await service.workflows.status({ run_id: hanging.run_id })).status,
      )
      .toBe('stopped');
    await expect.poll(() => isAlive(grandchild)).toBe(false);
    expect(fixture.provider.runtimes).toHaveLength(runtimesBefore);
    const registered = await git(repo, ['worktree', 'list', '--porcelain']);
    expect(registered).not.toMatch(/wf-hanging/);
  });
});
