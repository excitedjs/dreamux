import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  AgentRuntimeMcpServer,
  AgentRuntimeSkillSource,
} from '@excitedjs/dreamux-types';

import type { PiConfig } from './config.js';

export interface PiRpcArgsInput {
  readonly config: PiConfig;
  readonly resumeSessionPath?: string | undefined;
  readonly mcpServers: readonly AgentRuntimeMcpServer[];
  readonly outputSchemaEnabled?: boolean | undefined;
  readonly skillSources: readonly AgentRuntimeSkillSource[];
  readonly systemPromptAppend?: readonly string[] | undefined;
  readonly mcpExtensionPath?: string | undefined;
}

function escapeXmlText(text: string): string {
  return text.replace(/[&<>]/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      default:
        return char;
    }
  });
}

export function piSystemPromptAppendContent(
  fragments: readonly string[] | undefined,
): string | undefined {
  const nonEmpty = (fragments ?? []).filter((fragment) => fragment !== '');
  if (nonEmpty.length === 0) return undefined;
  return nonEmpty
    .map(
      (fragment) =>
        `<system-reminder>\n${escapeXmlText(fragment)}\n</system-reminder>`,
    )
    .join('\n\n');
}

export function defaultPiMcpExtensionPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, 'mcp-extension.js');
}

export function serializePiMcpServers(
  mcpServers: readonly AgentRuntimeMcpServer[],
): string | undefined {
  if (mcpServers.length === 0) return undefined;
  return JSON.stringify(
    mcpServers.map((server) => ({
      name: server.name,
      command: server.command,
      args: [...server.args],
      ...(server.env !== undefined ? { env: { ...server.env } } : {}),
    })),
  );
}

/**
 * Build CLI arguments for one resident `pi --mode rpc` subprocess.
 *
 * Dreamux-owned flags precede `config.extra_args` so operator escape-hatch
 * flags retain trailing precedence.
 */
export function buildPiRpcArgs(input: PiRpcArgsInput): string[] {
  const args: string[] = ['--mode', 'rpc'];
  if (input.resumeSessionPath !== undefined && input.resumeSessionPath !== '') {
    args.push('--session', input.resumeSessionPath);
  }
  if (input.mcpServers.length > 0 || input.outputSchemaEnabled === true) {
    args.push('-e', input.mcpExtensionPath ?? defaultPiMcpExtensionPath());
  }
  const seenSkillPaths = new Set<string>();
  for (const source of input.skillSources) {
    if (source.path === '' || seenSkillPaths.has(source.path)) continue;
    seenSkillPaths.add(source.path);
    args.push('--skill', source.path);
  }
  const appendContent = piSystemPromptAppendContent(input.systemPromptAppend);
  if (appendContent !== undefined) {
    args.push('--append-system-prompt', appendContent);
  }
  if (input.config.model !== null) {
    args.push('--model', input.config.model);
  }
  if (input.config.effort !== null) {
    args.push('--thinking', input.config.effort);
  }
  args.push(...input.config.extra_args);
  return args;
}
