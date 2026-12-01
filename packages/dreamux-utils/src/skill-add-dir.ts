import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/** Minimal skill-root descriptor needed to materialize an `--add-dir` cache view. */
export interface SkillAddDirSource {
  readonly name: string;
  readonly path: string;
}

interface SkillAdapterSource {
  name: string;
  path: string;
  skills: Array<{ name: string; path: string }>;
}

export interface SkillAdapterManifest {
  version: 2;
  key: string;
  sources: SkillAdapterSource[];
}

export interface MaterializeSkillAddDirOptions {
  readonly cacheDir: string;
  readonly providerDir: string;
  readonly skillsSubdir: readonly string[];
  readonly sources: readonly SkillAddDirSource[];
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
 * so every runtime sharing the same skill roots reuses one directory. The
 * manifest records the skill directories under each root as they existed when
 * built; when an in-place package upgrade or custom root edits those children,
 * the next start atomically refreshes the same path rather than orphaning old
 * directories.
 */
export async function materializeSkillAddDir(
  options: MaterializeSkillAddDirOptions,
): Promise<string | null> {
  if (options.sources.length === 0) return null;
  const manifest = await readSkillAdapterManifest(options.sources);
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
    await mkdir(tmpSkillsRoot, { recursive: true });
    const linkedNames = new Map<string, string>();
    for (const source of manifest.sources) {
      for (const skill of source.skills) {
        const previous = linkedNames.get(skill.name);
        if (previous !== undefined && previous !== skill.path) {
          throw new Error(
            `duplicate skill name ${JSON.stringify(skill.name)} from ` +
              `${previous} and ${skill.path}`,
          );
        }
        if (previous !== undefined) continue;
        linkedNames.set(skill.name, skill.path);
        // Directory junctions do not require Windows symlink privileges.
        await symlink(
          skill.path,
          join(tmpSkillsRoot, skill.name),
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      }
    }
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

/** Read the current on-disk skill inventory and compute its version-2 manifest. */
export async function readSkillAdapterManifest(
  sources: readonly SkillAddDirSource[],
): Promise<SkillAdapterManifest> {
  const inventory = await Promise.all(
    uniqueSkillSources(sources).map(async (source) => {
      const path = resolve(source.path);
      return {
        name: source.name,
        path,
        skills: await skillDirsInRoot(source.name, path),
      };
    }),
  );
  return { version: 2, key: skillAdapterKey(inventory), sources: inventory };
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
