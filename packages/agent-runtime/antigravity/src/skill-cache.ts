import { createHash, randomUUID } from 'node:crypto';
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
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import type { AgentRuntimeSkillSource } from '@excitedjs/dreamux-types';

const MANIFEST_FILE = '.dreamux-skill-adapter.json';
const MANIFEST_VERSION = 3;

export interface AntigravitySkillEntry {
  name: string;
  path: string;
  digest: string;
}

export interface AntigravitySkillSourceEntry {
  name: string;
  path: string;
  skills: AntigravitySkillEntry[];
}

export interface AntigravitySkillCacheManifest {
  version: typeof MANIFEST_VERSION;
  key: string;
  sources: AntigravitySkillSourceEntry[];
}

export interface MaterializeAntigravitySkillCacheOptions {
  readonly cacheDir: string;
  readonly sources: readonly AgentRuntimeSkillSource[];
  readonly beforePublish?: (() => void | Promise<void>) | undefined;
}

// Runtime instances in this server share the cache, but different roots do not
// need to wait for one another. Entries exist only while publication is pending.
const publications = new Map<string, Promise<void>>();

/**
 * Materialize a shared, content-fingerprinted copy of `sources` under
 * `<cacheDir>/antigravity/skills/<key>/.agents/skills/` and return the root to
 * pass to `agy --add-dir`, or `null` when `sources` is empty.
 *
 * Antigravity CLI rejects symlinks whose targets escape all active workspace
 * roots, so each skill directory is dereferenced and copied into the cache root
 * rather than symlinked. Manifest version 3 records a SHA-256 tree digest per
 * skill so in-place edits, package upgrades, and legacy version-2 symlink
 * caches refresh atomically at the same path.
 */
export async function materializeAntigravitySkillCache(
  options: MaterializeAntigravitySkillCacheOptions,
): Promise<string | null> {
  if (options.sources.length === 0) return null;
  const manifest = await readAntigravitySkillCacheManifest(options.sources);
  const root = join(options.cacheDir, 'antigravity', 'skills', manifest.key);
  if (await validateAntigravitySkillCache(root, manifest)) {
    return root;
  }
  const tmpRoot = `${root}.${randomUUID()}.tmp`;
  const tmpSkillsRoot = join(tmpRoot, '.agents', 'skills');
  try {
    await copyResolvedSkills(tmpSkillsRoot, manifest.sources);
    await writeFile(
      join(tmpRoot, MANIFEST_FILE),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { mode: 0o600 },
    );
    await mkdir(dirname(root), { recursive: true });
    await options.beforePublish?.();
    await publishInOrder(tmpRoot, root, manifest);
  } catch (error) {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return root;
}

/**
 * Copy all skill directories from `sources` into `skillsRoot` as real,
 * dereferenced directories, rejecting relative source paths, unreadable roots,
 * and duplicate skill names pointing to different paths.
 */
export async function copyAntigravitySkills(
  skillsRoot: string,
  sources: readonly AgentRuntimeSkillSource[],
): Promise<void> {
  const unique = uniqueSkillSources(sources);
  const resolvedSources = await Promise.all(
    unique.map(async (source) => {
      const path = resolve(source.path);
      return {
        name: source.name,
        path,
        skills: await skillDirsInRoot(source.name, path),
      };
    }),
  );
  await copyResolvedSkills(skillsRoot, resolvedSources);
}

/**
 * Whether `root` already holds the current content-fingerprinted skill copy.
 * Refuses non-directories or symlinks at `root` so replacement never deletes
 * something this cache did not write.
 */
export async function validateAntigravitySkillCache(
  root: string,
  expected: AntigravitySkillCacheManifest,
): Promise<boolean> {
  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error(`invalid Antigravity skill cache directory at ${root}`);
  }
  let skillsInfo;
  try {
    skillsInfo = await lstat(join(root, '.agents', 'skills'));
  } catch {
    return false;
  }
  if (!skillsInfo.isDirectory() || skillsInfo.isSymbolicLink()) return false;
  let value: unknown;
  try {
    value = JSON.parse(await readFile(join(root, MANIFEST_FILE), 'utf8'));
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

/** Read the current on-disk skill inventory and content digests (manifest v3). */
export async function readAntigravitySkillCacheManifest(
  sources: readonly AgentRuntimeSkillSource[],
): Promise<AntigravitySkillCacheManifest> {
  const inventory = await Promise.all(
    uniqueSkillSources(sources).map(async (source) => {
      const path = resolve(source.path);
      const dirs = await skillDirsInRoot(source.name, path);
      const skills = await Promise.all(
        dirs.map(async (skill) => ({
          name: skill.name,
          path: skill.path,
          digest: await hashSkillTree(skill.path),
        })),
      );
      return {
        name: source.name,
        path,
        skills,
      };
    }),
  );
  return {
    version: MANIFEST_VERSION,
    key: skillCacheKey(inventory),
    sources: inventory,
  };
}

async function copyResolvedSkills(
  skillsRoot: string,
  sources: readonly {
    readonly skills: readonly {
      readonly name: string;
      readonly path: string;
    }[];
  }[],
): Promise<void> {
  await mkdir(skillsRoot, { recursive: true });
  const copied = new Map<string, string>();
  for (const source of sources) {
    for (const skill of source.skills) {
      const previous = copied.get(skill.name);
      if (previous !== undefined && previous !== skill.path) {
        throw new Error(
          `duplicate Antigravity skill ${JSON.stringify(skill.name)} from ` +
            `${previous} and ${skill.path}`,
        );
      }
      if (previous !== undefined) continue;
      copied.set(skill.name, skill.path);
      await cp(skill.path, join(skillsRoot, skill.name), {
        recursive: true,
        dereference: true,
      });
    }
  }
}

async function publishInOrder(
  tmpRoot: string,
  root: string,
  manifest: AntigravitySkillCacheManifest,
): Promise<void> {
  const previous = publications.get(root) ?? Promise.resolve();
  const attempt = previous.then(async () => {
    if (await validateAntigravitySkillCache(root, manifest)) {
      await rm(tmpRoot, { recursive: true, force: true });
      return;
    }
    await publish(tmpRoot, root, manifest);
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
  manifest: AntigravitySkillCacheManifest,
): Promise<void> {
  const staleRoot = `${root}.${randomUUID()}.stale`;
  try {
    await rename(root, staleRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    await rename(tmpRoot, root);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Windows reports an occupied directory as EPERM during concurrent publish.
    if (
      code !== 'EEXIST' &&
      code !== 'ENOTEMPTY' &&
      !(process.platform === 'win32' && code === 'EPERM')
    ) {
      throw error;
    }
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    if (!(await validateAntigravitySkillCache(root, manifest))) {
      throw new Error(
        `invalid Antigravity skill cache at ${root} after a concurrent publish`,
        { cause: error },
      );
    }
  } finally {
    await rm(staleRoot, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}

function skillCacheKey(
  inventory: readonly { readonly name: string; readonly path: string }[],
): string {
  const roots = inventory.map(({ name, path }) => ({ name, path }));
  return createHash('sha256')
    .update(JSON.stringify(roots))
    .digest('hex')
    .slice(0, 24);
}

function uniqueSkillSources(
  sources: readonly AgentRuntimeSkillSource[],
): AgentRuntimeSkillSource[] {
  const byRoot = new Map<string, AgentRuntimeSkillSource>();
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
  const realRoot = await realpath(skillRoot);
  const walk = async (
    dir: string,
    relPrefix: string,
    ancestors: ReadonlySet<string>,
  ): Promise<void> => {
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
          throw new Error(
            `cyclic symlink detected in Antigravity skill at ${fullPath}`,
          );
        }
        hash.update(`D\0${relPath}\0`);
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(realDir);
        await walk(fullPath, relPath, nextAncestors);
      } else if (info.isFile()) {
        const bytes = await readFile(fullPath);
        hash.update(`F\0${relPath}\0${bytes.byteLength}\0`);
        hash.update(bytes);
      } else {
        throw new Error(
          `unsupported filesystem entry in Antigravity skill at ${fullPath}`,
        );
      }
    }
  };
  await walk(skillRoot, '', new Set([realRoot]));
  return hash.digest('hex');
}
