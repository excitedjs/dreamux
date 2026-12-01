import { afterEach, describe, expect, it } from 'vitest';

import dreamuxPiMcpExtension, {
  DREAMUX_PI_MCP_SERVERS_ENV,
  piMcpServerName,
  type PiMcpServerRegistration,
} from '../src/mcp-extension.js';

const originalValue = process.env[DREAMUX_PI_MCP_SERVERS_ENV];

afterEach(() => {
  if (originalValue === undefined) {
    delete process.env[DREAMUX_PI_MCP_SERVERS_ENV];
  } else {
    process.env[DREAMUX_PI_MCP_SERVERS_ENV] = originalValue;
  }
});

describe('dreamuxPiMcpExtension', () => {
  it('is a no-op when DREAMUX_PI_MCP_SERVERS is unset', () => {
    delete process.env[DREAMUX_PI_MCP_SERVERS_ENV];
    const registered: Array<{ name: string; config: PiMcpServerRegistration }> =
      [];
    dreamuxPiMcpExtension({
      registerMcpServer(name, config) {
        registered.push({ name, config });
      },
    });
    expect(registered).toEqual([]);
  });

  it('registers every Core MCP server under the dreamux- namespace with exposure direct', () => {
    expect(piMcpServerName('cron')).toBe('dreamux-cron');
    expect(piMcpServerName('dreamux-already')).toBe('dreamux-already');

    process.env[DREAMUX_PI_MCP_SERVERS_ENV] = JSON.stringify([
      {
        name: 'teammate',
        command: 'node',
        args: ['/shim.js'],
        env: { DREAMUX_MCP_TOKEN: 'lease-1' },
      },
      {
        name: 'cron',
        command: 'node',
        args: ['/cron-shim.js'],
      },
      {
        name: 'dreamux-channel-feishu',
        command: 'node',
        args: ['/feishu-shim.js'],
      },
    ]);
    const registered: Array<{ name: string; config: PiMcpServerRegistration }> =
      [];
    dreamuxPiMcpExtension({
      registerMcpServer(name, config) {
        registered.push({ name, config });
      },
    });
    expect(registered).toEqual([
      {
        name: 'dreamux-teammate',
        config: {
          command: 'node',
          args: ['/shim.js'],
          env: { DREAMUX_MCP_TOKEN: 'lease-1' },
          exposure: 'direct',
        },
      },
      {
        name: 'dreamux-cron',
        config: {
          command: 'node',
          args: ['/cron-shim.js'],
          exposure: 'direct',
        },
      },
      {
        name: 'dreamux-channel-feishu',
        config: {
          command: 'node',
          args: ['/feishu-shim.js'],
          exposure: 'direct',
        },
      },
    ]);
  });
});
