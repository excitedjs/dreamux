import { createHash, randomUUID, type Hash } from 'node:crypto';
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/** Minimal skill-root descriptor needed to materialize an `--add-dir` cache view. */
export interface SkillAddDirSource {
  readonly name: string;
  readonly path: string;
}

/** How skill directories are populated inside the materialized `--add-dir` view. */
export type SkillAddDirMaterialization = 'symlink' | 'copy';

export interface SkillAdapterSkill {
  name: string;
  path: string;
  digest?: string;
}

interface SkillAdapterSource {
  name: string;
  path: string;
  skills: SkillAdapterSkill[];
}

export interface SkillAdapterManifest {
  version: 2 | 3;
  key: string;
  sources: SkillAdapterSource[];
}

export interface MaterializeSkillAddDirOptions {
  readonly cacheDir: string;
  readonly providerDir: string;
  readonly skillsSubdir: readonly string[];
  readonly sources: readonly SkillAddDirSource[];
  readonly materialization?: SkillAddDirMaterialization | undefined;
  readonly beforePublish?: (() => void | Promise<void>) | undefined;
}

// Runtime instances in this server share the cache, but different roots do not
// need to wait for one another. Entries exist only while publication is pending.
const publications = new Map<string, Promise<void>>();

/**
 * Materialize a shared, manifest-validated skill view under
 * `<cacheDir>/<providerDir>/skills/<key>/<...skillsSubdir>` and return the
 * adapter root to pass to `--add-dir`, or `null` when `sources` is empty.
 *
 * The directory key hashes only the sorted unique `(name, path)` source roots,
 * so every runtime sharing the same skill roots reuses one directory.
 *
 * `materialization` defaults to `'symlink'` (manifest v2, Windows directory
 * junctions, zero file-content hashing). `'copy'` dereferences and recursively
 * copies each skill tree (manifest v3 with per-skill SHA-256 tree digests) so
 * engines that reject symlinks escaping active workspace roots still discover
 * every skill and refresh atomically in place on content edits or upgrades.
 */
export async function materializeSkillAddDir(
  options: MaterializeSkillAddDirOptions,
): Promise<string | null> {
  if (options.sources.length === 0) return null;
  const materialization = options.materialization ?? 'symlink';
  const manifest = await readSkillAdapterManifest(
    options.sources,
    materialization,
  );
  const root = join(
    options.cacheDir,
    options.providerDir,
    'skills',
    manifest.key,
  );
  if (await validateSkillAdapter(root, options.skillsSubdir, manifest)) {
    return root;
  }
  const tmpRoot = `${root}.${randomUUID()}.tmp`;
  const tmpSkillsRoot = join(tmpRoot, ...options.skillsSubdir);
  try {
    // Copy mode already validated each tree while hashing in readSkillAdapterManifest.
    await populateSkillEntries(
      tmpSkillsRoot,
      manifest.sources,
      materialization,
      false,
    );
    await writeFile(
      join(tmpRoot, '.dreamux-skill-adapter.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { mode: 0o600 },
    );
    await mkdir(dirname(root), { recursive: true });
    await options.beforePublish?.();
    await publishInOrder(tmpRoot, root, options.skillsSubdir, manifest);
  } catch (err) {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  return root;
}

/**
 * Copy every skill directory from `sources` into `skillsRoot` as a real,
 * dereferenced directory, enforcing the same source-resolution, duplicate-name,
 * cycle-detection, and entry-type validation policy as `materializeSkillAddDir`
 * in `'copy'` mode.
 */
export async function copySkillDirectories(
  skillsRoot: string,
  sources: readonly SkillAddDirSource[],
): Promise<void> {
  const resolved = await resolveSkillSources(sources);
  await populateSkillEntries(skillsRoot, resolved, 'copy', true);
}

/**
 * Whether `root` already holds the current manifest-validated skill view.
 * Refuses non-directories or symlinks at `root` so replacement never deletes
 * something this adapter did not write.
 */
export async function validateSkillAdapter(
  root: string,
  skillsSubdir: readonly string[],
  expected: SkillAdapterManifest,
): Promise<boolean> {
  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error(`invalid skill adapter directory at ${root}`);
  }
  let skillsInfo;
  try {
    skillsInfo = await lstat(join(root, ...skillsSubdir));
  } catch {
    return false;
  }
  if (!skillsInfo.isDirectory() || skillsInfo.isSymbolicLink()) return false;
  let value: unknown;
  try {
    value = JSON.parse(
      await readFile(join(root, '.dreamux-skill-adapter.json'), 'utf8'),
    );
  } catch {
    return false;
  }
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    JSON.stringify(value) === JSON.stringify(expected)
  );
}

/**
 * Read the current on-disk skill inventory and compute its manifest.
 * `'symlink'` (default) emits version 2 without reading skill files; `'copy'`
 * emits version 3 with a SHA-256 tree digest per skill.
 */
export async function readSkillAdapterManifest(
  sources: readonly SkillAddDirSource[],
  materialization: SkillAddDirMaterialization = 'symlink',
): Promise<SkillAdapterManifest> {
  const resolved = await resolveSkillSources(sources);
  const key = skillAdapterKey(resolved);
  if (materialization === 'symlink') {
    return { version: 2, key, sources: resolved };
  }
  const inventory = await Promise.all(
    resolved.map(async (source) => ({
      name: source.name,
      path: source.path,
      skills: await Promise.all(
        source.skills.map(async (skill) => ({
          name: skill.name,
          path: skill.path,
          digest: await hashSkillTree(skill.path),
        })),
      ),
    })),
  );
  return { version: 3, key, sources: inventory };
}

async function resolveSkillSources(
  sources: readonly SkillAddDirSource[],
): Promise<SkillAdapterSource[]> {
  return Promise.all(
    uniqueSkillSources(sources).map(async (source) => {
      const path = resolve(source.path);
      return {
        name: source.name,
        path,
        skills: await skillDirsInRoot(source.name, path),
      };
    }),
  );
}

async function populateSkillEntries(
  skillsRoot: string,
  sources: readonly SkillAdapterSource[],
  materialization: SkillAddDirMaterialization,
  validateCopyTrees: boolean,
): Promise<void> {
  await mkdir(skillsRoot, { recursive: true });
  const seen = new Map<string, string>();
  for (const source of sources) {
    for (const skill of source.skills) {
      const previous = seen.get(skill.name);
      if (previous !== undefined && previous !== skill.path) {
        throw new Error(
          `duplicate skill name ${JSON.stringify(skill.name)} from ` +
            `${previous} and ${skill.path}`,
        );
      }
      if (previous !== undefined) continue;
      seen.set(skill.name, skill.path);
      const destination = join(skillsRoot, skill.name);
      if (materialization === 'copy') {
        if (validateCopyTrees) {
          await walkSkillTree(skill.path);
        }
        await cp(skill.path, destination, {
          recursive: true,
          dereference: true,
        });
      } else {
        // Directory junctions do not require Windows symlink privileges.
        await symlink(
          skill.path,
          destination,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      }
    }
  }
}

async function publishInOrder(
  tmpRoot: string,
  root: string,
  skillsSubdir: readonly string[],
  manifest: SkillAdapterManifest,
): Promise<void> {
  const previous = publications.get(root) ?? Promise.resolve();
  const attempt = previous.then(async () => {
    if (await validateSkillAdapter(root, skillsSubdir, manifest)) {
      await rm(tmpRoot, { recursive: true, force: true });
      return;
    }
    await publish(tmpRoot, root, skillsSubdir, manifest);
  });
  const pending = attempt.then(
    () => undefined,
    () => undefined,
  );
  publications.set(root, pending);
  try {
    await attempt;
  } finally {
    if (publications.get(root) === pending) publications.delete(root);
  }
}

async function publish(
  tmpRoot: string,
  root: string,
  skillsSubdir: readonly string[],
  manifest: SkillAdapterManifest,
): Promise<void> {
  const staleRoot = `${root}.${randomUUID()}.stale`;
  try {
    await rename(root, staleRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  try {
    await rename(tmpRoot, root);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // Windows reports an occupied directory as EPERM during concurrent publish.
    if (
      code !== 'EEXIST' &&
      code !== 'ENOTEMPTY' &&
      !(process.platform === 'win32' && code === 'EPERM')
    ) {
      throw err;
    }
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    if (!(await validateSkillAdapter(root, skillsSubdir, manifest))) {
      throw new Error(
        `invalid skill adapter at ${root} after a concurrent publish`,
        { cause: err },
      );
    }
  } finally {
    await rm(staleRoot, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}

function skillAdapterKey(inventory: readonly SkillAdapterSource[]): string {
  const roots = inventory.map(({ name, path }) => ({ name, path }));
  return createHash('sha256')
    .update(JSON.stringify(roots))
    .digest('hex')
    .slice(0, 24);
}

function uniqueSkillSources(
  sources: readonly SkillAddDirSource[],
): SkillAddDirSource[] {
  const byRoot = new Map<string, SkillAddDirSource>();
  for (const source of sources) {
    if (!isAbsolute(source.path)) {
      throw new Error(
        `skill source ${JSON.stringify(source.name)} path must be absolute`,
      );
    }
    byRoot.set(resolve(source.path), source);
  }
  return [...byRoot.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, source]) => source);
}

async function skillDirsInRoot(
  name: string,
  root: string,
): Promise<Array<{ name: string; path: string }>> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    throw new Error(
      `skill source ${JSON.stringify(name)} root ${root} cannot be read: ` +
        (error instanceof Error ? error.message : String(error)),
      { cause: error },
    );
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ name: entry.name, path: join(root, entry.name) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

async function hashSkillTree(skillRoot: string): Promise<string> {
  const hash = createHash('sha256');
  await walkSkillTree(skillRoot, hash);
  return hash.digest('hex');
}

async function walkSkillTree(skillRoot: string, hash?: Hash): Promise<void> {
  const ancestors = new Set<string>([await realpath(skillRoot)]);
  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    const names = (await readdir(dir)).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const name of names) {
      const fullPath = join(dir, name);
      const relPath = relPrefix === '' ? name : `${relPrefix}/${name}`;
      const info = await stat(fullPath);
      if (info.isDirectory()) {
        const realDir = await realpath(fullPath);
        if (ancestors.has(realDir)) {
          throw new Error(`cyclic symlink detected in skill at ${fullPath}`);
        }
        hash?.update(`D\0${relPath}\0`);
        ancestors.add(realDir);
        try {
          await walk(fullPath, relPath);
        } finally {
          ancestors.delete(realDir);
        }
      } else if (info.isFile()) {
        if (hash !== undefined) {
          const bytes = await readFile(fullPath);
          hash.update(`F\0${relPath}\0${bytes.byteLength}\0`);
          hash.update(bytes);
        }
      } else {
        throw new Error(`unsupported filesystem entry in skill at ${fullPath}`);
      }
    }
  };
  await walk(skillRoot, '');
}
