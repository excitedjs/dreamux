import { execFile } from 'node:child_process';
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AgentEntityWorktreeIdentity } from '../src/service/agent/identity.js';
import { WorktreeManager } from '../src/service/worktree/manager.js';
import { runForeground } from '../src/service/worktree/foreground.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd })).stdout;
}

function nodeEval(js: string): string {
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

describe('checkout creation cancellation', { timeout: 30_000 }, () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dreamux-materialize-cancel-'));
  });

  afterEach(async () => {
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  async function managedCheckout() {
    const repo = join(root, 'repo');
    await mkdir(repo, { recursive: true });
    await git(repo, ['init', '-q']);
    await git(repo, ['config', 'core.autocrlf', 'false']);
    await git(repo, ['config', 'user.email', 'test@example.com']);
    await git(repo, ['config', 'user.name', 'test']);
    await writeFile(join(repo, 'a.txt'), 'hello\n');
    await git(repo, ['add', 'a.txt']);
    await git(repo, ['commit', '-q', '-m', 'init']);
    const workspace = join(root, 'workspace');
    await mkdir(workspace, { recursive: true });

    const manager = new WorktreeManager();
    const spec = await manager.prepare({
      dispatcherId: 'flow',
      teammateName: 'slow-checkout',
      cwd: repo,
      dispatcherWorkspace: workspace,
      request: { mode: 'managed' },
    });
    expect(spec.worktree.cleanup_state).toBe('deleted');
    const owner = {
      source_repo: repo,
      source_cwd: repo,
      worktree: spec.worktree,
    };
    const states: string[] = [];
    const persist = async (next: AgentEntityWorktreeIdentity) => {
      owner.worktree = next;
      states.push(next.cleanup_state);
    };
    return {
      manager,
      repo,
      owner,
      states,
      persist,
      path: spec.worktree.path,
      branch: spec.worktree.branch!,
    };
  }

  it('an abort ends the whole process tree before the run rejects with the abort reason', async () => {
    const pidFile = join(root, 'grandchild.pid');
    const controller = new AbortController();
    const running = runForeground({
      command: nodeEval(`
        const fs = require('node:fs');
        const cp = require('node:child_process');
        const grandchild = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
        setInterval(() => {}, 1000);
      `),
      shell: true,
      cwd: root,
      signal: controller.signal,
    });
    await expect.poll(() => exists(pidFile)).toBe(true);
    const grandchild = Number(await readFile(pidFile, 'utf8'));
    expect(isAlive(grandchild)).toBe(true);
    const reason = new Error('cancelled by test');
    controller.abort(reason);
    await expect(running).rejects.toBe(reason);
    await expect.poll(() => isAlive(grandchild)).toBe(false);
  });

  it('a cancelled git worktree add leaves no directory and no registration, and a later attempt succeeds', async () => {
    const { manager, repo, owner, path, branch, states, persist } =
      await managedCheckout();
    // A post-checkout hook that never returns stands in for a checkout that
    // takes very long: git worktree add is still running when the abort lands.
    const startedFile = join(root, 'hook.pid');
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    await writeFile(
      hook,
      `#!/bin/sh
exec ${nodeEval(`require("node:fs").writeFileSync(${JSON.stringify(startedFile)}, String(process.pid)); setInterval(() => {}, 1000);`)}
`,
    );
    await chmod(hook, 0o755);

    const controller = new AbortController();
    const creating = manager.materialize(owner, controller.signal, persist);
    await expect.poll(() => exists(startedFile)).toBe(true);
    const hookPid = Number(await readFile(startedFile, 'utf8'));
    expect(states).toEqual(['preparing']);
    controller.abort(new Error('stopped'));
    await expect(creating).rejects.toThrow('stopped');
    expect(states).toEqual(['preparing', 'deleted']);
    await expect.poll(() => isAlive(hookPid)).toBe(false);
    expect(await exists(path)).toBe(false);
    expect(await git(repo, ['worktree', 'list', '--porcelain'])).not.toMatch(
      /slow-checkout/,
    );

    await rm(hook);
    await manager.materialize(owner, new AbortController().signal, persist);
    expect(owner.worktree.cleanup_state).toBe('managed-active');
    expect((await git(path, ['branch', '--show-current'])).trim()).toBe(branch);
  });

  it.each(['directory', 'dangling symlink', 'stale registration'])(
    'refuses an existing %s before persisting and never touches it on failed-creation close',
    async (collision) => {
      const { manager, repo, owner, path, branch, states, persist } =
        await managedCheckout();
      await mkdir(dirname(path), { recursive: true });
      if (collision === 'directory') {
        await mkdir(path);
        await writeFile(join(path, 'mine'), 'mine');
      } else if (collision === 'dangling symlink') {
        await symlink(
          join(root, 'missing'),
          path,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      } else {
        // Even the exact branch and path are foreign until preparing commits.
        await git(repo, ['worktree', 'add', '-b', branch, path, 'HEAD']);
        await rm(path, { recursive: true });
      }
      const before = await git(repo, ['worktree', 'list', '--porcelain']);
      const attempt = manager.materialize(
        owner,
        new AbortController().signal,
        persist,
      );
      await expect(attempt).rejects.toThrow(path);
      await expect(attempt).rejects.toThrow(/not this record's checkout/);
      await expect(attempt).rejects.not.toThrow(/prune|--force/);
      expect(states).toEqual([]);
      await expect(manager.assessCleanup(owner)).resolves.toEqual({
        status: 'terminal',
        worktree: owner.worktree,
      });
      await expect(manager.cleanup(owner, { force: true })).resolves.toEqual(
        owner.worktree,
      );
      expect(await git(repo, ['worktree', 'list', '--porcelain'])).toBe(before);
      if (collision === 'directory') {
        expect(await readFile(join(path, 'mine'), 'utf8')).toBe('mine');
      } else if (collision === 'dangling symlink') {
        expect((await lstat(path)).isSymbolicLink()).toBe(true);
      } else {
        expect(before).toContain(`branch refs/heads/${branch}`);
        expect(await exists(path)).toBe(false);
      }
    },
  );

  it('validates setup first and an already aborted request never enters preparing', async () => {
    const { manager, repo, owner, path, states, persist } =
      await managedCheckout();
    const config = join(repo, '.dreamux-worktree.json');
    await writeFile(config, '{');
    await mkdir(path, { recursive: true });
    const reason = new Error('already closed');
    const signal = AbortSignal.abort(reason);
    await expect(manager.materialize(owner, signal, persist)).rejects.toThrow(
      /invalid.*dreamux-worktree/,
    );
    await rm(config);
    await rm(path, { recursive: true });
    await expect(manager.materialize(owner, signal, persist)).rejects.toBe(
      reason,
    );
    expect(states).toEqual([]);
  });

  it('reclaims a locked detached checkout interrupted before HEAD was set and retries at the same path', async () => {
    const { manager, repo, owner, path, branch, persist } =
      await managedCheckout();
    const other = join(root, 'other');
    await git(repo, ['worktree', 'add', '-b', 'foreign', other, 'HEAD']);
    await persist({ ...owner.worktree, cleanup_state: 'preparing' });
    await git(repo, [
      'worktree',
      'add',
      '--detach',
      '--lock',
      '--reason',
      'initializing',
      path,
      'HEAD',
    ]);
    expect(await git(repo, ['worktree', 'list', '--porcelain'])).toMatch(
      /detached\r?\nlocked initializing/,
    );
    await persist(await manager.cleanup(owner));
    expect(owner.worktree.cleanup_state).toBe('deleted');
    expect(await exists(path)).toBe(false);
    expect(await git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(
      'locked initializing',
    );
    await manager.materialize(owner, new AbortController().signal, persist);
    expect(owner.worktree.cleanup_state).toBe('managed-active');
    expect((await git(path, ['branch', '--show-current'])).trim()).toBe(branch);
    expect((await git(other, ['branch', '--show-current'])).trim()).toBe(
      'foreign',
    );
    expect(await readFile(join(other, 'a.txt'), 'utf8')).toBe('hello\n');
  });

  it('reclaims the populated checkout left by a failing post-checkout hook, retaining its branch', async () => {
    const { manager, repo, owner, path, branch, states, persist } =
      await managedCheckout();
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    await writeFile(
      hook,
      '#!/bin/sh\necho hook-failed-after-checkout >&2\nexit 1\n',
    );
    await chmod(hook, 0o755);
    await expect(
      manager.materialize(owner, new AbortController().signal, persist),
    ).rejects.toThrow(/hook-failed-after-checkout/);
    expect(states).toEqual(['preparing', 'deleted']);
    expect(await exists(path)).toBe(false);
    expect(await git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(
      branch,
    );
    expect((await git(repo, ['branch', '--list', branch])).trim()).toBe(branch);
  });

  it.each(['write failure', 'cancellation'])(
    'rolls back on activation %s even under keep',
    async (failure) => {
      const { manager, repo, owner, path, branch, states, persist } =
        await managedCheckout();
      owner.worktree.cleanup = 'keep';
      const controller = new AbortController();
      const record = join(root, 'record.json');
      const activating = manager.materialize(
        owner,
        controller.signal,
        async (next) => {
          if (next.cleanup_state === 'managed-active') {
            expect(await readFile(join(path, 'a.txt'), 'utf8')).toBe('hello\n');
            await writeFile(join(path, 'untracked'), 'incomplete setup');
            if (failure === 'write failure') {
              // Exercise an actual I/O refusal, with the prior record intact.
              await writeFile(record, JSON.stringify(next), { flag: 'wx' });
            } else {
              controller.abort(new Error('shutdown during activation'));
            }
          }
          await writeFile(record, JSON.stringify(next));
          await persist(next);
        },
      );
      await expect(activating).rejects.toThrow(
        failure === 'write failure' ? /EEXIST/ : /shutdown during activation/,
      );
      expect(states[0]).toBe('preparing');
      expect(states.at(-1)).toBe('deleted');
      expect(JSON.parse(await readFile(record, 'utf8'))).toEqual(
        owner.worktree,
      );
      expect(await exists(path)).toBe(false);
      expect(
        await git(repo, ['worktree', 'list', '--porcelain']),
      ).not.toContain(branch);
      expect((await git(repo, ['branch', '--list', branch])).trim()).toBe(
        branch,
      );
    },
  );

  it('stops surviving descendants of failed setup before rolling back the checkout', async () => {
    const { manager, repo, owner, path, states, persist } =
      await managedCheckout();
    const pidFile = join(root, 'descendant.pid');
    const script = nodeEval(`
      const cp = require('node:child_process');
      const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: process.platform === 'win32',
        stdio: 'ignore',
        windowsHide: true,
      });
      child.once('spawn', () => {
        require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
        child.unref();
        process.exitCode = 9;
      });
    `);
    await writeFile(
      join(repo, '.dreamux-worktree.json'),
      JSON.stringify({ setup: { script } }),
    );
    const cleanup = manager.cleanup.bind(manager);
    manager.cleanup = async (identity, options) => {
      expect(await exists(path)).toBe(true);
      expect(isAlive(Number(await readFile(pidFile, 'utf8')))).toBe(false);
      return cleanup(identity, options);
    };
    await expect(
      manager.materialize(owner, new AbortController().signal, persist),
    ).rejects.toThrow(/setup script failed/);
    expect(states).toEqual(['preparing', 'deleted']);
    expect(await exists(path)).toBe(false);
  });
});
