/**
 * The built-in Feishu `ChannelProvider`.
 *
 * The facade is now one creation method plus optional capabilities. There is
 * no `ref`, no `descriptor`, no `getIdentity`, no `readConfig`, no `tools()`,
 * and no `handleSessionlessTool`: registration identity belongs to Core's
 * registry wrapper, and everything else that used to be a method is a named
 * capability that a Channel either has or does not.
 *
 * MCP is composed outside the base session. `describe` is answered here from
 * the static caller-scoped catalog plus the tools of the registered Feishu
 * extensions, and every registration targets the live instance — Core takes
 * an instance's capability at build time, so a session tool is available from
 * creation rather than from connection.
 */
import { join } from 'node:path';

import type {
  ChannelInstance,
  ChannelMcpCaller,
  ChannelMcpToolRegistration,
  ChannelProvider,
  ChannelSessionCreateContext,
} from '@excitedjs/dreamux-types';
import { RuleViolation } from '@excitedjs/dreamux-utils';

import { FeishuExtensionRegistry } from './feishu-extensions.js';
import { DEFAULT_UNMENTIONED_COOLDOWN_MS } from './inbound/unmentioned-batcher.js';
import { FeishuChannelSession } from './session/session.js';
import { feishuToolRegistrations } from './tools/registry.js';
import { createFeishuSessionMcp } from './tools/session-mcp.js';

/**
 * The optional COT display switches this channel accepts.
 *
 * `reasoning` is opt-in. Runtimes publish native reasoning regardless; this
 * only decides whether this Channel's card shows it.
 */
export interface FeishuCotConfig {
  readonly reasoning: boolean;
}

/**
 * Validated Feishu channel config the neutral session is constructed from.
 *
 * `read` always returns `cot`; it stays optional on the type because an
 * embedder may construct this object directly, and the product default is off.
 */
export type FeishuCardMode = 'interactive' | 'post';

export interface FeishuChannelConfig {
  appId: string;
  appSecret: string;
  readonly cot?: FeishuCotConfig;
  readonly cardMode?: FeishuCardMode;
  /** Minimum interval (ms) between consecutive unmentioned group flushes per conversation. */
  readonly unmentionedCooldownMs?: number;
}

const DEFAULT_COT: FeishuCotConfig = { reasoning: false };

/**
 * The operator's `cot` object, normalized to its defaults.
 *
 * Omission and an empty object both mean "every switch off"; a value of the
 * wrong type fails loading rather than silently reverting a switch the operator
 * meant to set.
 */
function readCotConfig(raw: unknown): FeishuCotConfig {
  if (raw === undefined) return DEFAULT_COT;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new RuleViolation(
      'feishu channel config field cot must be an object',
    );
  }
  const reasoning = (raw as Record<string, unknown>)['reasoning'];
  if (reasoning === undefined) return DEFAULT_COT;
  if (typeof reasoning !== 'boolean') {
    throw new RuleViolation(
      'feishu channel config field cot.reasoning must be a boolean',
    );
  }
  return { reasoning };
}

/** A Feishu channel provider with no extensions (tests and embedders). */
export function createFeishuChannelProvider(): ChannelProvider<FeishuChannelConfig> {
  return buildFeishuChannelProvider(new FeishuExtensionRegistry());
}

/**
 * The provider over one extension registry: its catalog adds the extensions'
 * tools, and every session it creates runs them. The Feishu plugin owns the
 * registry it passes here.
 */
export function buildFeishuChannelProvider(
  extensions: FeishuExtensionRegistry,
): ChannelProvider<FeishuChannelConfig> {
  return {
    config: {
      read(raw): FeishuChannelConfig {
        const obj = (raw ?? {}) as Record<string, unknown>;
        // The Feishu channel owns its config validation: the host no longer
        // pre-validates Feishu app credentials. The bot secret is
        // config-sourced, so a non-empty app_secret is required at config-load
        // time to preserve fail-loud — not deferred to session start. Each
        // recognized field is validated on its own (`app_id`, `app_secret`,
        // and `cot.reasoning`); unknown fields are tolerated, not rejected
        // (R21).
        const appId = obj['app_id'];
        const appSecret = obj['app_secret'];
        if (typeof appId !== 'string' || appId.trim() === '') {
          throw new RuleViolation(
            'feishu channel config requires a non-empty app_id',
          );
        }
        if (typeof appSecret !== 'string' || appSecret.trim() === '') {
          throw new RuleViolation(
            'feishu channel config requires a non-empty app_secret',
          );
        }
        const cardMode =
          obj['card_mode'] === undefined ? 'interactive' : obj['card_mode'];
        if (cardMode !== 'interactive' && cardMode !== 'post') {
          throw new RuleViolation(
            'feishu channel config field card_mode must be interactive or post',
          );
        }
        const rawCooldown = obj['unmentioned_cooldown_ms'];
        if (
          rawCooldown !== undefined &&
          (typeof rawCooldown !== 'number' ||
            !Number.isInteger(rawCooldown) ||
            rawCooldown < 0)
        ) {
          throw new RuleViolation(
            'feishu channel config field unmentioned_cooldown_ms must be a non-negative integer',
          );
        }
        const unmentionedCooldownMs =
          rawCooldown ?? DEFAULT_UNMENTIONED_COOLDOWN_MS;
        return {
          appId,
          appSecret,
          cot: readCotConfig(obj['cot']),
          cardMode,
          unmentionedCooldownMs,
        };
      },
    },
    identity: {
      get(config: FeishuChannelConfig): string {
        // Self-report the opaque channel identity (the bot app id). Core stores
        // and displays it without ever naming a Feishu config field.
        return config.appId;
      },
    },
    mcp: {
      describe(
        _config: FeishuChannelConfig,
        context: { caller: ChannelMcpCaller },
      ): readonly ChannelMcpToolRegistration[] {
        return [
          ...feishuToolRegistrations(context.caller),
          ...extensions.registrationsFor(context.caller),
        ];
      },
    },
    onboard: {
      async collect(_context, prompts): Promise<Record<string, unknown>> {
        const appId = await prompts.text({
          message: 'Feishu bot app id',
          required: true,
        });
        const appSecret = await prompts.secret({
          message: 'Feishu bot app secret',
          required: true,
        });
        return { app_id: appId, app_secret: appSecret };
      },
    },
    diagnostic: {
      binChecks() {
        return [];
      },
      async runDiagnostic() {
        return {
          ok: true,
          detail:
            'Feishu channel has no host-managed diagnostics; extensions: ' +
            describeExtensions(extensions),
          errors: [],
        };
      },
    },
    async createSession(
      context: ChannelSessionCreateContext<FeishuChannelConfig>,
    ): Promise<ChannelInstance> {
      // No default, deliberately. `'.'` used to stand in here, which meant a
      // host that forgot the state root got a Feishu session quietly writing
      // its bindings and spaces into whatever directory the process happened
      // to start in — durable state in an accidental place, discovered only
      // when it went missing. The host owns this path; if it did not supply
      // one, that is a wiring fault to state now, not to paper over.
      const stateDir = context.state_root;
      if (!stateDir) {
        throw new Error(
          'Feishu channel requires an explicit state_root in its session ' +
            'create context. It stores durable routing state and must never ' +
            'fall back to the process working directory.',
        );
      }
      const cacheRoot = context.cache_root;
      const log = context.logger;
      const session = new FeishuChannelSession({
        dispatcherId: context.dispatcher_id,
        channelId: context.channel_id,
        appId: context.config.appId,
        appSecret: context.config.appSecret,
        stateDir,
        // The channel owns its cache-subdir layout; core supplies only a
        // per-dispatcher cache root. Effective path is unchanged.
        attachmentCacheDir: join(cacheRoot, 'feishu-attachments'),
        log,
        cotReasoning: context.config.cot?.reasoning ?? false,
        cardMode: context.config.cardMode ?? 'interactive',
        unmentionedCooldownMs:
          context.config.unmentionedCooldownMs ??
          DEFAULT_UNMENTIONED_COOLDOWN_MS,
        extensions,
      });
      return {
        session,
        mcp: createFeishuSessionMcp(
          session.tools,
          session.extensions,
          session.lifecycle,
          log,
        ),
      };
    },
  };
}

/**
 * `none`, or each extension with its tools (and the caller kinds each is
 * offered to) and its card action keys.
 */
function describeExtensions(extensions: FeishuExtensionRegistry): string {
  const listed = extensions.list();
  if (listed.length === 0) return 'none';
  return listed
    .map((ext) => {
      const tools = ext.tools
        .map((tool) => `${tool.name}[${tool.callers.join(',')}]`)
        .join(', ');
      const actions = ext.cardActions.map((action) => action.key).join(', ');
      return (
        `${ext.name} (tools: ${tools === '' ? 'none' : tools}; ` +
        `card actions: ${actions === '' ? 'none' : actions})`
      );
    })
    .join('; ');
}
