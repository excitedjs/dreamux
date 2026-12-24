import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

import {
  errorMessage,
  SupervisedChild,
  type SupervisedChildExit,
} from '@excitedjs/dreamux-utils';

/** A command may still be writing to the checkout. Leave recovery to its record. */
export class WorktreeTerminationUnproven extends Error {}

export interface CommandExit extends SupervisedChildExit {
  output: string;
}

export function describeCommandExit(outcome: CommandExit): string {
  const detail =
    outcome.code !== null
      ? `exit code ${outcome.code}`
      : `signal ${outcome.signal ?? 'unknown'}`;
  const tail = outcome.output.trim();
  return `(${detail})${tail !== '' ? `: ${tail}` : ''}`;
}

/** Both Git and foreground setup must release all writers before rollback. */
export async function runForeground(input: {
  command: string;
  args?: readonly string[];
  cwd: string;
  shell?: boolean;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal | undefined;
}): Promise<CommandExit> {
  input.signal?.throwIfAborted();
  const tree = new SupervisedChild({
    kind: 'spawn',
    command: input.command,
    args: input.args ?? [],
    options: {
      cwd: input.cwd,
      shell: input.shell ?? false,
      env: input.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  });
  let exit;
  try {
    exit = await waitForCommand(await tree.start(), input.signal);
  } catch (error) {
    await stopTree(tree);
    input.signal?.throwIfAborted();
    throw error;
  }
  if (exit.code === 0) await tree.detach();
  else await stopTree(tree);
  return exit;
}

async function stopTree(tree: SupervisedChild): Promise<void> {
  try {
    await tree.stop();
  } catch (cause) {
    throw new WorktreeTerminationUnproven(
      `could not prove worktree command termination: ${errorMessage(cause)}`,
      { cause },
    );
  }
}

/** A successful script can leave a daemon holding its pipes open. */
export async function waitForCommand(
  child: ChildProcess,
  signal?: AbortSignal,
): Promise<CommandExit> {
  let output = '';
  const append = (chunk: string): void => {
    // Keep only the diagnostic tail of potentially noisy installs.
    output = (output + chunk).slice(-4096);
  };
  child.stdout?.setEncoding('utf8').on('data', append);
  child.stderr?.setEncoding('utf8').on('data', append);
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
  });
  const [code, exitSignal] = await once(child, 'exit', { signal });
  if (code !== 0) {
    // Allow trailing stderr to drain on a fast failure.
    await Promise.race([closed, delay(50, undefined, { ref: false })]);
  }
  return { code, signal: exitSignal, output };
}
