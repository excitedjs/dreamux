import { execFile } from 'node:child_process';
import {
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import {
  encodePiCwd,
  encodePiResolvedCwd,
  findPiSessionFile,
  resolvePiAgentDir,
  resolvePiSessionsDir,
} from '../src/paths.js';
import { parsePiVersion, piVersionSatisfies } from '../src/version.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('version parsing', () => {
  it('parses plain and prefixed semver strings', () => {
    expect(parsePiVersion('1.7.0')).toEqual({ major: 1, minor: 7, patch: 0 });
    expect(parsePiVersion('pi 1.1.0\n')).toEqual({
      major: 1,
      minor: 1,
      patch: 0,
    });
    expect(parsePiVersion('unknown')).toBeNull();
  });

  it('enforces minimum Pi 1.1.0', () => {
    expect(piVersionSatisfies('1.1.0')).toBe(true);
    expect(piVersionSatisfies('1.7.0')).toBe(true);
    expect(piVersionSatisfies('2.0.0')).toBe(true);
    expect(piVersionSatisfies('1.0.4')).toBe(false);
    expect(piVersionSatisfies('0.73.1')).toBe(false);
    expect(piVersionSatisfies('')).toBe(false);
  });
});

describe('Pi path resolution', () => {
  it('resolves operator state root from PI_CODING_AGENT_DIR (including relative to cwd) or home', () => {
    const home = resolve('home-alice');
    const cwd = resolve('workspace-cwd');
    expect(resolvePiAgentDir({ HOME: home })).toBe(join(home, '.pi', 'agent'));
    expect(
      resolvePiAgentDir({
        HOME: home,
        PI_CODING_AGENT_DIR: '~/custom-pi',
      }),
    ).toBe(join(home, 'custom-pi'));
    expect(
      resolvePiAgentDir(
        { HOME: home, PI_CODING_AGENT_DIR: 'rel-agent' },
        undefined,
        cwd,
      ),
    ).toBe(join(cwd, 'rel-agent'));
  });

  it('encodes both POSIX and Windows resolved paths identically to Pi', () => {
    expect(encodePiResolvedCwd('/data/work/repo')).toBe('--data-work-repo--');
    expect(encodePiResolvedCwd('C:\\Users\\alice\\repo')).toBe(
      '--C--Users-alice-repo--',
    );
    const localCwd = resolve('dreamux-pi-cwd');
    expect(encodePiCwd(localCwd)).toBe(encodePiResolvedCwd(localCwd));
  });

  it('follows Pi 1.7.0 session-dir precedence including settings.json sessionDir and two-token CLI flags', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dreamux-pi-prec-'));
    tempDirs.push(root);
    const cwd = join(root, 'workspace');
    const home = join(root, 'home');
    const envAgentDir = join(root, 'env-agent');
    const cliAgentDir = join(root, 'cli-agent');
    const envSessionDir = join(root, 'env-sessions');
    const cliSessionDir = join(root, 'cli-sessions');
    const settingsSessionDir = join(root, 'settings-sessions');
    await mkdir(envAgentDir, { recursive: true });
    await writeFile(
      join(envAgentDir, 'settings.json'),
      JSON.stringify({ sessionDir: settingsSessionDir }),
      'utf8',
    );

    const baseEnv = {
      HOME: home,
      PI_CODING_AGENT_DIR: envAgentDir,
      PI_CODING_AGENT_SESSION_DIR: envSessionDir,
    };

    expect(
      await resolvePiSessionsDir(cwd, baseEnv, [
        '--session-dir',
        cliSessionDir,
      ]),
    ).toEqual({ dir: cliSessionDir, customDir: true });

    expect(await resolvePiSessionsDir(cwd, baseEnv, [])).toEqual({
      dir: envSessionDir,
      customDir: true,
    });

    // settings.json sessionDir applies when CLI/env sessionDir are unset.
    expect(
      await resolvePiSessionsDir(
        cwd,
        { HOME: home, PI_CODING_AGENT_DIR: envAgentDir },
        [],
      ),
    ).toEqual({ dir: settingsSessionDir, customDir: true });

    // Project-local `<cwd>/.pi/settings.json` (including UTF-8 BOM) overrides global `<agentDir>/settings.json` (R2-B5, R3-B3).
    const projectSessionDir = join(root, 'project-sessions');
    await mkdir(join(cwd, '.pi'), { recursive: true });
    await writeFile(
      join(cwd, '.pi', 'settings.json'),
      `\uFEFF${JSON.stringify({ sessionDir: projectSessionDir })}`,
      'utf8',
    );
    expect(
      await resolvePiSessionsDir(
        cwd,
        { HOME: home, PI_CODING_AGENT_DIR: envAgentDir },
        [],
      ),
    ).toEqual({ dir: projectSessionDir, customDir: true });

    // CLI and env sessionDir still outrank project-local settings.json.
    expect(await resolvePiSessionsDir(cwd, baseEnv, [])).toEqual({
      dir: envSessionDir,
      customDir: true,
    });

    // Two-token --agent-dir switches agentDir (when project settings do not set sessionDir).
    await rm(join(cwd, '.pi', 'settings.json'));
    expect(
      await resolvePiSessionsDir(
        cwd,
        { HOME: home, PI_CODING_AGENT_DIR: envAgentDir },
        ['--agent-dir', cliAgentDir],
      ),
    ).toEqual({
      dir: join(cliAgentDir, 'sessions', encodePiCwd(await realpath(cwd))),
      customDir: false,
    });
  });

  it('locates exact session file by header id, respects cwd under custom session dir, and skips .jsonl directories', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dreamux-pi-paths-'));
    tempDirs.push(root);
    const workA = join(root, 'work-a');
    const workB = join(root, 'work-b');
    const customDir = join(root, 'custom-sessions');
    await mkdir(workA, { recursive: true });
    await mkdir(workB, { recursive: true });
    await mkdir(customDir, { recursive: true });
    // Directory ending in .jsonl must not throw EISDIR during discovery.
    await mkdir(join(customDir, '2026-12-01_bogus.jsonl'), { recursive: true });

    const sessionFile = join(
      customDir,
      '2026-12-01T00-00-00-000Z_sess-1.jsonl',
    );
    await writeFile(
      sessionFile,
      `${JSON.stringify({
        type: 'session',
        version: 3,
        id: 'sess-1',
        timestamp: '2026-12-01T00:00:00.000Z',
        cwd: workA,
      })}\n`,
      'utf8',
    );

    const hit = await findPiSessionFile({
      sessionId: 'sess-1',
      cwd: workA,
      env: { PI_CODING_AGENT_SESSION_DIR: customDir },
    });
    expect(hit).not.toBeNull();
    expect(hit?.sessionId).toBe('sess-1');

    // Different cwd under shared --session-dir must not match.
    const miss = await findPiSessionFile({
      sessionId: 'sess-1',
      cwd: workB,
      env: { PI_CODING_AGENT_SESSION_DIR: customDir },
    });
    expect(miss).toBeNull();
  });

  it('canonicalizes symlinked workspace cwd and skips non-regular FIFO files during discovery', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dreamux-pi-sym-'));
    tempDirs.push(root);
    const realWork = join(root, 'real-work');
    const linkWork = join(root, 'link-work');
    const agentDir = join(root, 'agent');
    await mkdir(realWork, { recursive: true });
    await mkdir(agentDir, { recursive: true });

    let symlinkCreated = true;
    try {
      await symlink(realWork, linkWork, 'dir');
    } catch {
      symlinkCreated = false;
    }

    if (symlinkCreated) {
      const resolvedReal = await resolvePiSessionsDir(
        realWork,
        { PI_CODING_AGENT_DIR: agentDir },
        [],
      );
      const resolvedLink = await resolvePiSessionsDir(
        linkWork,
        { PI_CODING_AGENT_DIR: agentDir },
        [],
      );
      expect(resolvedLink).toEqual(resolvedReal);

      // Custom --session-dir header cwd matching also canonicalizes symlinks.
      const customDir = join(root, 'custom');
      await mkdir(customDir, { recursive: true });
      const physicalWork = await realpath(realWork);
      await writeFile(
        join(customDir, '2026-12-01T00-00-00-000Z_sess-sym.jsonl'),
        `${JSON.stringify({
          type: 'session',
          version: 3,
          id: 'sess-sym',
          timestamp: '2026-12-01T00:00:00.000Z',
          cwd: physicalWork,
        })}\n`,
        'utf8',
      );
      const hit = await findPiSessionFile({
        sessionId: 'sess-sym',
        cwd: linkWork,
        env: { PI_CODING_AGENT_SESSION_DIR: customDir },
      });
      expect(hit?.sessionId).toBe('sess-sym');
    }

    if (process.platform !== 'win32') {
      const fifoDir = join(root, 'fifo-sessions');
      await mkdir(fifoDir, { recursive: true });
      const execFileAsync = promisify(execFile);
      let fifoCreated = true;
      try {
        await execFileAsync('mkfifo', [join(fifoDir, '2026-12-01_pipe.jsonl')]);
      } catch {
        fifoCreated = false;
      }
      if (fifoCreated) {
        await writeFile(
          join(fifoDir, '2026-12-01T00-00-00-000Z_sess-fifo.jsonl'),
          `${JSON.stringify({
            type: 'session',
            version: 3,
            id: 'sess-fifo',
            timestamp: '2026-12-01T00:00:00.000Z',
            cwd: realWork,
          })}\n`,
          'utf8',
        );
        const found = await findPiSessionFile({
          sessionId: 'sess-fifo',
          cwd: realWork,
          env: { PI_CODING_AGENT_SESSION_DIR: fifoDir },
        });
        expect(found?.sessionId).toBe('sess-fifo');
      }
    }
  });
});
