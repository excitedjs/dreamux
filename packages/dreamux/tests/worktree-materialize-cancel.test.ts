import { execFile } from 'node:child_process';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { WorktreeManager } from '../src/service/worktree/manager.js';
import { runProcessTree } from '../src/service/worktree/process-tree.js';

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

  it('an abort ends the whole process tree before the run rejects with the abort reason', async () => {
    const pidFile = join(root, 'grandchild.pid');
    const controller = new AbortController();
    const running = runProcessTree({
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
      outputLimit: 1024,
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

    const manager = new WorktreeManager();
    const spec = await manager.prepare({
      dispatcherId: 'flow',
      teammateName: 'slow-checkout',
      cwd: repo,
      dispatcherWorkspace: workspace,
      request: { mode: 'managed' },
    });
    expect(spec.worktree.cleanup_state).toBe('deleted');
    const controller = new AbortController();
    const creating = manager.materialize(
      { source_repo: spec.sourceRepo, worktree: spec.worktree },
      controller.signal,
    );
    await expect.poll(() => exists(startedFile)).toBe(true);
    const hookPid = Number(await readFile(startedFile, 'utf8'));
    controller.abort(new Error('stopped'));
    await expect(creating).rejects.toThrow('stopped');
    await expect.poll(() => isAlive(hookPid)).toBe(false);
    expect(await exists(spec.worktree.path)).toBe(false);
    expect(await git(repo, ['worktree', 'list', '--porcelain'])).not.toMatch(
      /slow-checkout/,
    );

    await rm(hook);
    const created = await manager.materialize(
      { source_repo: spec.sourceRepo, worktree: spec.worktree },
      new AbortController().signal,
    );
    expect(created.cleanup_state).toBe('managed-active');
    expect(
      (await git(spec.worktree.path, ['branch', '--show-current'])).trim(),
    ).toBe(spec.worktree.branch);
  });
});
