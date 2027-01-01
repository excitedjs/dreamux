/**
 * Runtime-neutral MCP tool contracts shared across external Channel and Plugin
 * packages (declaration-only).
 *
 * These mirror the standard MCP tool metadata and structured-result shapes
 * without importing any `@modelcontextprotocol/*` SDK package, so external
 * packages compile against `@excitedjs/dreamux-types` only.
 */
import type { JsonValue } from './json.js';

/**
 * Standard MCP tool annotations, expressed as a runtime-neutral,
 * JSON-compatible structure.
 */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** Standard MCP icon metadata without an SDK dependency at the provider seam. */
export interface McpToolIcon {
  src: string;
  mimeType?: string;
  sizes?: string[];
  theme?: 'light' | 'dark';
}

export interface McpToolDescriptor {
  name: string;
  /** Human-facing tool title surfaced to MCP clients. */
  title?: string;
  /** Optional standard presentation metadata surfaced to MCP clients. */
  icons?: McpToolIcon[];
  description?: string;
  /**
   * Closed JSON Schema object describing the tool's model-facing input. The
   * official MCP SDK owns validation of it.
   *
   * Intentionally typed as `unknown`: Dreamux types must not constrain the tool
   * schemas a provider or plugin package exposes beyond "it is a JSON Schema
   * object".
   */
  inputSchema: unknown;
  /**
   * JSON Schema object describing the tool's canonical successful public
   * result. Optional because MCP itself permits its omission; when present the
   * SDK advertises it and validates the returned value.
   *
   * A tool that can return model-facing `text` must omit this. Such a result
   * is delivered as content only, and the SDK requires structured content
   * whenever an output schema is advertised.
   */
  outputSchema?: unknown;
  /** Standard, conservative read-only/destructive behavior hints. */
  annotations?: McpToolAnnotations;
}

/**
 * Outcome returned by a Channel- or Plugin-contributed MCP tool handler: a
 * structured value with optional model-facing text, or a domain refusal the
 * caller decided the model may read.
 *
 * Nonempty `text` is the complete model-facing result, delivered verbatim as
 * content with no `structuredContent` or serialized copy of `value`. Its owner
 * must include all actionable facts and reminders. Omitted or empty text uses
 * `value` instead. A tool that can return nonempty text must declare no
 * `outputSchema`.
 *
 * A refusal (`ok: false`) is a value, not an exception, so external packages
 * can state actionable product refusals without sharing a Core error taxonomy.
 * Unexpected failures are still thrown so Core logs their stack and renders
 * its standard error answer.
 */
export type McpToolResult =
  | {
      readonly ok: true;
      readonly value: Readonly<Record<string, JsonValue>>;
      /** Complete model-facing result; omitted or empty text exposes value. */
      readonly text?: string;
    }
  | { readonly ok: false; readonly message: string };
