import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import type {
  AgentRuntimeCreateContext,
  AgentRuntimeLogger,
} from '@excitedjs/dreamux-types';
import {
  ActivityError,
  isUnsupportedFeatureError,
  RuleViolation,
} from '@excitedjs/dreamux-utils';

import {
  DEFAULT_UNAGENT_BIN,
  defaultUnagentConfig,
  readUnagentConfig,
} from '../src/config.js';
import { unagentAgentRuntimeDiagnostic } from '../src/diagnostic.js';
import {
  allocateUnagentSocketPath,
  resolveUnagentDataDir,
  resolveUnagentHome,
  resolveUnagentSessionFile,
} from '../src/paths.js';
import { createUnagentAgentRuntimeProvider } from '../src/provider.js';
import {
  buildUnagentDaemonArgs,
  buildUnagentHostOptions,
  buildUnagentMcpServers,
} from '../src/runtime.js';
import {
  MIN_UNAGENT_VERSION,
  parseUnagentVersion,
  unagentVersionSatisfies,
} from '../src/version.js';

const silentLogger: AgentRuntimeLogger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

describe('config, paths, version, and provider contracts', () => {
  it('parses defaults with least-privilege auto_approve_injected_mcp=false', () => {
    const cfg = readUnagentConfig({}, 'config.json', 'agent.config.');
    expect(cfg).toEqual({
      bin: DEFAULT_UNAGENT_BIN,
      data_dir: null,
      settings: null,
      profile: null,
      auto_approve_injected_mcp: false,
      extra_args: [],
      extra_env: {},
    });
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
    expect(unagentVersionSatisfies(MIN_UNAGENT_VERSION)).toBe(true);
    expect(unagentVersionSatisfies('0.2.0')).toBe(true);
    expect(unagentVersionSatisfies('dev')).toBe(true);
    expect(unagentVersionSatisfies('0.1.4')).toBe(false);

    const ok = await unagentAgentRuntimeDiagnostic.runDiagnostic(
      {
        config: defaultUnagentConfig(),
        env: {},
        scope: 'runtime',
      } as never,
      {
        capture: async () => '0.1.5\n',
      } as never,
    );
    expect(ok.ok).toBe(true);

    const bad = await unagentAgentRuntimeDiagnostic.runDiagnostic(
      {
        config: defaultUnagentConfig(),
        env: {},
        scope: 'runtime',
      } as never,
      {
        capture: async () => '0.1.0\n',
      } as never,
    );
    expect(bad.ok).toBe(false);
    expect(bad.errors[0]).toContain(MIN_UNAGENT_VERSION);
  });

  it('namespaces Core MCP servers, prefers systemPrompt.append over replace, and builds daemon args', () => {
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

    const { hostOptions, injectedMcpPrefixes } = buildUnagentHostOptions({
      systemPrompt: { replace: 'IGNORED_WHEN_APPEND', append: ['SEC_1'] },
      mcpServers: [{ name: 'team', command: 'node', args: [] }],
    });
    expect(hostOptions?.systemPrompt).toEqual({ append: ['SEC_1'] });
    expect(injectedMcpPrefixes).toEqual(['dreamux-team.']);

    const args = buildUnagentDaemonArgs(
      {
        ...defaultUnagentConfig(),
        data_dir: '/tmp/d',
        settings: '/tmp/s.toml',
        profile: '/tmp/p.json',
        extra_args: ['--flag'],
      },
      '/tmp/ua.sock',
    );
    expect(args).toEqual([
      '--socket',
      '/tmp/ua.sock',
      '--data-dir',
      '/tmp/d',
      '--settings',
      '/tmp/s.toml',
      '--profile',
      '/tmp/p.json',
      '--flag',
    ]);
  });

  it('fails loudly when outputSchema is requested', async () => {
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

    const err = await provider
      .createRuntime(ctx)
      .catch((cause: unknown) => cause);
    expect(isUnsupportedFeatureError(err, 'outputSchema')).toBe(true);
  });
});
