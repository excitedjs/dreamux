/**
 * The built-in bootstrap plugin (`builtin:bootstrap`, opt-in through
 * `plugins[]`).
 *
 * The Dispatcher cwd's `.workspace/` holds two user-owned profile files,
 * `identity.md` and `user.md`, plus an optional Dispatcher-owned `memory.md`
 * for concise cross-session personal notes. While either profile file is
 * missing, the Dispatcher Agent gets a guide (also written to
 * `.workspace/bootstrap.md`) to create them with the user; once both exist,
 * the Dispatcher gets them rendered into its launch prompt and the guide file
 * is removed. Whenever `memory.md` exists and is non-empty, it is injected
 * into the Dispatcher launch prompt on either branch. This plugin taps only
 * `dispatcher.hooks.launch`: TeamLeaders and TeamMates receive nothing and
 * rely on their runtime provider's own memory.
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { DreamuxPlugin } from '@excitedjs/dreamux-types';

import { BOOTSTRAP_GUIDE, renderMemory, renderProfile } from './guide.js';

interface WorkspaceFiles {
  identity: string | null;
  user: string | null;
  memory: string | null;
}

async function readOptional(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    // A missing file is the normal "not created yet" branch; any other error
    // propagates and core skips this tap's changes.
    if ((err as { code?: unknown }).code === 'ENOENT') return null;
    throw err;
  }
}

async function readWorkspaceFiles(dir: string): Promise<WorkspaceFiles> {
  return {
    identity: await readOptional(join(dir, 'identity.md')),
    user: await readOptional(join(dir, 'user.md')),
    memory: await readOptional(join(dir, 'memory.md')),
  };
}

function hasCompleteProfile(
  files: WorkspaceFiles,
): files is { identity: string; user: string; memory: string | null } {
  return files.identity !== null && files.user !== null;
}

export default function createBootstrapPlugin(): DreamuxPlugin {
  return {
    name: 'bootstrap',
    server(host) {
      host.hooks.dispatcher.tap('bootstrap', (dispatcher) => {
        const dir = join(dispatcher.cwd, '.workspace');

        dispatcher.hooks.launch.tapPromise('bootstrap', async (draft) => {
          const files = await readWorkspaceFiles(dir);
          if (hasCompleteProfile(files)) {
            await rm(join(dir, 'bootstrap.md'), { force: true });
            draft.instructions.push(renderProfile(dir, files));
            return;
          }
          // `.workspace/` does not exist until something first creates it
          // (core creates it with the first managed worktree).
          await mkdir(dir, { recursive: true });
          await writeFile(join(dir, 'bootstrap.md'), BOOTSTRAP_GUIDE);
          draft.instructions.push(BOOTSTRAP_GUIDE);
          if (files.memory !== null && files.memory.trim() !== '') {
            draft.instructions.push(renderMemory(dir, files.memory));
          }
        });
      });
    },
  };
}
