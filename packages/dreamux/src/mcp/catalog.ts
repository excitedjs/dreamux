/**
 * Fail-loud validation of one MCP tool catalog.
 *
 * Every Agent-facing catalog crosses a process boundary as plain JSON: a
 * delegate in the server describes its tools, a plugin launch hook validates
 * contributed MCP servers per tap before accepting them, and the stdio shim
 * defensively re-validates wire bytes before handing them to the MCP SDK.
 *
 * Keeping this pure validator beside `mcp/server.ts` at the foundation tier
 * lets `plugin/hooks.ts`, `service/mcp/leases.ts`, and `mcp/shim.ts` all share
 * one authoritative rule set without crossing layer boundaries.
 *
 * JSON-representability itself is each caller's own precondition, not this
 * module's: callers hand in values already proved by `canonicalJsonValue` or
 * `JSON.parse`. This module proves what neither caller already did — that the
 * descriptor list is non-empty with unique names and only the keys MCP defines,
 * and that each schema compiles through the same SDK adapter registration uses.
 */
import { validateMcpJsonSchema, type McpToolMetadata } from './server.js';

/**
 * A tool descriptor after validation. `inputSchema`/`outputSchema` stay opaque
 * JSON Schema objects — proven well-formed, never interpreted.
 */
export interface ValidatedMcpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: McpToolMetadata['annotations'];
  icons?: McpToolMetadata['icons'];
}

const ALLOWED_TOOL_KEYS = new Set([
  'name',
  'title',
  'description',
  'inputSchema',
  'outputSchema',
  'annotations',
  'icons',
]);

const ALLOWED_ANNOTATION_KEYS = new Set([
  'title',
  'readOnlyHint',
  'destructiveHint',
  'idempotentHint',
  'openWorldHint',
]);

const ALLOWED_ICON_KEYS = new Set(['src', 'mimeType', 'sizes', 'theme']);

/**
 * Validate one catalog, or throw. `label` names the catalog in every message so
 * an operator reading a failed launch or shim start knows which server produced it.
 *
 * An empty catalog is a failure, not an empty server: a delegate with nothing
 * to advertise is dropped before it is ever minted a token, so an empty list
 * reaching this point means something after that decision lost its tools.
 */
export function validateMcpToolCatalog(
  tools: readonly unknown[],
  label: string,
): ValidatedMcpTool[] {
  if (!Array.isArray(tools)) {
    throw new Error(`${label} must be an array`);
  }
  if (tools.length === 0) {
    throw new Error(`${label} must not be empty`);
  }
  const seen = new Set<string>();
  return tools.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(
        `${label} descriptor at index ${index} must be an object`,
      );
    }
    const obj = entry as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (!ALLOWED_TOOL_KEYS.has(key)) {
        throw new Error(
          `${label} descriptor at index ${index} has unknown property '${key}'`,
        );
      }
    }
    const name = obj['name'];
    if (typeof name !== 'string' || name.trim() === '') {
      throw new Error(
        `${label} descriptor at index ${index} must have a non-empty name`,
      );
    }
    if (seen.has(name)) {
      throw new Error(`${label} descriptor name '${name}' is duplicated`);
    }
    seen.add(name);
    const inputSchema = requireSchemaObject(
      obj['inputSchema'],
      `${name}.inputSchema`,
      true,
    );
    const outputSchema =
      obj['outputSchema'] === undefined
        ? undefined
        : requireSchemaObject(obj['outputSchema'], `${name}.outputSchema`);
    const annotations = validateAnnotations(obj['annotations'], name);
    const icons = validateIcons(obj['icons'], name);
    const description = obj['description'];
    const title = obj['title'];
    if (title !== undefined && (typeof title !== 'string' || title === '')) {
      throw new Error(`${name}.title must be a non-empty string when present`);
    }
    if (description !== undefined && typeof description !== 'string') {
      throw new Error(`${name}.description must be a string when present`);
    }
    return {
      name,
      title: title ?? name,
      description: description ?? name,
      inputSchema,
      ...(outputSchema !== undefined ? { outputSchema } : {}),
      ...(annotations !== undefined ? { annotations } : {}),
      ...(icons !== undefined ? { icons } : {}),
    };
  });
}

const TOP_LEVEL_INPUT_SCHEMA_COMBINATORS = ['anyOf', 'oneOf', 'allOf'] as const;

function requireSchemaObject(
  value: unknown,
  label: string,
  forbidTopLevelCombinators = false,
): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON Schema object`);
  }
  const schema = value as Record<string, unknown>;
  if (forbidTopLevelCombinators) {
    for (const combinator of TOP_LEVEL_INPUT_SCHEMA_COMBINATORS) {
      if (combinator in schema) {
        throw new Error(
          `${label} must not have a top-level '${combinator}' (Anthropic-compatible clients reject such tools)`,
        );
      }
    }
  }
  validateMcpJsonSchema(schema, label);
  return schema;
}

function validateAnnotations(
  value: unknown,
  name: string,
): McpToolMetadata['annotations'] {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${name}.annotations must be an object`);
  }
  const annotations = value as Record<string, unknown>;
  for (const [key, annotation] of Object.entries(annotations)) {
    if (!ALLOWED_ANNOTATION_KEYS.has(key)) {
      throw new Error(`${name}.annotations has unknown property '${key}'`);
    }
    if (key === 'title') {
      if (typeof annotation !== 'string' || annotation === '') {
        throw new Error(`${name}.annotations.title must be a non-empty string`);
      }
    } else if (typeof annotation !== 'boolean') {
      throw new Error(`${name}.annotations.${key} must be a boolean`);
    }
  }
  return annotations as McpToolMetadata['annotations'];
}

function validateIcons(value: unknown, name: string): McpToolMetadata['icons'] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`${name}.icons must be an array`);
  }
  return value.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${name}.icons[${index}] must be an object`);
    }
    const icon = entry as Record<string, unknown>;
    for (const key of Object.keys(icon)) {
      if (!ALLOWED_ICON_KEYS.has(key)) {
        throw new Error(
          `${name}.icons[${index}] has unknown property '${key}'`,
        );
      }
    }
    if (typeof icon['src'] !== 'string' || icon['src'] === '') {
      throw new Error(`${name}.icons[${index}].src must be a non-empty string`);
    }
    if (
      icon['mimeType'] !== undefined &&
      (typeof icon['mimeType'] !== 'string' || icon['mimeType'] === '')
    ) {
      throw new Error(
        `${name}.icons[${index}].mimeType must be a non-empty string`,
      );
    }
    if (
      icon['sizes'] !== undefined &&
      (!Array.isArray(icon['sizes']) ||
        icon['sizes'].some((size) => typeof size !== 'string' || size === ''))
    ) {
      throw new Error(
        `${name}.icons[${index}].sizes must be an array of non-empty strings`,
      );
    }
    if (
      icon['theme'] !== undefined &&
      icon['theme'] !== 'light' &&
      icon['theme'] !== 'dark'
    ) {
      throw new Error(
        `${name}.icons[${index}].theme must be 'light' or 'dark'`,
      );
    }
    return icon as NonNullable<McpToolMetadata['icons']>[number];
  });
}
