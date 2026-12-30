import { afterEach, describe, expect, it } from 'vitest';

import dreamuxPiMcpExtension, {
  compilePiStructuredOutputSchema,
  DREAMUX_PI_MCP_SERVERS_ENV,
  DREAMUX_PI_OUTPUT_SCHEMA_ENV,
  PI_STRUCTURED_OUTPUT_TOOL_NAME,
  piMcpServerName,
  type PiMcpServerRegistration,
  type PiToolRegistration,
} from '../src/mcp-extension.js';

const originalMcpValue = process.env[DREAMUX_PI_MCP_SERVERS_ENV];
const originalSchemaValue = process.env[DREAMUX_PI_OUTPUT_SCHEMA_ENV];

afterEach(() => {
  if (originalMcpValue === undefined) {
    delete process.env[DREAMUX_PI_MCP_SERVERS_ENV];
  } else {
    process.env[DREAMUX_PI_MCP_SERVERS_ENV] = originalMcpValue;
  }
  if (originalSchemaValue === undefined) {
    delete process.env[DREAMUX_PI_OUTPUT_SCHEMA_ENV];
  } else {
    process.env[DREAMUX_PI_OUTPUT_SCHEMA_ENV] = originalSchemaValue;
  }
});

describe('dreamuxPiMcpExtension', () => {
  it('is a no-op when both env vars are unset', () => {
    delete process.env[DREAMUX_PI_MCP_SERVERS_ENV];
    delete process.env[DREAMUX_PI_OUTPUT_SCHEMA_ENV];
    const registered: Array<{ name: string; config: PiMcpServerRegistration }> =
      [];
    const tools: PiToolRegistration[] = [];
    dreamuxPiMcpExtension({
      registerMcpServer(name, config) {
        registered.push({ name, config });
      },
      registerTool(tool) {
        tools.push(tool);
      },
    });
    expect(registered).toEqual([]);
    expect(tools).toEqual([]);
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

  it('disambiguates colliding MCP server names after dreamux- prefixing while keeping unambiguous names clean', () => {
    process.env[DREAMUX_PI_MCP_SERVERS_ENV] = JSON.stringify([
      { name: 'cron', command: 'node', args: ['/cron-1.js'] },
      { name: 'dreamux-cron', command: 'node', args: ['/cron-2.js'] },
      { name: 'swarm', command: 'node', args: ['/swarm-1.js'] },
      { name: 'dreamux-swarm_2', command: 'node', args: ['/swarm-pre.js'] },
      { name: 'dreamux-swarm', command: 'node', args: ['/swarm-2.js'] },
      { name: 'team', command: 'node', args: ['/team.js'] },
    ]);
    const registered: Array<{ name: string; args: string[] }> = [];
    dreamuxPiMcpExtension({
      registerMcpServer(name, config) {
        registered.push({ name, args: config.args });
      },
    });
    expect(registered).toEqual([
      { name: 'dreamux-cron', args: ['/cron-1.js'] },
      { name: 'dreamux-cron_2', args: ['/cron-2.js'] },
      { name: 'dreamux-swarm', args: ['/swarm-1.js'] },
      { name: 'dreamux-swarm_2', args: ['/swarm-pre.js'] },
      { name: 'dreamux-swarm_3', args: ['/swarm-2.js'] },
      { name: 'dreamux-team', args: ['/team.js'] },
    ]);
  });

  it('registers dreamux_structured_output directly for object schemas with terminate:true and constrainedSampling', async () => {
    delete process.env[DREAMUX_PI_MCP_SERVERS_ENV];
    const schema = {
      type: 'object',
      properties: { ok: { type: 'boolean' }, count: { type: 'integer' } },
      required: ['ok', 'count'],
      additionalProperties: false,
    };
    process.env[DREAMUX_PI_OUTPUT_SCHEMA_ENV] = JSON.stringify(schema);
    const tools: PiToolRegistration[] = [];
    dreamuxPiMcpExtension({
      registerMcpServer() {
        throw new Error('should not register MCP servers');
      },
      registerTool(tool) {
        tools.push(tool);
      },
    });
    expect(tools).toHaveLength(1);
    const tool = tools[0]!;
    expect(tool.name).toBe(PI_STRUCTURED_OUTPUT_TOOL_NAME);
    expect(tool.parameters).toEqual(schema);
    expect(tool.constrainedSampling).toEqual({
      type: 'json_schema',
      strict: 'prefer',
    });

    const result = await tool.execute('tc-1', { ok: true, count: 3 });
    expect(result).toEqual({
      content: [{ type: 'text', text: '{"ok":true,"count":3}' }],
      details: {
        dreamuxStructuredOutput: true,
        json: '{"ok":true,"count":3}',
      },
      terminate: true,
    });
  });

  it('wraps non-object root schemas while hoisting $defs/$schema and unwraps params.value in execute', async () => {
    const arraySchema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'array',
      items: { $ref: '#/$defs/Item' },
      $defs: { Item: { type: 'string' } },
    };
    const compiled = compilePiStructuredOutputSchema(arraySchema);
    expect(compiled.wrapped).toBe(true);
    expect(compiled.parameters).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        value: {
          type: 'array',
          items: { $ref: '#/$defs/Item' },
        },
      },
      required: ['value'],
      additionalProperties: false,
      $defs: { Item: { type: 'string' } },
    });

    delete process.env[DREAMUX_PI_MCP_SERVERS_ENV];
    process.env[DREAMUX_PI_OUTPUT_SCHEMA_ENV] = JSON.stringify(arraySchema);
    const tools: PiToolRegistration[] = [];
    dreamuxPiMcpExtension({
      registerMcpServer() {},
      registerTool(tool) {
        tools.push(tool);
      },
    });
    const result = await tools[0]!.execute('tc-2', { value: ['a', 'b'] });
    expect(result).toEqual({
      content: [{ type: 'text', text: '["a","b"]' }],
      details: {
        dreamuxStructuredOutput: true,
        json: '["a","b"]',
      },
      terminate: true,
    });
  });
});
