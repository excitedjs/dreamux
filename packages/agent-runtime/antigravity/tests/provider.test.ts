import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  AgentRuntimeCreateContext,
  DreamuxLogger,
} from '@excitedjs/dreamux-types';
import { isUnsupportedFeatureError } from '@excitedjs/dreamux-utils';
import { describe, expect, it } from 'vitest';

import { defaultAntigravityConfig } from '../src/config.js';
import providerFactory, {
  createAntigravityAgentRuntimeProvider,
} from '../src/index.js';
import { antigravityRuntimeKey } from '../src/runtime-options.js';

const logger: DreamuxLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  trace() {},
  child: () => logger,
};

describe('Antigravity provider', () => {
  it('exports the neutral provider factory and config reader', async () => {
    const provider = await providerFactory({ ref: 'npm:test' });
    expect(provider).toBeDefined();
    expect(
      provider.config?.read(
        {},
        {
          providerRef: 'npm:test',
          agentId: 'agent',
          file: 'config.json',
          prefix: '',
        },
      ),
    ).toEqual(defaultAntigravityConfig());
    expect(createAntigravityAgentRuntimeProvider).toBeTypeOf('function');
  });

  it.each([
    { label: 'string root', schema: { type: 'string' } },
    {
      label: 'array root',
      schema: { type: 'array', items: { type: 'string' } },
    },
    {
      label: 'missing root type',
      schema: { properties: { ok: { type: 'boolean' } } },
    },
  ])(
    'rejects structured output with $label before launching any transport',
    async ({ schema }) => {
      const provider = createAntigravityAgentRuntimeProvider();
      const context = {
        config: defaultAntigravityConfig(),
        outputSchema: schema,
      } as unknown as AgentRuntimeCreateContext<
        ReturnType<typeof defaultAntigravityConfig>
      >;
      await expect(provider.createRuntime(context)).rejects.toSatisfy((error) =>
        isUnsupportedFeatureError(error, 'outputSchema'),
      );
    },
  );

  it.each(['acp', 'tmux'] as const)(
    'routes %s config with outputSchema to stream-json and materializes add-dir rules',
    async (transport) => {
      const root = await mkdtemp(join(tmpdir(), 'antigravity-provider-'));
      let runtime: Awaited<
        ReturnType<
          ReturnType<
            typeof createAntigravityAgentRuntimeProvider
          >['createRuntime']
        >
      > | null = null;
      try {
        const script = join(root, 'fake-agy.mjs');
        await writeFile(
          script,
          `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', () => {
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv-provider',
      status: 'SUCCESS',
      structured_output: { ok: process.argv.includes('--json-schema') },
    },
  }) + '\\n');
});
`,
          { mode: 0o700 },
        );
        await chmod(script, 0o700);
        let bin = script;
        if (process.platform === 'win32') {
          bin = join(root, 'fake-agy.cmd');
          await writeFile(
            bin,
            '@ECHO off\r\nSET dp0=%~dp0\r\nSET "_prog=node.exe"\r\n"%_prog%" "%dp0%\\fake-agy.mjs" %*\r\n',
          );
        }

        const provider = createAntigravityAgentRuntimeProvider();
        const context: AgentRuntimeCreateContext<
          ReturnType<typeof defaultAntigravityConfig>
        > = {
          identity: { runtimeId: 'provider-schema-test', sessionId: null },
          config: { ...defaultAntigravityConfig(), transport, bin },
          cwd: root,
          mcpServers: [],
          skillSources: [],
          disabledFeatures: [],
          systemPrompt: { append: ['workflow role'] },
          outputSchema: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
            required: ['ok'],
          },
          paths: {
            cacheDir: () => root,
            logsDir: () => root,
            runtimeSocketDirs: () => [],
          },
          state: { async publish() {} },
          events: () => undefined,
          logger,
        };
        runtime = await provider.createRuntime(context);
        await runtime.start();
        const admission = await runtime.submit({ text: 'check route' });
        expect(admission.status).toBe('submitted');
        if (admission.status === 'submitted') {
          expect(await admission.submission.settled).toEqual({
            kind: 'completion',
            completion: { status: 'completed', resultText: '{"ok":true}' },
          });
        }
        const file = join(
          root,
          'antigravity',
          'native-customizations',
          antigravityRuntimeKey(context),
          '.agents',
          'rules',
          'dreamux.md',
        );
        const text = await readFile(file, 'utf8');
        expect(text).toContain('workflow role');
      } finally {
        await runtime?.stop().catch(() => undefined);
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('rejects prompt replacement on the append-only ACP protocol', async () => {
    const provider = createAntigravityAgentRuntimeProvider();
    const context = {
      config: { ...defaultAntigravityConfig(), transport: 'acp' },
      systemPrompt: { replace: 'replacement' },
    } as unknown as AgentRuntimeCreateContext<
      ReturnType<typeof defaultAntigravityConfig>
    >;
    await expect(provider.createRuntime(context)).rejects.toSatisfy((error) =>
      isUnsupportedFeatureError(error, 'systemPrompt.replace'),
    );
  });

  it.each(['acp', 'tmux'] as const)(
    'accepts alternate replacement and append representations for %s',
    async (transport) => {
      const root = await mkdtemp(join(tmpdir(), 'antigravity-provider-'));
      try {
        const provider = createAntigravityAgentRuntimeProvider();
        const context: AgentRuntimeCreateContext<
          ReturnType<typeof defaultAntigravityConfig>
        > = {
          identity: { runtimeId: 'provider-test', sessionId: null },
          config: { ...defaultAntigravityConfig(), transport },
          cwd: root,
          mcpServers: [],
          skillSources: [],
          disabledFeatures: [],
          systemPrompt: {
            replace: 'replacement-only text',
            append: ['append text'],
          },
          paths: {
            cacheDir: () => root,
            logsDir: () => root,
            runtimeSocketDirs: () => [],
          },
          state: { async publish() {} },
          events: () => undefined,
          logger,
        };
        await expect(provider.createRuntime(context)).resolves.toBeDefined();
        if (transport === 'tmux') {
          const file = join(
            root,
            'antigravity',
            'native-customizations',
            antigravityRuntimeKey(context),
            '.agents',
            'rules',
            'dreamux.md',
          );
          const text = await readFile(file, 'utf8');
          expect(text).toContain('append text');
          expect(text).not.toContain('replacement-only text');
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
