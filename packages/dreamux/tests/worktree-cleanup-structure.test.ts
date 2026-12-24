import { afterEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  execa: vi.fn(),
}));

vi.mock('execa', () => ({ execa: mocks.execa }));

import { WorktreeManager } from '../src/service/worktree/manager.js';

const LARGE_REF_COUNT = 10_000;
const commonGitDir = join(process.cwd(), '.git');
const LARGE_REF_OUTPUT = Array.from(
  { length: LARGE_REF_COUNT },
  (_unused, index) =>
    `refs/remotes/archive/ref-${index}\0${(index + 1)
      .toString(16)
      .padStart(40, '0')}`,
).join('\n');

const identity = {
  source_cwd: process.cwd(),
  source_repo: process.cwd(),
  worktree: {
    mode: 'managed' as const,
    slug: 'team-alpha',
    path: process.cwd(),
    branch: 'dreamux/team-alpha',
    base_ref: 'HEAD',
    cleanup: 'delete-on-close' as const,
    cleanup_state: 'managed-active' as const,
    cleanup_error: null,
  },
};

afterEach(() => {
  vi.restoreAllMocks();
  mocks.execa.mockReset();
});

describe('repository-scale worktree-only cleanup', () => {
  it('does not enumerate refs or history and removes only the worktree non-force', async () => {
    mocks.execa.mockImplementation(
      async (command: unknown, rawArgs: unknown) => {
        const args = rawArgs as string[];
        switch (args[0]) {
          case 'ls-files':
          case 'status':
          case 'worktree':
            return { stdout: '' };
          case 'for-each-ref':
            return { stdout: LARGE_REF_OUTPUT };
          case 'rev-parse':
            if (args.includes('--git-common-dir')) {
              return { stdout: commonGitDir };
            }
            throw new Error('cleanup must not resolve repository refs');
          default:
            throw new Error(
              `unexpected git command: ${String(command)} ${args.join(' ')}`,
            );
        }
      },
    );

    await expect(new WorktreeManager().cleanup(identity)).resolves.toEqual({
      ...identity.worktree,
      cleanup_state: 'deleted',
      cleanup_error: null,
    });

    const calls = mocks.execa.mock.calls;
    expect(calls.map((call) => call[1])).toEqual([
      ['ls-files', '-u'],
      ['status', '--porcelain=v1', '-uall'],
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      ['worktree', 'remove', identity.worktree.path],
    ]);
    expect(calls.at(-1)?.[2]).toMatchObject({ cwd: commonGitDir });
    expect(LARGE_REF_OUTPUT.split('\n')).toHaveLength(LARGE_REF_COUNT);
    expect(
      calls.filter((call) => (call[1] as string[])[0] === 'for-each-ref'),
    ).toHaveLength(0);
    expect(
      calls.filter((call) =>
        ['rev-list', 'merge-base', 'log'].includes((call[1] as string[])[0]!),
      ),
    ).toHaveLength(0);
    expect(
      calls.filter((call) =>
        ['branch', 'update-ref'].includes((call[1] as string[])[0]!),
      ),
    ).toHaveLength(0);
    for (const call of calls) {
      expect(call[2]).not.toHaveProperty('input');
      expect(call[1]).not.toContain('--force');
      expect(call[1]).not.toContain('-D');
    }
  });

  it('skips dirty and unmerged scans during forced removal', async () => {
    const worktreePath = join(process.cwd(), 'src');
    const forcedIdentity = {
      ...identity,
      worktree: { ...identity.worktree, path: worktreePath },
    };
    mocks.execa.mockImplementation(
      async (command: unknown, rawArgs: unknown) => {
        const args = rawArgs as string[];
        switch (args[0]) {
          case 'worktree':
            return {
              stdout: args[1] === 'list' ? `worktree ${worktreePath}\n` : '',
            };
          case 'rev-parse':
            if (args.includes('--git-common-dir')) {
              return { stdout: commonGitDir };
            }
            throw new Error('cleanup must not resolve repository refs');
          default:
            throw new Error(
              `unexpected git command during forced cleanup: ${String(command)} ${args.join(' ')}`,
            );
        }
      },
    );

    await expect(
      new WorktreeManager().cleanup(forcedIdentity, { force: true }),
    ).resolves.toEqual({
      ...forcedIdentity.worktree,
      cleanup_state: 'deleted',
      cleanup_error: null,
    });

    expect(mocks.execa.mock.calls.map((call) => call[1])).toEqual([
      ['worktree', 'list', '--porcelain'],
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      ['worktree', 'remove', '--force', worktreePath],
    ]);
  });
});
