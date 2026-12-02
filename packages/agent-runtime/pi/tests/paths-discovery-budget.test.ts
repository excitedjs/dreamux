import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const opendirOverride = vi.hoisted(() => ({
  entries: null as readonly string[] | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    opendir: async (...args: Parameters<typeof actual.opendir>) => {
      if (opendirOverride.entries === null) {
        return actual.opendir(...args);
      }
      const names = opendirOverride.entries;
      return {
        async *[Symbol.asyncIterator]() {
          for (const name of names) {
            yield { name };
          }
        },
        close: async () => undefined,
      } as unknown as Awaited<ReturnType<typeof actual.opendir>>;
    },
  };
});

import { findPiSessionFile } from '../src/paths.js';

const tempDirs: string[] = [];

afterEach(async () => {
  opendirOverride.entries = null;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Pi session discovery scan budget (R3-B2)', () => {
  it('validates an exact _<sessionId>.jsonl candidate immediately during streaming before a >20,000-entry directory exhausts budget', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dreamux-pi-r3b2-'));
    tempDirs.push(root);
    const cwd = join(root, 'repo');
    const sharedDir = join(root, 'shared-sessions');
    await mkdir(cwd, { recursive: true });
    await mkdir(sharedDir, { recursive: true });
    const targetName = '2026-12-01T00-00-00-000Z_target-sess.jsonl';
    await writeFile(
      join(sharedDir, targetName),
      `${JSON.stringify({
        type: 'session',
        version: 3,
        id: 'target-sess',
        timestamp: '2026-12-01T00:00:00.000Z',
        cwd,
      })}\n`,
      'utf8',
    );

    const names: string[] = [targetName];
    for (let i = 0; i < 20_005; i += 1) {
      names.push(`2026-12-01T00-00-00-000Z_other-${i}.jsonl`);
    }
    opendirOverride.entries = names;

    const hit = await findPiSessionFile({
      sessionId: 'target-sess',
      cwd,
      env: { PI_CODING_AGENT_SESSION_DIR: sharedDir },
    });
    expect(hit).not.toBeNull();
    expect(hit?.sessionId).toBe('target-sess');

    // Missing session in the same >20,000-entry directory still hits scan_unsupported.
    await expect(
      findPiSessionFile({
        sessionId: 'missing-sess',
        cwd,
        env: { PI_CODING_AGENT_SESSION_DIR: sharedDir },
      }),
    ).rejects.toMatchObject({
      name: 'AgentActivityError',
      reason: 'provider_failure',
    });
  });
});
