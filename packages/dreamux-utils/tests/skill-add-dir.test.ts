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
