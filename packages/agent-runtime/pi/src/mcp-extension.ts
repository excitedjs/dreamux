/**
 * Static Pi extension loaded via `-e` to register Dreamux Core's MCP servers
 * for the live session without writing lease tokens or temp files to disk.
 *
 * Pi's built-in MCP extension connects registered servers alongside the
 * operator's ambient `mcp.json`, where `mcp.json` entries take precedence on
 * identical server names. Prefixing Core servers with `dreamux-` isolates them
 * from user-configured names such as `cron` or `team` while preserving ambient
 * MCP servers. Servers use `exposure: 'direct'` so Dreamux role tools are
 * immediately callable by the model.
 */

export const DREAMUX_PI_MCP_SERVERS_ENV = 'DREAMUX_PI_MCP_SERVERS';
export const PI_MCP_SERVER_PREFIX = 'dreamux-';

export interface PiMcpServerRegistration {
  readonly command: string;
  readonly args: string[];
  readonly env?: Record<string, string>;
  readonly exposure: 'direct';
}

export interface PiExtensionApiLike {
  registerMcpServer(name: string, config: PiMcpServerRegistration): void;
}

export interface SerializedMcpServerDescriptor {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export function piMcpServerName(name: string): string {
  return name.startsWith(PI_MCP_SERVER_PREFIX)
    ? name
    : `${PI_MCP_SERVER_PREFIX}${name}`;
}

export default function dreamuxPiMcpExtension(pi: PiExtensionApiLike): void {
  const raw = globalThis.process.env[DREAMUX_PI_MCP_SERVERS_ENV];
  if (raw === undefined || raw.trim() === '') return;
  const servers = JSON.parse(raw) as SerializedMcpServerDescriptor[];
  for (const server of servers) {
    pi.registerMcpServer(piMcpServerName(server.name), {
      command: server.command,
      args: [...server.args],
      ...(server.env !== undefined ? { env: { ...server.env } } : {}),
      exposure: 'direct',
    });
  }
}
