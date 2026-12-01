import { describe, expect, it } from 'vitest';

import type {
  AgentRuntimeDiagnosticContext,
  AgentRuntimeDiagnosticRunner,
} from '@excitedjs/dreamux-types';
import { RuleViolation } from '@excitedjs/dreamux-utils';

import {
  buildPiRpcArgs,
  piSystemPromptAppendContent,
  serializePiMcpServers,
} from '../src/args.js';
import {
  DEFAULT_PI_BIN,
  defaultPiConfig,
  readPiConfig,
  type PiConfig,
} from '../src/config.js';
import { piAgentRuntimeDiagnostic } from '../src/diagnostic.js';

describe('readPiConfig', () => {
  it('applies defaults and tolerates unknown keys', () => {
    const cfg = readPiConfig(
      { legacy_unused_field: 123 },
      'config.json',
      'agents[0].config.',
    );
    expect(cfg).toEqual(defaultPiConfig());
    expect(cfg.bin).toBe(DEFAULT_PI_BIN);
  });

  it('parses valid aligned fields', () => {
    const cfg = readPiConfig(
      {
        bin: '/opt/bin/pi',
        model: 'anthropic/claude-sonnet-4-5',
        effort: 'high',
        extra_args: ['--offline'],
        extra_env: { PI_OFFLINE: '1' },
      },
      'config.json',
      'agents[0].config.',
    );
    expect(cfg).toEqual({
      bin: '/opt/bin/pi',
      model: 'anthropic/claude-sonnet-4-5',
      effort: 'high',
      extra_args: ['--offline'],
      extra_env: { PI_OFFLINE: '1' },
    });
  });

  it.each([
    ['bin', '   '],
    ['model', ''],
    ['effort', '  '],
  ])('rejects empty %s with RuleViolation', (field, value) => {
    expect(() =>
      readPiConfig({ [field]: value }, 'config.json', 'agents[0].config.'),
    ).toThrow(RuleViolation);
  });

  it('rejects wrong types with RuleViolation', () => {
    expect(() =>
      readPiConfig({ extra_args: 'not-array' }, 'config.json', 'cfg.'),
    ).toThrow(RuleViolation);
    expect(() =>
      readPiConfig({ extra_env: ['a'] }, 'config.json', 'cfg.'),
    ).toThrow(RuleViolation);
  });
});

describe('buildPiRpcArgs', () => {
  it('builds RPC args with resume, MCP extension, deduped skills, XML-escaped prompt, model, effort, and trailing extra_args', () => {
    const config: PiConfig = {
      bin: 'pi',
      model: 'openai/gpt-5',
      effort: 'xhigh',
      extra_args: ['--offline', '--no-themes'],
      extra_env: {},
    };
    const args = buildPiRpcArgs({
      config,
      resumeSessionPath: '/sessions/2026_abc.jsonl',
      mcpServers: [
        {
          name: 'teammate',
          command: 'node',
          args: ['shim.js'],
          env: { TOKEN: 'secret' },
        },
      ],
      mcpExtensionPath: '/pkg/dist/mcp-extension.js',
      skillSources: [
        { name: 'a', path: '/skills/dispatcher', source: 'dreamux-core' },
        { name: 'b', path: '/skills/dispatcher', source: 'dreamux-core' },
        { name: 'c', path: '/skills/shared', source: 'dreamux-core' },
      ],
      systemPromptAppend: ['Role <one> & "two"', '', 'Second fragment'],
    });

    expect(args).toEqual([
      '--mode',
      'rpc',
      '--session',
      '/sessions/2026_abc.jsonl',
      '-e',
      '/pkg/dist/mcp-extension.js',
      '--skill',
      '/skills/dispatcher',
      '--skill',
      '/skills/shared',
      '--append-system-prompt',
      '<system-reminder>\nRole &lt;one&gt; &amp; "two"\n</system-reminder>\n\n<system-reminder>\nSecond fragment\n</system-reminder>',
      '--model',
      'openai/gpt-5',
      '--thinking',
      'xhigh',
      '--offline',
      '--no-themes',
    ]);
  });

  it('omits optional flags when inputs are empty and loads extension when outputSchemaEnabled is set', () => {
    const args = buildPiRpcArgs({
      config: defaultPiConfig(),
      mcpServers: [],
      skillSources: [],
    });
    expect(args).toEqual(['--mode', 'rpc']);
    expect(piSystemPromptAppendContent([])).toBeUndefined();
    expect(serializePiMcpServers([])).toBeUndefined();

    const schemaArgs = buildPiRpcArgs({
      config: defaultPiConfig(),
      mcpServers: [],
      outputSchemaEnabled: true,
      skillSources: [],
      mcpExtensionPath: '/pkg/dist/mcp-extension.js',
    });
    expect(schemaArgs).toEqual([
      '--mode',
      'rpc',
      '-e',
      '/pkg/dist/mcp-extension.js',
    ]);
  });
});

describe('piAgentRuntimeDiagnostic', () => {
  const baseContext = (
    overrides: Partial<PiConfig> = {},
  ): AgentRuntimeDiagnosticContext<PiConfig> => ({
    runtime_id: 'pi-test',
    config: { ...defaultPiConfig(), ...overrides },
    env: {},
    scope: 'foreground',
    paths: {
      cacheDir: () => '/tmp/cache',
      logsDir: () => '/tmp/logs',
      runtimeSocketDirs: () => [],
    },
  });

  it('declares pi --version bin check', () => {
    expect(piAgentRuntimeDiagnostic.binChecks(baseContext())).toEqual([
      { name: 'Pi CLI binary', bin: 'pi', args: ['--version'] },
    ]);
  });

  it('accepts Pi >= 1.1.0 and rejects older versions', async () => {
    const okRunner: AgentRuntimeDiagnosticRunner = {
      check: async () => true,
      capture: async () => '1.7.0\n',
    };
    const okResult = await piAgentRuntimeDiagnostic.runDiagnostic(
      baseContext(),
      okRunner,
    );
    expect(okResult.ok).toBe(true);
    expect(okResult.errors).toEqual([]);
    expect(okResult.detail).toContain('1.7.0');

    const oldRunner: AgentRuntimeDiagnosticRunner = {
      check: async () => true,
      capture: async () => '0.99.0\n',
    };
    const oldResult = await piAgentRuntimeDiagnostic.runDiagnostic(
      baseContext(),
      oldRunner,
    );
    expect(oldResult.ok).toBe(false);
    expect(oldResult.errors[0]).toContain('requires pi >= 1.1.0');
  });
});
