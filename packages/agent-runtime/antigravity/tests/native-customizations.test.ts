import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AgentRuntimeCreateContext } from '@excitedjs/dreamux-types';
import { afterEach, describe, expect, it } from 'vitest';

import { defaultAntigravityConfig } from '../src/config.js';
import { prepareNativeCustomizations } from '../src/native-customizations.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dispose) => dispose()));
});

describe('prepareNativeCustomizations', () => {
  it('shares one skill cache directory across ACP runtimes with different runtimeIds and refreshes in place', async () => {
    const { context, dir, firstSkill } = await fixture();
    const first = await prepareNativeCustomizations(context);
    const second = await prepareNativeCustomizations({
      ...context,
      identity: { runtimeId: 'another-runtime', sessionId: null },
    });
    expect(first.skillAddDir).not.toBeNull();
    const root = first.skillAddDir!;
    expect(second.skillAddDir).toBe(root);
    expect(second.nativeLogPath).not.toBe(first.nativeLogPath);
    expect(root.startsWith(join(dir, 'cache', 'antigravity', 'skills'))).toBe(
      true,
    );
    expect(await readdir(join(root, '.agents', 'skills'))).toEqual(['one']);
    const copiedFirst = join(root, '.agents', 'skills', 'one');
    const firstStat = await lstat(copiedFirst);
    expect(firstStat.isDirectory()).toBe(true);
    expect(firstStat.isSymbolicLink()).toBe(false);
    await expect(readFile(join(copiedFirst, 'SKILL.md'), 'utf8')).resolves.toBe(
      '---\nname: one\n---\n',
    );
    await expect(
      readdir(join(dir, 'cache', 'antigravity', 'native-customizations')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readdir(join(dir, '.gemini', 'config', 'agents')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    await writeFile(
      join(firstSkill, 'SKILL.md'),
      '---\nname: one\ndescription: "edited"\n---\n',
    );
    const updated = await prepareNativeCustomizations(context);
    expect(updated.skillAddDir).toBe(root);
    await expect(readFile(join(copiedFirst, 'SKILL.md'), 'utf8')).resolves.toBe(
      '---\nname: one\ndescription: "edited"\n---\n',
    );

    const renamed = join(dir, 'sources', 'two');
    await rename(firstSkill, renamed);
    const refreshed = await prepareNativeCustomizations(context);
    expect(refreshed.skillAddDir).toBe(root);
    expect(await readdir(join(root, '.agents', 'skills'))).toEqual(['two']);
    const copiedSecond = join(root, '.agents', 'skills', 'two');
    const secondStat = await lstat(copiedSecond);
    expect(secondStat.isDirectory()).toBe(true);
    expect(secondStat.isSymbolicLink()).toBe(false);
    await expect(
      readFile(join(copiedSecond, 'SKILL.md'), 'utf8'),
    ).resolves.toBe('---\nname: one\ndescription: "edited"\n---\n');
  });

  it('adds per-runtime tmux MCP config and role rules in native-customizations cache', async () => {
    const { context, dir } = await fixture();
    const options = await prepareNativeCustomizations({
      ...context,
      config: { ...context.config, transport: 'tmux' },
      mcpServers: [
        {
          name: 'selected',
          command: 'example',
          args: ['serve'],
          env: { TEST_VALUE: 'public' },
        },
      ],
      systemPrompt: { append: ['role instruction'] },
    });
    const root = options.skillAddDir!;
    expect(
      root.startsWith(
        join(dir, 'cache', 'antigravity', 'native-customizations'),
      ),
    ).toBe(true);
    const mcp = JSON.parse(
      await readFile(join(root, '.agents', 'mcp_config.json'), 'utf8'),
    );
    expect(mcp).toEqual({
      mcpServers: {
        selected: {
          command: 'example',
          args: ['serve'],
          env: { TEST_VALUE: 'public' },
        },
      },
    });
    const rule = await readFile(
      join(root, '.agents', 'rules', 'dreamux.md'),
      'utf8',
    );
    expect(rule).toBe('---\ntrigger: always_on\n---\nrole instruction\n');
    expect(rule).not.toContain('disabledTools');
    const copiedSkill = join(root, '.agents', 'skills', 'one');
    const copiedStat = await lstat(copiedSkill);
    expect(copiedStat.isDirectory()).toBe(true);
    expect(copiedStat.isSymbolicLink()).toBe(false);
    await expect(readFile(join(copiedSkill, 'SKILL.md'), 'utf8')).resolves.toBe(
      '---\nname: one\n---\n',
    );
  });

  it('adds per-runtime MCP config and role rules in provider cache for outputSchema even under ACP config', async () => {
    const { context, dir } = await fixture();
    const options = await prepareNativeCustomizations({
      ...context,
      config: { ...context.config, transport: 'acp' },
      skillSources: [],
      mcpServers: [
        {
          name: 'selected',
          command: 'example',
          args: ['serve'],
        },
      ],
      systemPrompt: { append: ['structured instruction'] },
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
      },
    });
    const root = options.skillAddDir!;
    expect(
      root.startsWith(
        join(dir, 'cache', 'antigravity', 'native-customizations'),
      ),
    ).toBe(true);
    const mcp = JSON.parse(
      await readFile(join(root, '.agents', 'mcp_config.json'), 'utf8'),
    );
    expect(mcp).toEqual({
      mcpServers: {
        selected: {
          command: 'example',
          args: ['serve'],
        },
      },
    });
    const rule = await readFile(
      join(root, '.agents', 'rules', 'dreamux.md'),
      'utf8',
    );
    expect(rule).toBe('---\ntrigger: always_on\n---\nstructured instruction\n');
  });

  it('omits --add-dir when Core supplies no skills and no per-runtime files', async () => {
    const { context } = await fixture();
    const options = await prepareNativeCustomizations({
      ...context,
      skillSources: [],
    });
    expect(options.skillAddDir).toBeNull();
  });
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'agy-acp-options-test-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const firstSkill = join(dir, 'sources', 'one');
  await mkdir(firstSkill, { recursive: true });
  await writeFile(join(firstSkill, 'SKILL.md'), '---\nname: one\n---\n');
  const context: AgentRuntimeCreateContext<
    ReturnType<typeof defaultAntigravityConfig>
  > = {
    identity: { runtimeId: 'runtime', sessionId: null },
    config: {
      ...defaultAntigravityConfig(),
      transport: 'acp',
      extra_env: { HOME: dir },
    },
    cwd: dir,
    mcpServers: [],
    skillSources: [
      { name: 'test', path: join(dir, 'sources'), source: 'admin' },
    ],
    disabledFeatures: ['userInterrupt', 'cron'],
    paths: {
      cacheDir: () => join(dir, 'cache'),
      logsDir: () => join(dir, 'logs'),
      runtimeSocketDirs: () => [],
    },
    state: { publish: async () => undefined },
    events: () => undefined,
    logger: {
      trace: () => undefined,
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      child: () => context.logger,
    },
  };
  return { context, dir, firstSkill };
}
