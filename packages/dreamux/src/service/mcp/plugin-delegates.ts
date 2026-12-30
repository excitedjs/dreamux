/**
 * Adapts validated {@link PluginMcpServer} declarations contributed through
 * launch hooks into Core {@link McpServerDelegate} instances.
 *
 * Each tool call enters the caller's admission guard (Dispatcher fence or Team
 * leader-tool admission) before invoking the plugin handler. Result-envelope
 * validation (`assertDelegateResult`) runs at the `mcp.toolcall` Command
 * boundary (`service/mcp/commands.ts`), and unhandled throws propagate to
 * {@link McpLeaseRegistry.invoke}, which logs them and renders the standard
 * public failure text.
 */
import type { JsonValue, PluginMcpServer } from '@excitedjs/dreamux-types';

import type { McpDelegateResult, McpServerDelegate } from './types.js';

export type PluginMcpGuard = <T>(operation: () => Promise<T>) => Promise<T>;

export function pluginMcpDelegates(
  servers: readonly PluginMcpServer[],
  guard: PluginMcpGuard,
): McpServerDelegate[] {
  return servers.map((server) => toPluginMcpDelegate(server, guard));
}

function toPluginMcpDelegate(
  server: PluginMcpServer,
  guard: PluginMcpGuard,
): McpServerDelegate {
  const descriptors = server.tools.map((tool) => tool.descriptor);
  const byName = new Map(
    server.tools.map((tool) => [tool.descriptor.name, tool]),
  );
  return {
    name: server.name,
    describe: () => ({ tools: descriptors }),
    call: async (call) =>
      guard(async (): Promise<McpDelegateResult> => {
        const tool = byName.get(call.name)!;
        const outcome: unknown = await tool.execute(
          call.arguments as Readonly<Record<string, JsonValue>>,
        );
        if (
          outcome === null ||
          typeof outcome !== 'object' ||
          Array.isArray(outcome) ||
          typeof (outcome as { ok?: unknown }).ok !== 'boolean'
        ) {
          throw new Error(
            `plugin MCP tool '${call.name}' returned a malformed result envelope`,
          );
        }
        const typed = outcome as
          | {
              ok: true;
              value: Readonly<Record<string, JsonValue>>;
              text?: string;
            }
          | { ok: false; message: string };
        return typed.ok
          ? {
              ok: true,
              structured: typed.value,
              ...(typed.text !== undefined ? { text: typed.text } : {}),
            }
          : { ok: false, message: typed.message };
      }),
  };
}
