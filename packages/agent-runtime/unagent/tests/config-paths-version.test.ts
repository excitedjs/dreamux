import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import type {
  AgentRuntimeCreateContext,
  AgentRuntimeLogger,
} from '@excitedjs/dreamux-types';
import { ActivityError, RuleViolation } from '@excitedjs/dreamux-utils';

import {
  DEFAULT_UNAGENT_BIN,
  defaultUnagentConfig,
  readUnagentConfig,
} from '../src/config.js';
import { unagentAgentRuntimeDiagnostic } from '../src/diagnostic.js';
import {
  allocateUnagentSocketPath,
  normalizedUnagentSpawnEnv,
  resolveUnagentDataDir,
  resolveUnagentHome,
  resolveUnagentSessionFile,
} from '../src/paths.js';
import { createUnagentAgentRuntimeProvider } from '../src/provider.js';
import {
  buildUnagentDaemonArgs,
  buildUnagentHostModel,
  buildUnagentHostOptions,
  buildUnagentMcpServers,
} from '../src/runtime.js';
import { isValidUnagentVersion, parseUnagentVersion } from '../src/version.js';

const silentLogger: AgentRuntimeLogger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

describe('config, paths, version, and provider contracts', () => {
  it('parses defaults with least-privilege MCP opt-in and agent-tool allow on', () => {
    const cfg = readUnagentConfig({}, 'config.json', 'agent.config.');
    expect(cfg).toEqual({
      bin: DEFAULT_UNAGENT_BIN,
      provider: null,
      model: null,
      effort: null,
      data_dir: null,
      settings: null,
      profile: null,
      auto_approve_injected_mcp: false,
      auto_approve_agent_tools: true,
      allowed_read_roots: [],
      approval_mode: 'allow-all',
      extra_args: [],
      extra_env: {},
    });
    expect(
      readUnagentConfig(
        { auto_approve_agent_tools: false },
        'config.json',
        'agent.config.',
      ).auto_approve_agent_tools,
    ).toBe(false);
  });

  it('rejects empty bin or optional path strings and non-boolean opt-in flag', () => {
    expect(() =>
      readUnagentConfig({ bin: '   ' }, 'config.json', 'a.'),
    ).toThrow(RuleViolation);
    expect(() =>
      readUnagentConfig({ data_dir: '' }, 'config.json', 'a.'),
    ).toThrow(RuleViolation);
    expect(() =>
      readUnagentConfig(
        { auto_approve_injected_mcp: 'yes' },
        'config.json',
        'a.',
      ),
    ).toThrow(RuleViolation);
    expect(() =>
      readUnagentConfig(
        { auto_approve_agent_tools: 'yes' },
        'config.json',
        'a.',
      ),
    ).toThrow(RuleViolation);
  });

  it('resolves UNAGENT_HOME, data_dir precedence, and rejects traversal session ids', () => {
    const exampleHome = resolve('/home/example');
    expect(resolveUnagentHome({ HOME: exampleHome })).toBe(
      join(exampleHome, '.unAgent'),
    );
    expect(
      resolveUnagentHome({ HOME: exampleHome, UNAGENT_HOME: '~/custom-ua' }),
    ).toBe(join(exampleHome, 'custom-ua'));

    const overrideDir = resolve('/tmp/override-ua');
    const cfg = {
      ...defaultUnagentConfig(),
      data_dir: resolve('/var/data/ua'),
      extra_args: ['--data-dir', overrideDir],
    };
    expect(
      resolveUnagentDataDir(cfg, { HOME: exampleHome }, resolve('/work')),
    ).toBe(overrideDir);

    const varUa = resolve('/var/ua');
    expect(resolveUnagentSessionFile(varUa, 'sess-123').path).toBe(
      join(varUa, 'sessions', 'sess-123', 'events.jsonl'),
    );
    expect(() => resolveUnagentSessionFile(varUa, '../escape')).toThrow(
      ActivityError,
    );
    expect(() => resolveUnagentSessionFile(varUa, 'a/b')).toThrow(
      ActivityError,
    );
  });

  it('allocates socket paths within the Unix sun_path budget', () => {
    const tooLong = `/${'a'.repeat(110)}`;
    const chosen = allocateUnagentSocketPath(
      [tooLong, '/tmp'],
      'rt-1',
      'linux',
    );
    expect(chosen.startsWith(join('/tmp', 'ua-'))).toBe(true);
    expect(chosen.endsWith('.sock')).toBe(true);
    expect(() => allocateUnagentSocketPath([tooLong], 'rt-1', 'linux')).toThrow(
      /too long/i,
    );
  });

  it('validates unAgent versions and diagnostic checks', async () => {
    expect(parseUnagentVersion('0.1.5')).toEqual({
      major: 0,
      minor: 1,
      patch: 5,
    });
    expect(isValidUnagentVersion('0.1.6')).toBe(true);
    expect(isValidUnagentVersion('dev')).toBe(true);
    expect(isValidUnagentVersion('not-a-version')).toBe(false);

    const ok = await unagentAgentRuntimeDiagnostic.runDiagnostic(
      {
        config: defaultUnagentConfig(),
        env: {},
        scope: 'runtime',
      } as never,
      {
        capture: async () => '0.1.6\n',
      } as never,
    );
    expect(ok.ok).toBe(true);
    expect(ok.detail).toContain('session.options');

    const bad = await unagentAgentRuntimeDiagnostic.runDiagnostic(
      {
        config: defaultUnagentConfig(),
        env: {},
        scope: 'runtime',
      } as never,
      {
        capture: async () => 'unknown\n',
      } as never,
    );
    expect(bad.ok).toBe(false);
    expect(bad.errors[0]).toContain('session.options');
  });

  it('namespaces Core MCP servers, forwards skillSources, prefers systemPrompt.append, and normalizes daemon paths identically to reads', () => {
    const servers = buildUnagentMcpServers([
      {
        name: 'team',
        command: '/usr/bin/dreamux',
        args: ['mcp', '--admin-socket', '/tmp/admin.sock'],
        env: { DREAMUX_MCP_LEASE: 'tok-1' },
      },
      {
        name: 'channel.feishu',
        command: '/usr/bin/dreamux',
        args: ['mcp'],
      },
    ]);
    expect(servers.map((s) => s.name)).toEqual([
      'dreamux-team',
      'dreamux-channel_feishu',
    ]);
    expect(servers[0]?.config.env).toEqual({ DREAMUX_MCP_LEASE: 'tok-1' });

    const skillRoot = resolve('/opt/dreamux/skills');
    const { hostOptions, injectedMcpPrefixes } = buildUnagentHostOptions({
      systemPrompt: { replace: 'IGNORED_WHEN_APPEND', append: ['SEC_1'] },
      mcpServers: [{ name: 'team', command: 'node', args: [] }],
      skillSources: [
        { name: 'core', path: skillRoot, source: 'dreamux-core' },
        { name: 'dup', path: skillRoot, source: 'dreamux-core' },
      ],
    });
    expect(hostOptions?.systemPrompt).toEqual({ append: ['SEC_1'] });
    expect(hostOptions?.skillDirs).toEqual([skillRoot]);
    expect(injectedMcpPrefixes).toEqual(['dreamux-team.']);

    const exampleHome = resolve('/home/example');
    const spawnEnv = normalizedUnagentSpawnEnv(
      { UNAGENT_HOME: '~/ua-home' },
      resolve('/work'),
      { HOME: exampleHome },
    );
    expect(spawnEnv['UNAGENT_HOME']).toBe(join(exampleHome, 'ua-home'));

    const cfgWithTilde = {
      ...defaultUnagentConfig(),
      data_dir: '~/ua-data',
      settings: '~/ua-settings.toml',
      profile: './profile.json',
      extra_args: ['--flag'],
    };
    const workDir = resolve('/work');
    const args = buildUnagentDaemonArgs(
      cfgWithTilde,
      '/tmp/ua.sock',
      workDir,
      spawnEnv,
    );
    expect(args).toEqual([
      '--socket',
      '/tmp/ua.sock',
      '--data-dir',
      resolveUnagentDataDir(cfgWithTilde, spawnEnv, workDir),
      '--settings',
      join(exampleHome, 'ua-settings.toml'),
      '--profile',
      resolve(workDir, './profile.json'),
      '--flag',
    ]);
  });

  it('does not reject outputSchema at creation; capability gating happens at start', async () => {
    const provider = createUnagentAgentRuntimeProvider();
    const ctx = {
      identity: { runtimeId: 'r1', sessionId: null },
      config: defaultUnagentConfig(),
      cwd: '/tmp',
      mcpServers: [],
      skillSources: [],
      disabledFeatures: [],
      outputSchema: { type: 'object', properties: {} },
      paths: {
        cacheDir: () => '/tmp',
        logsDir: () => '/tmp',
        runtimeSocketDirs: () => ['/tmp'],
      },
      state: { publish: async () => undefined },
      events: () => undefined,
      logger: silentLogger,
    } as AgentRuntimeCreateContext<ReturnType<typeof defaultUnagentConfig>>;

    const runtime = await provider.createRuntime(ctx);
    expect(runtime).toBeTruthy();
    expect(typeof runtime.start).toBe('function');
  });
});

describe('approval_mode', () => {
  it('defaults to allow-all to match Claude/Codex unattended yolo posture', () => {
    expect(defaultUnagentConfig().approval_mode).toBe('allow-all');
  });

  it('accepts ask, read-only, and allow-all', () => {
    for (const mode of ['ask', 'read-only', 'allow-all'] as const) {
      expect(
        readUnagentConfig({ approval_mode: mode }, 't.toml', '').approval_mode,
      ).toBe(mode);
    }
  });

  it('rejects unknown modes', () => {
    expect(() =>
      readUnagentConfig({ approval_mode: 'yolo' }, 't.toml', ''),
    ).toThrow(RuleViolation);
  });
});

describe('provider, model, and effort config', () => {
  it('defaults provider, model, and effort to null', () => {
    const cfg = defaultUnagentConfig();
    expect(cfg.provider).toBeNull();
    expect(cfg.model).toBeNull();
    expect(cfg.effort).toBeNull();
  });

  it('accepts model alone, provider + model, and effort alone', () => {
    const modelOnly = readUnagentConfig(
      { model: 'my-model' },
      'config.json',
      'a.',
    );
    expect(modelOnly.provider).toBeNull();
    expect(modelOnly.model).toBe('my-model');
    expect(modelOnly.effort).toBeNull();
    expect(buildUnagentHostModel(modelOnly)).toBe('my-model');

    const crossProvider = readUnagentConfig(
      { provider: 'openai', model: 'gpt-5.4', effort: 'high' },
      'config.json',
      'a.',
    );
    expect(crossProvider.provider).toBe('openai');
    expect(crossProvider.model).toBe('gpt-5.4');
    expect(crossProvider.effort).toBe('high');
    expect(buildUnagentHostModel(crossProvider)).toEqual({
      provider: 'openai',
      model: 'gpt-5.4',
    });

    const effortOnly = readUnagentConfig(
      { effort: 'medium' },
      'config.json',
      'a.',
    );
    expect(effortOnly.provider).toBeNull();
    expect(effortOnly.model).toBeNull();
    expect(effortOnly.effort).toBe('medium');
    expect(buildUnagentHostModel(effortOnly)).toBeUndefined();
  });

  it('rejects provider without model, empty strings, and over-length values', () => {
    expect(() =>
      readUnagentConfig({ provider: 'openai' }, 'config.json', 'a.'),
    ).toThrow(RuleViolation);
    expect(() =>
      readUnagentConfig({ provider: '  ', model: 'm' }, 'config.json', 'a.'),
    ).toThrow(RuleViolation);
    expect(() =>
      readUnagentConfig({ model: '   ' }, 'config.json', 'a.'),
    ).toThrow(RuleViolation);
    expect(() =>
      readUnagentConfig({ effort: '' }, 'config.json', 'a.'),
    ).toThrow(RuleViolation);
    expect(() =>
      readUnagentConfig({ model: 'x'.repeat(129) }, 'config.json', 'a.'),
    ).toThrow(RuleViolation);
    expect(() =>
      readUnagentConfig({ effort: 'x'.repeat(65) }, 'config.json', 'a.'),
    ).toThrow(RuleViolation);
  });
});
