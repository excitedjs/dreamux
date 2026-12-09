import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  copySkillDirectories,
  materializeSkillAddDir,
  readSkillAdapterManifest,
  type SkillAddDirSource,
} from '../src/skill-add-dir.js';

describe('materializeSkillAddDir', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
    );
  });

  it('returns null when sources is empty', async () => {
    const fixture = await createFixture();
    await expect(
      materializeSkillAddDir({
        cacheDir: fixture.cacheDir,
        providerDir: 'claude-code',
        skillsSubdir: ['.claude', 'skills'],
        sources: [],
      }),
    ).resolves.toBeNull();
  });

  it.each([
    { providerDir: 'claude-code', skillsSubdir: ['.claude', 'skills'] },
    { providerDir: 'antigravity', skillsSubdir: ['.agents', 'skills'] },
  ] as const)(
    'publishes one readable view under $providerDir for simultaneous runtime starts',
    async ({ providerDir, skillsSubdir }) => {
      const fixture = await createFixture();
      const target = await adapterRoot(fixture, providerDir);
      const published = await Promise.allSettled(
        Array.from({ length: 4 }, () =>
          materializeSkillAddDir({
            cacheDir: fixture.cacheDir,
            providerDir,
            skillsSubdir,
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
      expect(await realpath(join(target, ...skillsSubdir, 'review'))).toBe(
        await realpath(fixture.skill),
      );
      await expectNoLeftovers(dirname(target));
    },
  );

  it('converges when a concurrent valid winner occupies the target directory', async () => {
    const fixture = await createFixture();
    const target = await adapterRoot(fixture, 'claude-code');
    const firstReady = deferred();
    const releaseFirst = deferred();
    const first = materializeSkillAddDir({
      cacheDir: fixture.cacheDir,
      providerDir: 'claude-code',
      skillsSubdir: ['.claude', 'skills'],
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
      await materializeSkillAddDir({
        cacheDir: fixture.cacheDir,
        providerDir: 'claude-code',
        skillsSubdir: ['.claude', 'skills'],
        sources: fixture.sources,
      });
      const marker = join(target, 'winner-marker');
      await writeFile(marker, 'winner');
      releaseFirst.resolve();
      await expect(first).resolves.toBe(target);

      await expect(readFile(marker, 'utf8')).resolves.toBe('winner');
      expect(await realpath(join(target, '.claude', 'skills', 'review'))).toBe(
        await realpath(fixture.skill),
      );
      await expect(
        readFile(join(target, '.dreamux-skill-adapter.json'), 'utf8'),
      ).resolves.toContain('"version": 2');
      await expectNoLeftovers(dirname(target));
    } finally {
      releaseFirst.resolve();
      await Promise.allSettled([first]);
    }
  });

  it('replaces a malformed target a concurrent writer left behind', async () => {
    const fixture = await createFixture();
    const target = await adapterRoot(fixture, 'claude-code');
    const publishReady = deferred();
    const releasePublish = deferred();
    const materializing = materializeSkillAddDir({
      cacheDir: fixture.cacheDir,
      providerDir: 'claude-code',
      skillsSubdir: ['.claude', 'skills'],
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
        '{"version":1}\n',
      );
      releasePublish.resolve();

      await expect(materializing).resolves.toBe(target);
      await expect(
        readFile(join(target, '.dreamux-skill-adapter.json'), 'utf8'),
      ).resolves.toContain('"version": 2');
      expect(await realpath(join(target, '.claude', 'skills', 'review'))).toBe(
        await realpath(fixture.skill),
      );
      await expectNoLeftovers(dirname(target));
    } finally {
      releasePublish.resolve();
      await Promise.allSettled([materializing]);
    }
  });

  it('allows a later start after publication fails', async () => {
    const fixture = await createFixture();
    const target = await adapterRoot(fixture, 'claude-code');
    await expect(
      materializeSkillAddDir({
        cacheDir: fixture.cacheDir,
        providerDir: 'claude-code',
        skillsSubdir: ['.claude', 'skills'],
        sources: fixture.sources,
        beforePublish: () => writeFile(target, 'not an adapter directory'),
      }),
    ).rejects.toThrow(`invalid skill adapter directory at ${target}`);
    await rm(target);
    await expect(
      materializeSkillAddDir({
        cacheDir: fixture.cacheDir,
        providerDir: 'claude-code',
        skillsSubdir: ['.claude', 'skills'],
        sources: fixture.sources,
      }),
    ).resolves.toBe(target);
    expect(await realpath(join(target, '.claude', 'skills', 'review'))).toBe(
      await realpath(fixture.skill),
    );
    await expectNoLeftovers(dirname(target));
  });

  it('refreshes a root left by the previous adapter version in place', async () => {
    const fixture = await createFixture();
    const target = await adapterRoot(fixture, 'claude-code');
    await mkdir(join(target, '.claude', 'skills'), { recursive: true });
    await symlink(
      fixture.skill,
      join(target, '.claude', 'skills', 'stale-name'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await writeFile(
      join(target, '.dreamux-skill-adapter.json'),
      JSON.stringify({
        version: 1,
        key: basename(target),
        sources: [{ name: 'review', path: fixture.source }],
      }),
    );

    await expect(
      materializeSkillAddDir({
        cacheDir: fixture.cacheDir,
        providerDir: 'claude-code',
        skillsSubdir: ['.claude', 'skills'],
        sources: fixture.sources,
      }),
    ).resolves.toBe(target);
    await expect(
      readFile(join(target, '.dreamux-skill-adapter.json'), 'utf8'),
    ).resolves.toContain('"version": 2');
    expect(await realpath(join(target, '.claude', 'skills', 'review'))).toBe(
      await realpath(fixture.skill),
    );
    await expect(
      lstat(join(target, '.claude', 'skills', 'stale-name')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expectNoLeftovers(dirname(target));
  });

  it('refreshes the same adapter root in place when a child skill is renamed under an unchanged root', async () => {
    const fixture = await createFixture();
    const root = await adapterRoot(fixture, 'antigravity');
    await expect(
      materializeSkillAddDir({
        cacheDir: fixture.cacheDir,
        providerDir: 'antigravity',
        skillsSubdir: ['.agents', 'skills'],
        sources: fixture.sources,
      }),
    ).resolves.toBe(root);
    const beforeManifest = await readFile(
      join(root, '.dreamux-skill-adapter.json'),
      'utf8',
    );

    const renamedSkill = join(fixture.source, 'code-review');
    await rename(fixture.skill, renamedSkill);

    expect(await adapterRoot(fixture, 'antigravity')).toBe(root);
    await expect(
      materializeSkillAddDir({
        cacheDir: fixture.cacheDir,
        providerDir: 'antigravity',
        skillsSubdir: ['.agents', 'skills'],
        sources: fixture.sources,
      }),
    ).resolves.toBe(root);
    expect(await realpath(join(root, '.agents', 'skills', 'code-review'))).toBe(
      await realpath(renamedSkill),
    );
    await expect(
      lstat(join(root, '.agents', 'skills', 'review')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    const afterManifest = await readFile(
      join(root, '.dreamux-skill-adapter.json'),
      'utf8',
    );
    expect(afterManifest).not.toBe(beforeManifest);
    expect(afterManifest).toContain('code-review');
    await expectNoLeftovers(dirname(root));
  });

  it('names the skill source when its root can no longer be read', async () => {
    const fixture = await createFixture();
    await materializeSkillAddDir({
      cacheDir: fixture.cacheDir,
      providerDir: 'claude-code',
      skillsSubdir: ['.claude', 'skills'],
      sources: fixture.sources,
    });

    await rm(fixture.source, { recursive: true, force: true });

    await expect(
      materializeSkillAddDir({
        cacheDir: fixture.cacheDir,
        providerDir: 'claude-code',
        skillsSubdir: ['.claude', 'skills'],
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
    await expect(
      materializeSkillAddDir({
        cacheDir: fixture.cacheDir,
        providerDir: 'antigravity',
        skillsSubdir: ['.agents', 'skills'],
        sources: [...fixture.sources, { name: 'second', path: secondRoot }],
      }),
    ).rejects.toThrow('duplicate skill name "review"');

    await expect(
      materializeSkillAddDir({
        cacheDir: fixture.cacheDir,
        providerDir: 'antigravity',
        skillsSubdir: ['.agents', 'skills'],
        sources: [{ name: 'rel', path: 'relative/path' }],
      }),
    ).rejects.toThrow('path must be absolute');
  });

  it('keeps symlink mode on manifest version 2 without digest fields', async () => {
    const fixture = await createFixture();
    const manifest = await readSkillAdapterManifest(fixture.sources);
    expect(manifest.version).toBe(2);
    expect(manifest.sources[0]?.skills[0]).toEqual({
      name: 'review',
      path: fixture.skill,
    });
  });

  it('copies non-symlink skill trees in copy mode and refreshes on content edits, nested files, and legacy v2 caches', async () => {
    const fixture = await createFixture();
    await mkdir(join(fixture.skill, 'references'), { recursive: true });
    await writeFile(join(fixture.skill, 'references', 'guide.md'), '# Guide\n');

    const root = await adapterRoot(fixture, 'antigravity');
    // Seed a legacy version-2 symlink cache at the exact same root key.
    await mkdir(join(root, '.agents', 'skills'), { recursive: true });
    await symlink(
      fixture.skill,
      join(root, '.agents', 'skills', 'review'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await writeFile(
      join(root, '.dreamux-skill-adapter.json'),
      JSON.stringify({
        version: 2,
        key: basename(root),
        sources: [
          {
            name: 'review',
            path: fixture.source,
            skills: [{ name: 'review', path: fixture.skill }],
          },
        ],
      }),
    );

    const published = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        materializeSkillAddDir({
          cacheDir: fixture.cacheDir,
          providerDir: 'antigravity',
          skillsSubdir: ['.agents', 'skills'],
          sources: fixture.sources,
          materialization: 'copy',
        }),
      ),
    );
    expect(published).toEqual(
      Array.from({ length: 4 }, () => ({ status: 'fulfilled', value: root })),
    );
    const copiedSkill = join(root, '.agents', 'skills', 'review');
    const skillInfo = await lstat(copiedSkill);
    expect(skillInfo.isDirectory()).toBe(true);
    expect(skillInfo.isSymbolicLink()).toBe(false);
    await expect(
      readFile(join(copiedSkill, 'references', 'guide.md'), 'utf8'),
    ).resolves.toBe('# Guide\n');
    const initialManifest = await readFile(
      join(root, '.dreamux-skill-adapter.json'),
      'utf8',
    );
    expect(initialManifest).toContain('"version": 3');
    expect(initialManifest).toContain('"digest":');

    // In-place edit to SKILL.md refreshes the same root path.
    await writeFile(
      join(fixture.skill, 'SKILL.md'),
      '---\nname: review\ndescription: "updated"\n---\n',
    );
    await expect(
      materializeSkillAddDir({
        cacheDir: fixture.cacheDir,
        providerDir: 'antigravity',
        skillsSubdir: ['.agents', 'skills'],
        sources: fixture.sources,
        materialization: 'copy',
      }),
    ).resolves.toBe(root);
    await expect(
      readFile(join(copiedSkill, 'SKILL.md'), 'utf8'),
    ).resolves.toContain('description: "updated"');
    const editedManifest = await readFile(
      join(root, '.dreamux-skill-adapter.json'),
      'utf8',
    );
    expect(editedManifest).not.toBe(initialManifest);

    // Adding a nested file inside the skill directory also invalidates the digest.
    await writeFile(join(fixture.skill, 'references', 'extra.md'), '# Extra\n');
    await expect(
      materializeSkillAddDir({
        cacheDir: fixture.cacheDir,
        providerDir: 'antigravity',
        skillsSubdir: ['.agents', 'skills'],
        sources: fixture.sources,
        materialization: 'copy',
      }),
    ).resolves.toBe(root);
    await expect(
      readFile(join(copiedSkill, 'references', 'extra.md'), 'utf8'),
    ).resolves.toBe('# Extra\n');
    await expectNoLeftovers(dirname(root));
  });

  it('dereferences nested symlinks and enforces identical cycle detection in copy mode and copySkillDirectories', async () => {
    const fixture = await createFixture();
    const externalDir = join(dirname(fixture.source), 'external-ref');
    await mkdir(externalDir, { recursive: true });
    await writeFile(join(externalDir, 'shared.md'), '# Shared\n');
    await symlink(
      externalDir,
      join(fixture.skill, 'linked-dir'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const cacheRoot = await materializeSkillAddDir({
      cacheDir: fixture.cacheDir,
      providerDir: 'antigravity',
      skillsSubdir: ['.agents', 'skills'],
      sources: fixture.sources,
      materialization: 'copy',
    });
    expect(cacheRoot).not.toBeNull();
    const copiedLinked = join(
      cacheRoot!,
      '.agents',
      'skills',
      'review',
      'linked-dir',
    );
    const copiedInfo = await lstat(copiedLinked);
    expect(copiedInfo.isDirectory()).toBe(true);
    expect(copiedInfo.isSymbolicLink()).toBe(false);
    await expect(
      readFile(join(copiedLinked, 'shared.md'), 'utf8'),
    ).resolves.toBe('# Shared\n');

    const directSkillsRoot = join(dirname(fixture.cacheDir), 'direct-skills');
    await copySkillDirectories(directSkillsRoot, fixture.sources);
    const directLinked = join(directSkillsRoot, 'review', 'linked-dir');
    const directInfo = await lstat(directLinked);
    expect(directInfo.isDirectory()).toBe(true);
    expect(directInfo.isSymbolicLink()).toBe(false);
    await expect(
      readFile(join(directLinked, 'shared.md'), 'utf8'),
    ).resolves.toBe('# Shared\n');

    // Both entry points reject cyclic symlinks with the same named error.
    await symlink(
      fixture.skill,
      join(fixture.skill, 'cycle'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await expect(
      materializeSkillAddDir({
        cacheDir: fixture.cacheDir,
        providerDir: 'antigravity',
        skillsSubdir: ['.agents', 'skills'],
        sources: fixture.sources,
        materialization: 'copy',
      }),
    ).rejects.toThrow('cyclic symlink detected in skill');
    await expect(
      copySkillDirectories(
        join(dirname(fixture.cacheDir), 'direct-cycle'),
        fixture.sources,
      ),
    ).rejects.toThrow('cyclic symlink detected in skill');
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
    const root = await mkdtemp(join(tmpdir(), 'dreamux-skill-add-dir-'));
    roots.push(root);
    const source = join(root, 'source');
    const skill = join(source, 'review');
    const cacheDir = join(root, 'cache');
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, 'SKILL.md'), '---\nname: review\n---\n');
    return {
      source,
      skill,
      cacheDir,
      sources: [{ name: 'review', path: source }] as const,
    };
  }

  async function adapterRoot(
    fixture: {
      cacheDir: string;
      sources: readonly SkillAddDirSource[];
    },
    providerDir: string,
  ): Promise<string> {
    const manifest = await readSkillAdapterManifest(fixture.sources);
    return join(fixture.cacheDir, providerDir, 'skills', manifest.key);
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
