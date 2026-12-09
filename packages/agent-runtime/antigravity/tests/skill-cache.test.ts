import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import type { AgentRuntimeSkillSource } from '@excitedjs/dreamux-types';
import { afterEach, describe, expect, it } from 'vitest';

import {
  materializeAntigravitySkillCache,
  readAntigravitySkillCacheManifest,
} from '../src/skill-cache.js';

describe('materializeAntigravitySkillCache', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
    );
  });

  it('returns null when sources is empty', async () => {
    const fixture = await createFixture();
    await expect(
      materializeAntigravitySkillCache({
        cacheDir: fixture.cacheDir,
        sources: [],
      }),
    ).resolves.toBeNull();
  });

  it('publishes one copied non-symlink view for simultaneous runtime starts', async () => {
    const fixture = await createFixture();
    const target = await adapterRoot(fixture);
    const published = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        materializeAntigravitySkillCache({
          cacheDir: fixture.cacheDir,
          sources: fixture.sources,
        }),
      ),
    );
    expect(published).toEqual(
      Array.from({ length: 4 }, () => ({
        status: 'fulfilled',
        value: target,
      })),
    );
    const copiedSkill = join(target, '.agents', 'skills', 'review');
    const skillStat = await lstat(copiedSkill);
    expect(skillStat.isDirectory()).toBe(true);
    expect(skillStat.isSymbolicLink()).toBe(false);
    await expect(readFile(join(copiedSkill, 'SKILL.md'), 'utf8')).resolves.toBe(
      '---\nname: review\n---\n',
    );
    await expect(
      readFile(join(copiedSkill, 'references', 'guide.md'), 'utf8'),
    ).resolves.toBe('# Guide\n');
    await expectNoLeftovers(dirname(target));
  });

  it('converges when a concurrent valid winner occupies the target directory', async () => {
    const fixture = await createFixture();
    const target = await adapterRoot(fixture);
    const firstReady = deferred();
    const releaseFirst = deferred();
    const first = materializeAntigravitySkillCache({
      cacheDir: fixture.cacheDir,
      sources: fixture.sources,
      beforePublish: async () => {
        firstReady.resolve();
        await releaseFirst.promise;
      },
    });
    void first.catch(() => undefined);
    try {
      await Promise.race([
        firstReady.promise,
        first.then(() => {
          throw new Error('first publication finished before the barrier');
        }),
      ]);
      await materializeAntigravitySkillCache({
        cacheDir: fixture.cacheDir,
        sources: fixture.sources,
      });
      const marker = join(target, 'winner-marker');
      await writeFile(marker, 'winner');
      releaseFirst.resolve();
      await expect(first).resolves.toBe(target);

      await expect(readFile(marker, 'utf8')).resolves.toBe('winner');
      await expect(
        readFile(join(target, '.dreamux-skill-adapter.json'), 'utf8'),
      ).resolves.toContain('"version": 3');
      await expectNoLeftovers(dirname(target));
    } finally {
      releaseFirst.resolve();
      await Promise.allSettled([first]);
    }
  });

  it('replaces a malformed target a concurrent writer left behind', async () => {
    const fixture = await createFixture();
    const target = await adapterRoot(fixture);
    const publishReady = deferred();
    const releasePublish = deferred();
    const materializing = materializeAntigravitySkillCache({
      cacheDir: fixture.cacheDir,
      sources: fixture.sources,
      beforePublish: async () => {
        publishReady.resolve();
        await releasePublish.promise;
      },
    });
    void materializing.catch(() => undefined);
    try {
      await Promise.race([
        publishReady.promise,
        materializing.then(() => {
          throw new Error('publication finished before the barrier');
        }),
      ]);
      await mkdir(target, { recursive: true });
      await writeFile(
        join(target, '.dreamux-skill-adapter.json'),
        '{"version":2}\n',
      );
      releasePublish.resolve();

      await expect(materializing).resolves.toBe(target);
      await expect(
        readFile(join(target, '.dreamux-skill-adapter.json'), 'utf8'),
      ).resolves.toContain('"version": 3');
      const skillStat = await lstat(
        join(target, '.agents', 'skills', 'review'),
      );
      expect(skillStat.isDirectory()).toBe(true);
      expect(skillStat.isSymbolicLink()).toBe(false);
      await expectNoLeftovers(dirname(target));
    } finally {
      releasePublish.resolve();
      await Promise.allSettled([materializing]);
    }
  });

  it('allows a later start after publication fails', async () => {
    const fixture = await createFixture();
    const target = await adapterRoot(fixture);
    await expect(
      materializeAntigravitySkillCache({
        cacheDir: fixture.cacheDir,
        sources: fixture.sources,
        beforePublish: () => writeFile(target, 'not a cache directory'),
      }),
    ).rejects.toThrow(`invalid Antigravity skill cache directory at ${target}`);
    await rm(target);
    await expect(
      materializeAntigravitySkillCache({
        cacheDir: fixture.cacheDir,
        sources: fixture.sources,
      }),
    ).resolves.toBe(target);
    await expect(
      readFile(join(target, '.agents', 'skills', 'review', 'SKILL.md'), 'utf8'),
    ).resolves.toBe('---\nname: review\n---\n');
    await expectNoLeftovers(dirname(target));
  });

  it('replaces a legacy version-2 symlink cache in place with copied files', async () => {
    const fixture = await createFixture();
    const target = await adapterRoot(fixture);
    await mkdir(join(target, '.agents', 'skills'), { recursive: true });
    await symlink(
      fixture.skill,
      join(target, '.agents', 'skills', 'review'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await writeFile(
      join(target, '.dreamux-skill-adapter.json'),
      JSON.stringify({
        version: 2,
        key: basename(target),
        sources: [
          {
            name: 'review',
            path: fixture.source,
            skills: [{ name: 'review', path: fixture.skill }],
          },
        ],
      }),
    );

    await expect(
      materializeAntigravitySkillCache({
        cacheDir: fixture.cacheDir,
        sources: fixture.sources,
      }),
    ).resolves.toBe(target);
    await expect(
      readFile(join(target, '.dreamux-skill-adapter.json'), 'utf8'),
    ).resolves.toContain('"version": 3');
    const copiedSkill = join(target, '.agents', 'skills', 'review');
    const statInfo = await lstat(copiedSkill);
    expect(statInfo.isDirectory()).toBe(true);
    expect(statInfo.isSymbolicLink()).toBe(false);
    await expect(readFile(join(copiedSkill, 'SKILL.md'), 'utf8')).resolves.toBe(
      '---\nname: review\n---\n',
    );
    await expectNoLeftovers(dirname(target));
  });

  it('refreshes the shared cache in place when SKILL.md, nested files, or skill names change', async () => {
    const fixture = await createFixture();
    const root = await adapterRoot(fixture);
    await expect(
      materializeAntigravitySkillCache({
        cacheDir: fixture.cacheDir,
        sources: fixture.sources,
      }),
    ).resolves.toBe(root);
    const beforeManifest = await readFile(
      join(root, '.dreamux-skill-adapter.json'),
      'utf8',
    );

    // Edit SKILL.md in place (unchanged skill directory name and root path).
    await writeFile(
      join(fixture.skill, 'SKILL.md'),
      '---\nname: review\ndescription: "updated"\n---\n',
    );
    await expect(
      materializeAntigravitySkillCache({
        cacheDir: fixture.cacheDir,
        sources: fixture.sources,
      }),
    ).resolves.toBe(root);
    await expect(
      readFile(join(root, '.agents', 'skills', 'review', 'SKILL.md'), 'utf8'),
    ).resolves.toContain('description: "updated"');
    const afterEditManifest = await readFile(
      join(root, '.dreamux-skill-adapter.json'),
      'utf8',
    );
    expect(afterEditManifest).not.toBe(beforeManifest);

    // Add a nested reference file inside the skill directory.
    await writeFile(
      join(fixture.skill, 'references', 'extra.md'),
      '# Extra reference\n',
    );
    await expect(
      materializeAntigravitySkillCache({
        cacheDir: fixture.cacheDir,
        sources: fixture.sources,
      }),
    ).resolves.toBe(root);
    await expect(
      readFile(
        join(root, '.agents', 'skills', 'review', 'references', 'extra.md'),
        'utf8',
      ),
    ).resolves.toBe('# Extra reference\n');

    // Rename the child skill directory under the unchanged root.
    const renamedSkill = join(fixture.source, 'code-review');
    await rename(fixture.skill, renamedSkill);
    expect(await adapterRoot(fixture)).toBe(root);
    await expect(
      materializeAntigravitySkillCache({
        cacheDir: fixture.cacheDir,
        sources: fixture.sources,
      }),
    ).resolves.toBe(root);
    await expect(
      readFile(
        join(root, '.agents', 'skills', 'code-review', 'SKILL.md'),
        'utf8',
      ),
    ).resolves.toContain('description: "updated"');
    await expect(
      lstat(join(root, '.agents', 'skills', 'review')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expectNoLeftovers(dirname(root));
  });

  it('dereferences symlinks inside a skill tree into real files and rejects symlink cycles', async () => {
    const fixture = await createFixture();
    const externalDir = join(dirname(fixture.source), 'external-ref');
    await mkdir(externalDir, { recursive: true });
    await writeFile(join(externalDir, 'shared.md'), '# Shared\n');
    await symlink(
      externalDir,
      join(fixture.skill, 'linked-dir'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const root = await materializeAntigravitySkillCache({
      cacheDir: fixture.cacheDir,
      sources: fixture.sources,
    });
    expect(root).not.toBeNull();
    const copiedLinkedDir = join(
      root!,
      '.agents',
      'skills',
      'review',
      'linked-dir',
    );
    const dirInfo = await lstat(copiedLinkedDir);
    expect(dirInfo.isDirectory()).toBe(true);
    expect(dirInfo.isSymbolicLink()).toBe(false);
    await expect(
      readFile(join(copiedLinkedDir, 'shared.md'), 'utf8'),
    ).resolves.toBe('# Shared\n');

    // Introduce a cyclic directory symlink inside the skill tree.
    await symlink(
      fixture.skill,
      join(fixture.skill, 'cycle'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await expect(
      materializeAntigravitySkillCache({
        cacheDir: fixture.cacheDir,
        sources: fixture.sources,
      }),
    ).rejects.toThrow('cyclic symlink detected in Antigravity skill');
  });

  it('names the skill source when its root can no longer be read', async () => {
    const fixture = await createFixture();
    await materializeAntigravitySkillCache({
      cacheDir: fixture.cacheDir,
      sources: fixture.sources,
    });

    await rm(fixture.source, { recursive: true, force: true });

    await expect(
      materializeAntigravitySkillCache({
        cacheDir: fixture.cacheDir,
        sources: fixture.sources,
      }),
    ).rejects.toThrow(
      `skill source "review" root ${fixture.source} cannot be read: `,
    );
  });

  it('rejects duplicate skill names across distinct roots and relative root paths', async () => {
    const fixture = await createFixture();
    const secondRoot = join(dirname(fixture.source), 'second-source');
    const duplicate = join(secondRoot, 'review');
    await mkdir(duplicate, { recursive: true });
    await writeFile(join(duplicate, 'SKILL.md'), '---\nname: review\n---\n');
    await expect(
      materializeAntigravitySkillCache({
        cacheDir: fixture.cacheDir,
        sources: [
          ...fixture.sources,
          { name: 'second', path: secondRoot, source: 'admin' },
        ],
      }),
    ).rejects.toThrow('duplicate Antigravity skill "review"');

    await expect(
      materializeAntigravitySkillCache({
        cacheDir: fixture.cacheDir,
        sources: [{ name: 'rel', path: 'relative/path', source: 'admin' }],
      }),
    ).rejects.toThrow('path must be absolute');
  });

  async function expectNoLeftovers(dir: string): Promise<void> {
    const leftovers = await readdir(dir);
    expect(
      leftovers.filter(
        (name) => name.endsWith('.tmp') || name.endsWith('.stale'),
      ),
    ).toEqual([]);
  }

  async function createFixture() {
    const root = await mkdtemp(join(tmpdir(), 'dreamux-agy-skill-cache-'));
    roots.push(root);
    const source = join(root, 'source');
    const skill = join(source, 'review');
    const cacheDir = join(root, 'cache');
    await mkdir(join(skill, 'references'), { recursive: true });
    await writeFile(join(skill, 'SKILL.md'), '---\nname: review\n---\n');
    await writeFile(join(skill, 'references', 'guide.md'), '# Guide\n');
    return {
      source,
      skill,
      cacheDir,
      sources: [
        { name: 'review', path: source, source: 'admin' },
      ] as const satisfies readonly AgentRuntimeSkillSource[],
    };
  }

  async function adapterRoot(fixture: {
    cacheDir: string;
    sources: readonly AgentRuntimeSkillSource[];
  }): Promise<string> {
    const manifest = await readAntigravitySkillCacheManifest(fixture.sources);
    return join(fixture.cacheDir, 'antigravity', 'skills', manifest.key);
  }
});

function deferred(): {
  promise: Promise<void>;
  resolve(): void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}
