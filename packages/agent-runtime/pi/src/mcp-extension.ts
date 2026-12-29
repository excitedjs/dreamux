/**
 * Static Pi extension loaded via `-e` to register Dreamux Core's session
 * customizations without writing lease tokens or temp files to disk:
 *
 * 1. Core MCP servers (`DREAMUX_PI_MCP_SERVERS`), prefixed with `dreamux-` to
 *    avoid colliding with the operator's ambient `mcp.json` (which takes
 *    precedence on identical names) and registered with `exposure: 'direct'`.
 * 2. Optional structured-output terminating tool (`DREAMUX_PI_OUTPUT_SCHEMA`),
 *    following Pi's official `examples/extensions/structured-output.ts` pattern
 *    (`constrainedSampling: { type: 'json_schema', strict: 'prefer' }` plus
 *    `terminate: true` so validated output ends the turn without an extra LLM
 *    round-trip).
 */

export const DREAMUX_PI_MCP_SERVERS_ENV = 'DREAMUX_PI_MCP_SERVERS';
export const DREAMUX_PI_OUTPUT_SCHEMA_ENV = 'DREAMUX_PI_OUTPUT_SCHEMA';
export const PI_MCP_SERVER_PREFIX = 'dreamux-';
export const PI_STRUCTURED_OUTPUT_TOOL_NAME = 'dreamux_structured_output';

export interface PiMcpServerRegistration {
  readonly command: string;
  readonly args: string[];
  readonly env?: Record<string, string>;
  readonly exposure: 'direct';
}

export interface PiToolRegistrationResult {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly details: Readonly<Record<string, unknown>>;
  readonly terminate?: boolean;
}

export interface PiToolRegistration {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly promptSnippet: string;
  readonly promptGuidelines: readonly string[];
  readonly parameters: Record<string, unknown>;
  readonly constrainedSampling?: {
    readonly type: 'json_schema';
    readonly strict: 'prefer' | 'require';
  };
  execute(
    toolCallId: string,
    params: unknown,
  ): Promise<PiToolRegistrationResult>;
}

export interface PiExtensionApiLike {
  registerMcpServer(name: string, config: PiMcpServerRegistration): void;
  registerTool?(tool: PiToolRegistration): void;
}

export interface SerializedMcpServerDescriptor {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface CompiledPiStructuredOutputSchema {
  readonly parameters: Record<string, unknown>;
  readonly wrapped: boolean;
}

export function piMcpServerName(name: string): string {
  return name.startsWith(PI_MCP_SERVER_PREFIX)
    ? name
    : `${PI_MCP_SERVER_PREFIX}${name}`;
}

/**
 * Adapt an arbitrary JSON Schema for LLM tool parameters (which require a root
 * object schema across providers). Plain root object schemas pass through
 * unchanged; non-object or combinator root schemas wrap into `{ value: ... }`
 * while hoisting `$defs`, `definitions`, and `$schema` to the wrapper root so
 * internal JSON Pointer references remain valid.
 */
export function compilePiStructuredOutputSchema(
  schema: Readonly<Record<string, unknown>>,
): CompiledPiStructuredOutputSchema {
  const isDirectObject =
    schema['type'] === 'object' &&
    !('oneOf' in schema) &&
    !('anyOf' in schema) &&
    !('allOf' in schema) &&
    !('not' in schema) &&
    !('$ref' in schema);
  if (isDirectObject) {
    return { parameters: { ...schema }, wrapped: false };
  }
  const inner: Record<string, unknown> = { ...schema };
  const dollarSchema = inner['$schema'];
  const defs = inner['$defs'];
  const definitions = inner['definitions'];
  delete inner['$schema'];
  delete inner['$defs'];
  delete inner['definitions'];
  const parameters: Record<string, unknown> = {
    ...(dollarSchema !== undefined ? { $schema: dollarSchema } : {}),
    type: 'object',
    properties: { value: inner },
    required: ['value'],
    additionalProperties: false,
    ...(defs !== undefined ? { $defs: defs } : {}),
    ...(definitions !== undefined ? { definitions } : {}),
  };
  return { parameters, wrapped: true };
}

export default function dreamuxPiMcpExtension(pi: PiExtensionApiLike): void {
  const rawMcp = globalThis.process.env[DREAMUX_PI_MCP_SERVERS_ENV];
  if (rawMcp !== undefined && rawMcp.trim() !== '') {
    const servers = JSON.parse(rawMcp) as SerializedMcpServerDescriptor[];
    const usedNames = new Set<string>();
    for (const server of servers) {
      const base = piMcpServerName(server.name);
      let registeredName = base;
      let suffix = 2;
      while (usedNames.has(registeredName)) {
        registeredName = `${base}_${suffix}`;
        suffix += 1;
      }
      usedNames.add(registeredName);
      pi.registerMcpServer(registeredName, {
        command: server.command,
        args: [...server.args],
        ...(server.env !== undefined ? { env: { ...server.env } } : {}),
        exposure: 'direct',
      });
    }
  }

  const rawSchema = globalThis.process.env[DREAMUX_PI_OUTPUT_SCHEMA_ENV];
  if (
    rawSchema !== undefined &&
    rawSchema.trim() !== '' &&
    typeof pi.registerTool === 'function'
  ) {
    const schema = JSON.parse(rawSchema) as Record<string, unknown>;
    const compiled = compilePiStructuredOutputSchema(schema);
    pi.registerTool({
      name: PI_STRUCTURED_OUTPUT_TOOL_NAME,
      label: 'Structured Output',
      description:
        'Submit the final JSON response matching the required output schema and end the turn.',
      promptSnippet:
        'Submit the final structured JSON answer as a terminating tool result',
      promptGuidelines: [
        `Finish every turn by calling ${PI_STRUCTURED_OUTPUT_TOOL_NAME} with valid arguments matching its JSON schema.`,
        `Do not emit your final answer as plain assistant text; call ${PI_STRUCTURED_OUTPUT_TOOL_NAME} as your sole final action.`,
      ],
      parameters: compiled.parameters,
      constrainedSampling: { type: 'json_schema', strict: 'prefer' },
      async execute(_toolCallId: string, params: unknown) {
        const output = compiled.wrapped
          ? (params as Record<string, unknown>)['value']
          : params;
        const json = JSON.stringify(output);
        if (json === undefined) {
          throw new Error('Structured output value is not JSON-serializable');
        }
        return {
          content: [{ type: 'text', text: json }],
          details: { dreamuxStructuredOutput: true, json },
          terminate: true,
        };
      },
    });
  }
}
