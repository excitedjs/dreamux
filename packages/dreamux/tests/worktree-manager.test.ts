import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TeamMateSharedWorkspace } from '../src/service/agent/types.js';
import { WorktreeManager } from '../src/service/worktree/manager.js';
import { repoWorktree } from '../src/service/worktree/repo-request.js';
import { WORKTREE_CONFIG_FILENAME } from '../src/service/worktree/setup.js';
import { TeamStore } from '../src/service/team/store.js';
import { settleTeamWorktreeCleanup } from '../src/service/team/worktree-cleanup.js';
import type { TeamRecord } from '../src/service/team/types.js';
import { dispatcherFixture, teamRequest } from './helpers/real-dispatcher.js';

const execFileAsync = promisify(execFile);

/**
 * Behavioral coverage for the worktree layer's ownership and safety contracts
 * (coverage cell G): who owns rollback of a partially-created managed worktree,
 * how `cleanup-pending` is recovered from a durable record alone, and the exact
 * bounds a `force` cleanup is confined to. Real temporary git repositories are
 * used throughout — no execa/git mocking — because these ARE the behaviors the
 * mocked scale test in `worktree-cleanup-structure.test.ts` deliberately does
 * not exercise (it proves git call SHAPE at repository scale; this proves git
 * outcome CORRECTNESS against a real checkout).
 */

/** Prepare a managed spec and create its checkout, as a record owner does. */
async function createCheckout(
  manager: WorktreeManager,
  input: Parameters<WorktreeManager['prepare']>[0],
): Promise<TeamMateSharedWorkspace> {
  const spec = await manager.prepare(input);
  await manager.materialize(
    { source_repo: spec.sourceRepo, worktree: spec.worktree },
    new AbortController().signal,
    async (worktree) => {
      spec.worktree = worktree;
    },
  );
  return spec;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout;
}

/** A real, minimal git repository with one commit on `master`/`main`. */
async function initRepo(root: string): Promise<string> {
  const repo = join(root, 'repo');
  await mkdir(repo, { recursive: true });
  await git(repo, ['init', '-q']);
  // This fixture asserts LF bytes; checkout conversion is the repository's Git policy.
  await git(repo, ['config', 'core.autocrlf', 'false']);
  await git(repo, ['config', 'user.email', 'test@example.com']);
  await git(repo, ['config', 'user.name', 'test']);
  await writeFile(join(repo, 'a.txt'), 'hello\n');
  await git(repo, ['add', 'a.txt']);
  await git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

async function pathIsDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

describe('WorktreeManager.prepare(): create-failure ownership', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dreamux-worktree-create-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('a failed `git worktree add` leaves no durable claim: no branch, no registered worktree, no directory', async () => {
    const repo = await initRepo(root);
    const workspace = join(root, 'workspace');
    await mkdir(workspace, { recursive: true });
    const manager = new WorktreeManager();

    await expect(
      createCheckout(manager, {
        dispatcherId: 'flow',
        teammateName: 'reviewer',
        cwd: repo,
        dispatcherWorkspace: workspace,
        request: { mode: 'managed', base_ref: 'refs/heads/does-not-exist' },
      }),
    ).rejects.toThrow();

    // A bad base ref fails before Git creates a branch or checkout. The
    // owning record is free to try materialization again.
    const worktreeList = await git(repo, ['worktree', 'list', '--porcelain']);
    expect(worktreeList).not.toMatch(/dreamux\/reviewer/);
    const branches = await git(repo, ['branch', '--list']);
    expect(branches).not.toMatch(/dreamux\/reviewer/);
  });

  it('ownership of a retry after a failed attempt: WorktreeManager itself, since nothing durable was claimed', async () => {
    const repo = await initRepo(root);
    const workspace = join(root, 'workspace');
    await mkdir(workspace, { recursive: true });
    const manager = new WorktreeManager();

    await expect(
      createCheckout(manager, {
        dispatcherId: 'flow',
        teammateName: 'reviewer',
        cwd: repo,
        dispatcherWorkspace: workspace,
        request: { mode: 'managed', base_ref: 'refs/heads/does-not-exist' },
      }),
    ).rejects.toThrow();

    // A clean retry with a valid base_ref succeeds without any special
    // recovery step from the caller: the failed attempt left nothing behind
    // that a retry must first undo.
    const result = await createCheckout(manager, {
      dispatcherId: 'flow',
      teammateName: 'reviewer',
      cwd: repo,
      dispatcherWorkspace: workspace,
      request: { mode: 'managed', base_ref: 'HEAD' },
    });
    expect(result.worktree.cleanup_state).toBe('managed-active');
    expect(await pathIsDirectory(result.worktree.path)).toBe(true);
  });
});

describe('WorktreeManager.prepare(): entity-based naming', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dreamux-worktree-naming-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  for (const name of ['reviewer-a1b2', 'team-reviewers-a1b2']) {
    for (const branch of [undefined, 'feature/review']) {
      it(`uses ${name} for the directory with ${branch ?? 'the default branch'}`, async () => {
        const repo = await initRepo(root);
        const workspace = join(root, 'workspace');
        await mkdir(workspace);
        const result = await createCheckout(new WorktreeManager(), {
          dispatcherId: 'test-dispatcher',
          teammateName: name,
          cwd: repo,
          dispatcherWorkspace: workspace,
          request: {
            mode: 'managed',
            ...(branch === undefined ? {} : { branch }),
          },
        });
        const expectedBranch = branch ?? `dreamux/${name}`;
        expect(basename(result.runtimeCwd)).toBe(name);
        expect(result.worktree.slug).toBe(name);
        expect(result.worktree.branch).toBe(expectedBranch);
        expect(result.worktree.cleanup).toBe('delete-on-close');
        expect(
          (await git(result.runtimeCwd, ['branch', '--show-current'])).trim(),
        ).toBe(expectedBranch);
        expect(await readFile(join(result.runtimeCwd, 'a.txt'), 'utf8')).toBe(
          'hello\n',
        );
      });
    }
  }
});

describe('settleTeamWorktreeCleanup(): cleanup-pending is record-only recovery', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dreamux-worktree-pending-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function baseTeamInput(input: {
    teamId: string;
    worktree: TeamRecord['worktree'];
    force: boolean;
  }): Omit<
    TeamRecord,
    'version' | 'created_at' | 'updated_at' | 'worktree_cleanup_force'
  > {
    return {
      dispatcher_id: 'flow',
      team_id: input.teamId,
      name: input.teamId,
      repo_cwd: input.worktree.path,
      source_repo: null,
      leader_name: `tl-${input.teamId}-abcd`,
      leader_agent_runtime: 'codex',
      leader_identity_prompt: null,
      leader_skill_sources: [],
      runtime_cwd: input.worktree.path,
      worktree: input.worktree,
      status: 'closed',
      intent: 'ship the feature',
      closed_at: Date.now(),
      close_note: 'dissolved',
      create_request_id: null,
      create_payload_hash: null,
    };
  }

  it('reclaims a cleanup-pending managed worktree from the record alone, without ever constructing a TeamService', async () => {
    const repo = await initRepo(root);
    const workspace = join(root, 'workspace');
    await mkdir(workspace, { recursive: true });
    const manager = new WorktreeManager();
    const prepared = await createCheckout(manager, {
      dispatcherId: 'flow',
      teammateName: 'team-alpha',
      cwd: repo,
      dispatcherWorkspace: workspace,
      request: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    expect(await pathIsDirectory(prepared.worktree.path)).toBe(true);

    const teamStoreRoot = join(root, 'state', 'team');
    const store = new TeamStore({ root: teamStoreRoot, dispatcherId: 'flow' });
    const handle = await store.acquire('team-alpha');
    const created = await handle.create(
      baseTeamInput({
        teamId: 'team-alpha',
        worktree: { ...prepared.worktree, cleanup_state: 'cleanup-pending' },
        force: false,
      }),
    );
    expect(created).not.toBeNull();

    await settleTeamWorktreeCleanup(handle, manager);
    await handle.release();

    // The physical checkout is gone…
    expect(await pathIsDirectory(prepared.worktree.path)).toBe(false);
    // …and the ONLY durable fact — the record — reflects it. Nothing else
    // was ever consulted or written.
    const settled = await store.get('team-alpha');
    expect(settled!.worktree.cleanup_state).toBe('deleted');
    expect(settled!.worktree.cleanup_error).toBeNull();
  });

  it('is a no-op for a record that is not cleanup-pending (idempotent, never re-derives work)', async () => {
    const repo = await initRepo(root);
    const teamStoreRoot = join(root, 'state', 'team');
    const store = new TeamStore({ root: teamStoreRoot, dispatcherId: 'flow' });
    const handle = await store.acquire('team-beta');
    const created = await handle.create(
      baseTeamInput({
        teamId: 'team-beta',
        worktree: {
          mode: 'reuse-cwd',
          slug: null,
          path: repo,
          branch: null,
          base_ref: null,
          cleanup: 'keep',
          cleanup_state: 'not-managed',
          cleanup_error: null,
        },
        force: false,
      }),
    );
    expect(created).not.toBeNull();

    const manager = new WorktreeManager();
    const cleanup = vi.spyOn(manager, 'cleanup');
    const update = vi.spyOn(handle, 'update');
    await settleTeamWorktreeCleanup(handle, manager);
    expect(cleanup).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    await handle.release();

    const after = await store.get('team-beta');
    expect(after!.updated_at).toBe(created!.updated_at);
    expect(after!.worktree.cleanup_state).toBe('not-managed');
  });

  it('reclaims a dirty pending checkout using durable force authorization and clears it', async () => {
    const repo = await initRepo(root);
    const workspace = join(root, 'workspace');
    await mkdir(workspace);
    const manager = new WorktreeManager();
    const prepared = await createCheckout(manager, {
      dispatcherId: 'flow',
      teammateName: 'team-force',
      cwd: repo,
      dispatcherWorkspace: workspace,
      request: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    await writeFile(
      join(prepared.runtimeCwd, 'untracked.txt'),
      'authorized discard\n',
    );
    const store = new TeamStore({
      root: join(root, 'state', 'team'),
      dispatcherId: 'flow',
    });
    const handle = await store.acquire('team-force');
    await handle.create({
      ...baseTeamInput({
        teamId: 'team-force',
        worktree: { ...prepared.worktree, cleanup_state: 'cleanup-pending' },
        force: true,
      }),
      repo_cwd: repo,
      source_repo: repo,
    });
    await handle.update({ cleanupForce: true });
    await handle.release();
    const recoveryStore = new TeamStore({
      root: join(root, 'state', 'team'),
      dispatcherId: 'flow',
    });
    const recovered = await recoveryStore.acquire('team-force');
    expect(recovered.current?.worktree_cleanup_force).toBe(true);
    await settleTeamWorktreeCleanup(recovered, manager);
    await recovered.release();
    expect(await pathIsDirectory(prepared.runtimeCwd)).toBe(false);
    expect(await recoveryStore.get('team-force')).toMatchObject({
      worktree_cleanup_force: false,
      worktree: { cleanup_state: 'deleted', cleanup_error: null },
    });
  });

  it('leaves pending cleanup and force authorization unchanged when reclaim refuses an unrelated repository', async () => {
    const repo = await initRepo(root);
    const unrelated = await initRepo(join(root, 'unrelated'));
    const store = new TeamStore({
      root: join(root, 'state', 'team'),
      dispatcherId: 'flow',
    });
    const handle = await store.acquire('team-retry');
    await handle.create({
      ...baseTeamInput({
        teamId: 'team-retry',
        force: true,
        worktree: {
          mode: 'managed',
          slug: 'team-retry',
          path: unrelated,
          branch: 'dreamux/team-retry',
          base_ref: 'HEAD',
          cleanup: 'delete-on-close',
          cleanup_state: 'cleanup-pending',
          cleanup_error: null,
        },
      }),
      repo_cwd: repo,
      source_repo: repo,
    });
    await handle.update({ cleanupForce: true });
    const recordPath = join(store.teamRoot('team-retry'), 'record.json');
    const before = await readFile(recordPath, 'utf8');
    await expect(
      settleTeamWorktreeCleanup(handle, new WorktreeManager()),
    ).rejects.toThrow(/not a registered worktree/);
    expect(await readFile(recordPath, 'utf8')).toBe(before);
    expect(handle.current).toMatchObject({
      worktree_cleanup_force: true,
      worktree: { cleanup_state: 'cleanup-pending' },
    });
    expect(await pathIsDirectory(unrelated)).toBe(true);
    await handle.release();
  });
});

describe('WorktreeManager: force cleanup bounds', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dreamux-worktree-force-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('refuses to force-remove the source repository itself, even when named as the worktree path', async () => {
    const repo = await initRepo(root);
    const manager = new WorktreeManager();
    const identity = {
      source_cwd: repo,
      source_repo: repo,
      worktree: {
        mode: 'managed' as const,
        slug: 'x',
        // The worktree "path" is (incorrectly, or maliciously) the repo root
        // itself — the exact case the containment check exists to catch.
        path: repo,
        branch: 'dreamux/x',
        base_ref: 'HEAD',
        cleanup: 'delete-on-close' as const,
        cleanup_state: 'managed-active' as const,
        cleanup_error: null,
      },
    };
    const result = await manager.cleanup(identity, { force: true });
    expect(result.cleanup_state).toBe('retained-error');
    expect(result.cleanup_error).toMatch(
      /refusing to remove the source repository/,
    );
    // The repo is untouched: still a readable git repo with its commit.
    expect(await pathIsDirectory(repo)).toBe(true);
    expect((await git(repo, ['log', '--oneline'])).trim()).not.toBe('');
  });

  it('refuses to force-remove a path that is not a registered worktree of the source repo', async () => {
    const repo = await initRepo(root);
    // An unrelated, but otherwise perfectly clean, second git repository — not
    // a worktree of `repo` at all. This is the "never a reused cwd / never
    // some other checkout" bound: a clean unrelated git directory must not be
    // treated as this Team's own managed checkout just because its identity
    // claims `mode: managed`.
    const decoy = await initRepo(join(root, 'decoy-root'));

    const manager = new WorktreeManager();
    const identity = {
      source_cwd: repo,
      source_repo: repo,
      worktree: {
        mode: 'managed' as const,
        slug: 'x',
        path: decoy,
        branch: 'dreamux/x',
        base_ref: 'HEAD',
        cleanup: 'delete-on-close' as const,
        cleanup_state: 'managed-active' as const,
        cleanup_error: null,
      },
    };
    const result = await manager.cleanup(identity, { force: true });
    expect(result.cleanup_state).toBe('retained-error');
    expect(result.cleanup_error).toMatch(/not a registered worktree of/);
    // The decoy repo is untouched.
    expect(await pathIsDirectory(decoy)).toBe(true);
    expect((await git(decoy, ['log', '--oneline'])).trim()).not.toBe('');
  });

  it('a dirty managed worktree is retained without force, and only force discards it', async () => {
    const repo = await initRepo(root);
    const workspace = join(root, 'workspace');
    await mkdir(workspace, { recursive: true });
    const manager = new WorktreeManager();
    const prepared = await createCheckout(manager, {
      dispatcherId: 'flow',
      teammateName: 'reviewer',
      cwd: repo,
      dispatcherWorkspace: workspace,
      request: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    // Uncommitted work the operator has not authorized losing.
    await writeFile(join(prepared.worktree.path, 'untracked.txt'), 'wip\n');

    const identity = {
      source_cwd: repo,
      source_repo: repo,
      worktree: prepared.worktree,
    };
    const blocked = await manager.cleanup(identity);
    expect(blocked.cleanup_state).toBe('retained-dirty');
    expect(await pathIsDirectory(prepared.worktree.path)).toBe(true);
    expect(
      await readFile(join(prepared.worktree.path, 'untracked.txt'), 'utf8'),
    ).toBe('wip\n');

    const forced = await manager.cleanup(identity, { force: true });
    expect(forced.cleanup_state).toBe('deleted');
    expect(await pathIsDirectory(prepared.worktree.path)).toBe(false);
    expect(await readFile(join(repo, 'a.txt'), 'utf8')).toBe('hello\n');
    expect((await git(repo, ['log', '--oneline'])).trim()).not.toBe('');
    expect(
      (await git(repo, ['branch', '--list', prepared.worktree.branch!])).trim(),
    ).not.toBe('');
  });
});

describe('WorktreeManager: reuse-cwd safety', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dreamux-worktree-reuse-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('cleanup() never deletes a reuse-cwd workspace, with or without force', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'dreamux-reuse-target-'));
    await writeFile(join(workspace, 'keep.txt'), 'do not delete me\n');
    const manager = new WorktreeManager();
    const identity = {
      source_cwd: workspace,
      source_repo: null,
      worktree: {
        mode: 'reuse-cwd' as const,
        slug: null,
        path: workspace,
        branch: null,
        base_ref: null,
        cleanup: 'delete-on-close' as const, // even an (unusual) delete request…
        cleanup_state: 'not-managed' as const,
        cleanup_error: null,
      },
    };

    const withoutForce = await manager.cleanup(identity);
    expect(withoutForce).toEqual(identity.worktree);
    expect(await pathIsDirectory(workspace)).toBe(true);

    const withForce = await manager.cleanup(identity, { force: true });
    expect(withForce).toEqual(identity.worktree);
    expect(await pathIsDirectory(workspace)).toBe(true);
    expect(await readFile(join(workspace, 'keep.txt'), 'utf8')).toBe(
      'do not delete me\n',
    );

    await rm(workspace, { recursive: true, force: true });
  });
});

describe('WorktreeManager: nested linked-worktree source_repo resolution', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dreamux-worktree-nested-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('uses main repository setup and the linked checkout base ref for an explicit linked repo path', async () => {
    const repo = await initRepo(root);
    const linked = join(root, 'linked');
    const workspace = join(root, 'workspace');
    await mkdir(workspace);
    await git(repo, ['worktree', 'add', '--detach', linked, 'HEAD']);
    await git(linked, ['commit', '--allow-empty', '-m', 'linked commit']);
    const linkedHead = (await git(linked, ['rev-parse', 'HEAD'])).trim();

    const writeSetup = (dir: string, output: string) =>
      writeFile(
        join(dir, WORKTREE_CONFIG_FILENAME),
        JSON.stringify({
          setup: {
            script: `"${process.execPath}" -e "require('node:fs').writeFileSync('${output}', process.env.DREAMUX_SOURCE_REPO)"`,
          },
        }),
      );
    await writeSetup(repo, 'main-setup.txt');
    await writeSetup(linked, 'linked-setup.txt');

    const request = repoWorktree({
      mode: 'managed',
      path: linked,
      base_ref: 'HEAD',
    })!;
    const checkout = await createCheckout(new WorktreeManager(), {
      dispatcherId: 'flow',
      teammateName: 'explicit-linked',
      cwd: request.cwd!,
      dispatcherWorkspace: workspace,
      request: request.worktree,
    });

    const mainRoot = await realpath(repo);
    expect(await realpath(checkout.sourceRepo!)).toBe(mainRoot);
    const setupSource = await readFile(
      join(checkout.runtimeCwd, 'main-setup.txt'),
      'utf8',
    );
    expect(await realpath(setupSource)).toBe(mainRoot);
    expect(checkout.worktree.base_ref).toBe(linkedHead);
    expect((await git(checkout.runtimeCwd, ['rev-parse', 'HEAD'])).trim()).toBe(
      linkedHead,
    );
  });

  it('persists main repo as source_repo while branching from parent linked worktree HEAD, so child cleanup succeeds after parent deletion', async () => {
    const repo = await initRepo(root);
    const workspace = join(root, 'workspace');
    await mkdir(workspace, { recursive: true });
    const manager = new WorktreeManager();

    const parent = await createCheckout(manager, {
      dispatcherId: 'flow',
      teammateName: 'worker-a',
      cwd: repo,
      dispatcherWorkspace: workspace,
      request: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    await writeFile(join(parent.runtimeCwd, 'parent.txt'), 'from-parent\n');
    await git(parent.runtimeCwd, ['add', 'parent.txt']);
    await git(parent.runtimeCwd, ['commit', '-q', '-m', 'parent commit']);
    const parentHead = (
      await git(parent.runtimeCwd, ['rev-parse', 'HEAD'])
    ).trim();

    // Child created from parent's deletable linked worktree as cwd.
    const child = await createCheckout(manager, {
      dispatcherId: 'flow',
      teammateName: 'worker-b',
      cwd: parent.runtimeCwd,
      dispatcherWorkspace: workspace,
      request: { mode: 'managed', cleanup: 'delete-on-close' },
    });

    expect(await realpath(child.sourceRepo!)).toBe(await realpath(repo));
    expect(child.worktree.base_ref).toBe(parentHead);
    expect((await git(child.runtimeCwd, ['rev-parse', 'HEAD'])).trim()).toBe(
      parentHead,
    );
    expect(await readFile(join(child.runtimeCwd, 'parent.txt'), 'utf8')).toBe(
      'from-parent\n',
    );

    // Delete parent checkout first.
    const parentCleaned = await manager.cleanup({
      source_cwd: parent.sourceCwd,
      source_repo: parent.sourceRepo,
      worktree: parent.worktree,
    });
    expect(parentCleaned.cleanup_state).toBe('deleted');
    expect(await pathIsDirectory(parent.runtimeCwd)).toBe(false);

    // Child cleanup must still succeed cleanly even though parent checkout is gone.
    const childCleaned = await manager.cleanup({
      source_cwd: child.sourceCwd,
      source_repo: child.sourceRepo,
      worktree: child.worktree,
    });
    expect(childCleaned.cleanup_state).toBe('deleted');
    expect(childCleaned.cleanup_error).toBeNull();
    expect(await pathIsDirectory(child.runtimeCwd)).toBe(false);
  });

  it('supports nested managed worktrees created from a bare repository', async () => {
    const seed = await initRepo(root);
    const bare = join(root, 'origin.git');
    await git(root, ['clone', '--bare', '-q', seed, bare]);
    await git(bare, ['config', 'user.email', 'test@example.com']);
    await git(bare, ['config', 'user.name', 'test']);
    const workspace = join(root, 'workspace');
    await mkdir(workspace, { recursive: true });
    const manager = new WorktreeManager();

    const parent = await createCheckout(manager, {
      dispatcherId: 'flow',
      teammateName: 'bare-a',
      cwd: bare,
      dispatcherWorkspace: workspace,
      request: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    expect(await realpath(parent.sourceRepo!)).toBe(await realpath(bare));

    await writeFile(join(parent.runtimeCwd, 'bare-child.txt'), 'from-bare-a\n');
    await git(parent.runtimeCwd, ['add', 'bare-child.txt']);
    await git(parent.runtimeCwd, ['commit', '-q', '-m', 'bare parent commit']);
    const parentHead = (
      await git(parent.runtimeCwd, ['rev-parse', 'HEAD'])
    ).trim();

    const child = await createCheckout(manager, {
      dispatcherId: 'flow',
      teammateName: 'bare-b',
      cwd: parent.runtimeCwd,
      dispatcherWorkspace: workspace,
      request: { mode: 'managed', cleanup: 'delete-on-close' },
    });
    expect(await realpath(child.sourceRepo!)).toBe(await realpath(bare));
    expect((await git(child.runtimeCwd, ['rev-parse', 'HEAD'])).trim()).toBe(
      parentHead,
    );

    const parentCleaned = await manager.cleanup({
      source_cwd: parent.sourceCwd,
      source_repo: parent.sourceRepo,
      worktree: parent.worktree,
    });
    expect(parentCleaned.cleanup_state).toBe('deleted');

    const childCleaned = await manager.cleanup({
      source_cwd: child.sourceCwd,
      source_repo: child.sourceRepo,
      worktree: child.worktree,
    });
    expect(childCleaned.cleanup_state).toBe('deleted');
    expect(childCleaned.cleanup_error).toBeNull();
    expect(await pathIsDirectory(child.runtimeCwd)).toBe(false);
  });

  it('reopens a managed TeamMate checkout after its source linked checkout is deleted', async () => {
    const repo = await initRepo(root);
    const linked = join(root, 'linked');
    await git(repo, ['worktree', 'add', '--detach', linked, 'HEAD']);
    await git(linked, ['commit', '--allow-empty', '-m', 'linked commit']);
    const linkedHead = (await git(linked, ['rev-parse', 'HEAD'])).trim();

    const fixture = await dispatcherFixture();
    const { team_name: teamName } = await fixture.teams.createFromRequest(
      teamRequest('nested-member-reopen'),
    );
    const team = await fixture.teams.open(teamName);
    const spawned = await team.teammates.spawn({
      name: 'worker',
      intent: 'Inspect linked checkout',
      prompt: 'Inspect',
      cwd: linked,
      worktree: { mode: 'managed' },
    });
    expect(spawned.status).toBe('submitted');
    const { name, repo: child } = spawned.teammate;
    expect((await git(child.path, ['rev-parse', 'HEAD'])).trim()).toBe(
      linkedHead,
    );

    const closed = await team.teammates.close({ name, note: 'Pause work' });
    expect(closed.teammate.repo.cleanup_state).toBe('deleted');
    expect(await pathIsDirectory(child.path)).toBe(false);
    await git(repo, ['worktree', 'remove', linked]);
    expect(await pathIsDirectory(linked)).toBe(false);

    const reopened = await team.teammates.send({ name, prompt: 'Continue' });
    expect(reopened.status).toBe('submitted');
    expect(reopened.teammate.repo).toMatchObject({
      path: child.path,
      branch: child.branch,
      cleanup_state: 'managed-active',
    });
    expect((await git(child.path, ['rev-parse', 'HEAD'])).trim()).toBe(
      linkedHead,
    );
  });
});
