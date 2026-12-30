/**
 * Launch-draft composition, per-tap skill/MCP validation, and post-commit
 * `onAccepted` delivery for `launch`, `leaderLaunch`, and `teammateLaunch`.
 *
 * Each wrapped tap writes into its own empty sub-draft, and
 * {@link LaunchComposition.accept} merges that sub-draft atomically only after
 * the tap resolves and its skill roots and MCP servers pass validation, so a
 * failing tap contributes nothing and a half-pushed draft never reaches a
 * runtime. `onAccepted` callbacks are deferred until the caller commits the
 * composed options and invokes {@link ComposedLaunchDraft.commitAccepted}.
 */

import type {
  AgentRuntimeSkillSource,
  DreamuxLogger,
  LaunchDraft,
  McpToolDescriptor,
  PluginMcpServer,
  TeamLeaderLaunchDraft,
  TeammateLaunchDraft,
} from '@excitedjs/dreamux-types';
import { errorInfo } from '@excitedjs/dreamux-utils';
import type { AsyncSeriesHook } from 'tapable';

import {
  canonicalizeRequiredSkillSources,
  normalizeAgentRuntimeSkillSources,
  type CanonicalSkillRoot,
} from '../agent-runtime/skill-sources.js';
import { validateMcpToolCatalog } from '../mcp/catalog.js';
import {
  canonicalJsonValue,
  JsonValueError,
  JSON_VALUE_UNBOUNDED,
} from '../platform/json-value.js';
import { asOwner, installRuntimeHook, invoke, reportSkipped } from './hooks.js';
import { isThenable } from './loader.js';

/** Result of composing a launch hook, carrying a one-shot post-commit trigger. */
export type ComposedLaunchDraft<D extends LaunchDraft = LaunchDraft> = Omit<
  D,
  'onAccepted'
> & {
  /**
   * Invoke every accepted tap's `onAccepted` callback once after the caller
   * commits the composed launch options. Subsequent calls are no-ops.
   */
  commitAccepted(): void;
};

interface AcceptedCallbackEntry {
  readonly label: string;
  readonly owner: string | null;
  readonly fn: () => void;
  readonly log: DreamuxLogger;
}

function validatePluginMcpServers(
  servers: readonly PluginMcpServer[],
  reservedNames: ReadonlySet<string>,
  acceptedNames: ReadonlySet<string>,
  label: string,
  allowMcpServers: boolean,
): PluginMcpServer[] {
  if (!Array.isArray(servers)) {
    throw new Error(`plugin "${label}" mcpServers must be an array`);
  }
  if (servers.length === 0) return [];
  if (!allowMcpServers) {
    throw new Error(
      `plugin "${label}" cannot contribute MCP servers to this launch`,
    );
  }
  const batchNames = new Set<string>();
  const validatedServers: PluginMcpServer[] = [];
  for (let i = 0; i < servers.length; i += 1) {
    const server = servers[i] as unknown;
    if (
      server === null ||
      typeof server !== 'object' ||
      Array.isArray(server)
    ) {
      throw new Error(
        `plugin "${label}" mcpServers[${i}] must be a server object`,
      );
    }
    const candidate = server as Partial<PluginMcpServer>;
    const name = candidate.name;
    if (typeof name !== 'string' || name.trim() === '') {
      throw new Error(
        `plugin "${label}" mcpServers[${i}].name must be a non-empty string`,
      );
    }
    if (reservedNames.has(name)) {
      throw new Error(
        `plugin "${label}" MCP server '${name}' collides with a built-in MCP server`,
      );
    }
    if (acceptedNames.has(name) || batchNames.has(name)) {
      throw new Error(
        `plugin "${label}" MCP server '${name}' is already registered for this launch`,
      );
    }
    if (!Array.isArray(candidate.tools)) {
      throw new Error(
        `plugin "${label}" MCP server '${name}'.tools must be an array`,
      );
    }
    const descriptors: unknown[] = [];
    const executors: PluginMcpServer['tools'][number]['execute'][] = [];
    for (let j = 0; j < candidate.tools.length; j += 1) {
      const tool = candidate.tools[j] as unknown;
      if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) {
        throw new Error(
          `plugin "${label}" MCP server '${name}'.tools[${j}] must be an object`,
        );
      }
      const typedTool = tool as Partial<PluginMcpServer['tools'][number]>;
      if (typeof typedTool.execute !== 'function') {
        throw new Error(
          `plugin "${label}" MCP server '${name}'.tools[${j}].execute must be a function`,
        );
      }
      try {
        descriptors.push(
          canonicalJsonValue(typedTool.descriptor, JSON_VALUE_UNBOUNDED),
        );
      } catch (err) {
        if (err instanceof JsonValueError) {
          throw new Error(
            `plugin "${label}" MCP server '${name}'.tools[${j}].descriptor is not JSON-representable — ${err.message}`,
          );
        }
        throw err;
      }
      executors.push(typedTool.execute.bind(tool));
    }
    const validatedTools = validateMcpToolCatalog(
      descriptors,
      `plugin "${label}" MCP server '${name}' tool catalog`,
    );
    batchNames.add(name);
    validatedServers.push({
      name,
      tools: validatedTools.map((descriptor, index) => ({
        // `validateMcpToolCatalog` proved every optional field is either absent
        // or a concrete value, matching `McpToolDescriptor` under
        // `exactOptionalPropertyTypes`.
        descriptor: descriptor as McpToolDescriptor,
        execute: executors[index]!,
      })),
    });
  }
  return validatedServers;
}

/**
 * The composition a launch hook builds. Never handed to a hook itself (see
 * {@link composeLaunchDraft}): each wrapped tap writes into its own empty
 * sub-draft, and `accept` merges that sub-draft only after the tap resolved
 * and its skill roots and MCP servers passed validation.
 */
class LaunchComposition {
  readonly instructions: string[] = [];
  readonly skillSources: AgentRuntimeSkillSource[] = [];
  readonly mcpServers: PluginMcpServer[] = [];
  suppressDefaultMemberChannel = false;
  private readonly mcpServerNames = new Set<string>();
  private readonly reservedMcpServerNames: ReadonlySet<string>;
  private readonly acceptedCallbacks: AcceptedCallbackEntry[] = [];
  private requiredRoots:
    Promise<readonly CanonicalSkillRoot[] | null> | undefined;

  constructor(
    private readonly requiredSkillSources: readonly AgentRuntimeSkillSource[],
    readonly createSubDraft: () => LaunchDraft,
    reservedMcpServerNames: readonly string[] = [],
    private readonly allowMcpServers = true,
  ) {
    this.reservedMcpServerNames = new Set(reservedMcpServerNames);
  }

  /**
   * Canonicalize every required root (the built-in roots and a TeamLeader
   * identity's persisted roots) once per launch, outside any tap's
   * attribution, and reuse the result for every `accept` call: a required
   * root that turns unreadable between two taps of the same launch must not
   * surface as a later tap's own fence failure. `null` means one is
   * unreadable; `accept` never re-touches the filesystem for required roots.
   */
  private canonicalRequiredRoots(
    log: DreamuxLogger,
  ): Promise<readonly CanonicalSkillRoot[] | null> {
    this.requiredRoots ??= (async () => {
      const canonical: CanonicalSkillRoot[] = [];
      // One source at a time, so an unreadable root's own log names it —
      // canonicalizeRequiredSkillSources itself only reports a RuleViolation
      // message, not which of several sources it came from.
      for (const source of this.requiredSkillSources) {
        try {
          const [root] = await canonicalizeRequiredSkillSources(
            [source],
            'launch skill roots',
          );
          canonical.push(root!);
        } catch (err) {
          log.error(
            {
              skillSource: source.name,
              path: source.path,
              err: errorInfo(err),
            },
            'a required skill root is unreadable; plugin skill roots are skipped for this launch',
          );
          return null;
        }
      }
      return canonical;
    })();
    return this.requiredRoots;
  }

  async accept(
    sub: LaunchDraft,
    label: string,
    owner: string | null,
    log: DreamuxLogger,
  ): Promise<void> {
    // Validate ALL fields before mutating any accumulated state so a partial
    // failure never leaks skill roots, instructions, or MCP servers.
    const validatedServers = validatePluginMcpServers(
      sub.mcpServers,
      this.reservedMcpServerNames,
      this.mcpServerNames,
      label,
      this.allowMcpServers,
    );
    if (!Array.isArray(sub.instructions)) {
      throw new Error(`plugin "${label}" instructions must be an array`);
    }
    if (sub.instructions.some((item) => typeof item !== 'string')) {
      throw new Error(
        `plugin "${label}" instructions must contain only strings`,
      );
    }
    if (!Array.isArray(sub.skillSources)) {
      throw new Error(`plugin "${label}" skillSources must be an array`);
    }
    if (
      'suppressDefaultMemberChannel' in sub &&
      typeof (sub as TeammateLaunchDraft).suppressDefaultMemberChannel !==
        'boolean'
    ) {
      throw new Error(
        `plugin "${label}" suppressDefaultMemberChannel must be a boolean`,
      );
    }
    if (sub.onAccepted !== undefined && typeof sub.onAccepted !== 'function') {
      throw new Error(
        `plugin "${label}" onAccepted must be a function when provided`,
      );
    }
    let nextSkillSources: AgentRuntimeSkillSource[] | null = null;
    let skippedSkills = false;
    if (sub.skillSources.length > 0) {
      const requiredRoots = await this.canonicalRequiredRoots(log);
      if (requiredRoots !== null) {
        nextSkillSources = await normalizeAgentRuntimeSkillSources(
          [...this.skillSources, ...sub.skillSources],
          {
            label: `plugin "${label}" skillSources`,
            requiredRoots,
          },
        );
      } else {
        skippedSkills = true;
      }
    }

    // All validation passed — commit atomically.
    if (nextSkillSources !== null) {
      this.skillSources.splice(
        0,
        this.skillSources.length,
        ...nextSkillSources,
      );
    }
    this.instructions.push(...sub.instructions);
    for (const server of validatedServers) {
      this.mcpServerNames.add(server.name);
      this.mcpServers.push(server);
    }
    if (
      'suppressDefaultMemberChannel' in sub &&
      (sub as TeammateLaunchDraft).suppressDefaultMemberChannel === true
    ) {
      this.suppressDefaultMemberChannel = true;
    }
    // Defer `onAccepted` until the caller commits the composed launch options,
    // and omit it if this tap's skill sources had to be skipped.
    if (typeof sub.onAccepted === 'function' && !skippedSkills) {
      this.acceptedCallbacks.push({
        label,
        owner,
        fn: sub.onAccepted,
        log,
      });
    }
  }

  commitAccepted(): void {
    const callbacks = this.acceptedCallbacks.splice(0);
    for (const entry of callbacks) {
      try {
        const result: unknown = asOwner(entry.owner, () => entry.fn());
        if (isThenable(result)) {
          Promise.resolve(result).catch((err: unknown) => {
            entry.log.warn(
              { plugin: entry.label, err: errorInfo(err) },
              'plugin launch onAccepted callback rejected after merge',
            );
          });
        }
      } catch (err) {
        entry.log.warn(
          { plugin: entry.label, err: errorInfo(err) },
          'plugin launch onAccepted callback threw after merge',
        );
      }
    }
  }
}

/**
 * The real {@link LaunchComposition} behind each opaque handle passed to a
 * launch hook. A plugin's own `hook.intercept` callbacks receive that same
 * handle, never the composition: it carries none of the fence or attribution
 * machinery, so an interceptor cannot push a skill root or MCP server past
 * validation the way a tap's sub-draft is checked.
 */
const compositionsByHandle = new WeakMap<object, LaunchComposition>();

/**
 * Launch hooks (`launch`, `leaderLaunch`, `teammateLaunch`). `D` is the draft
 * subtype (`LaunchDraft`, `TeamLeaderLaunchDraft`, or `TeammateLaunchDraft`),
 * and `C` is the trailing context tuple a hook carries beside the draft handle.
 */
export function launchDraftTaps<
  D extends LaunchDraft = LaunchDraft,
  C extends unknown[] = [],
>(
  hook: AsyncSeriesHook<[D, ...C]>,
  log: DreamuxLogger,
): AsyncSeriesHook<[D, ...C]> {
  installRuntimeHook(hook, log, (tap, owner) => ({
    ...tap,
    type: 'promise',
    fn: async (handle, ...context) => {
      // Set by compose*LaunchDraft, the only callers that ever fire this hook.
      const composition = compositionsByHandle.get(handle as object)!;
      const sub = composition.createSubDraft();
      try {
        await asOwner(owner, () => invoke(tap, [sub, ...context]));
        await composition.accept(sub, owner ?? tap.name, owner, log);
      } catch (err) {
        reportSkipped(log, hook, tap.name, owner, err);
      }
    },
  }));
  return hook;
}

async function runLaunchComposition<D extends LaunchDraft, C extends unknown[]>(
  hook: AsyncSeriesHook<[D, ...C]>,
  requiredSkillSources: readonly AgentRuntimeSkillSource[],
  createSubDraft: () => D,
  reservedMcpServerNames: readonly string[],
  allowMcpServers: boolean,
  context: C,
): Promise<LaunchComposition> {
  const composition = new LaunchComposition(
    requiredSkillSources,
    createSubDraft,
    reservedMcpServerNames,
    allowMcpServers,
  );
  const handle = createSubDraft();
  compositionsByHandle.set(handle, composition);
  const fire = hook.promise.bind(hook) as unknown as (
    draft: D,
    ...rest: C
  ) => Promise<void>;
  await fire(handle, ...context);
  return composition;
}

/**
 * Run a launch hook created by {@link launchDraftTaps}. Plugin skill roots are
 * fenced against `requiredSkillSources`, and plugin MCP servers are validated
 * per tap against `reservedMcpServerNames` and earlier taps.
 */
export async function composeLaunchDraft(
  hook: AsyncSeriesHook<[LaunchDraft]>,
  requiredSkillSources: readonly AgentRuntimeSkillSource[],
  reservedMcpServerNames: readonly string[] = [],
): Promise<ComposedLaunchDraft> {
  const composition = await runLaunchComposition(
    hook,
    requiredSkillSources,
    () => ({ instructions: [], skillSources: [], mcpServers: [] }),
    reservedMcpServerNames,
    true,
    [],
  );
  return {
    instructions: composition.instructions,
    skillSources: composition.skillSources,
    mcpServers: composition.mcpServers,
    commitAccepted: () => composition.commitAccepted(),
  };
}

/** Run `team.hooks.leaderLaunch` carrying the concrete `leaderName`. */
export async function composeTeamLeaderLaunchDraft(
  hook: AsyncSeriesHook<[TeamLeaderLaunchDraft]>,
  requiredSkillSources: readonly AgentRuntimeSkillSource[],
  options: {
    readonly leaderName: string;
    readonly reservedMcpServerNames: readonly string[];
  },
): Promise<ComposedLaunchDraft> {
  const composition = await runLaunchComposition(
    hook,
    requiredSkillSources,
    () => ({
      leaderName: options.leaderName,
      instructions: [],
      skillSources: [],
      mcpServers: [],
    }),
    options.reservedMcpServerNames,
    true,
    [],
  );
  return {
    instructions: composition.instructions,
    skillSources: composition.skillSources,
    mcpServers: composition.mcpServers,
    commitAccepted: () => composition.commitAccepted(),
  };
}

/** Run `dispatcher.hooks.teammateLaunch` carrying `{ teamId, name }`. */
export async function composeTeammateLaunchDraft(
  hook: AsyncSeriesHook<
    [TeammateLaunchDraft, Readonly<{ teamId: string | null; name: string }>]
  >,
  requiredSkillSources: readonly AgentRuntimeSkillSource[],
  context: Readonly<{ teamId: string | null; name: string }>,
  options: {
    readonly reservedMcpServerNames: readonly string[];
    readonly allowMcpServers?: boolean;
  },
): Promise<ComposedLaunchDraft<TeammateLaunchDraft>> {
  const frozenContext = Object.freeze({
    teamId: context.teamId,
    name: context.name,
  });
  const composition = await runLaunchComposition(
    hook,
    requiredSkillSources,
    () => ({
      instructions: [],
      skillSources: [],
      mcpServers: [],
      suppressDefaultMemberChannel: false,
    }),
    options.reservedMcpServerNames,
    options.allowMcpServers ?? true,
    [frozenContext],
  );
  return {
    instructions: composition.instructions,
    skillSources: composition.skillSources,
    mcpServers: composition.mcpServers,
    suppressDefaultMemberChannel: composition.suppressDefaultMemberChannel,
    commitAccepted: () => composition.commitAccepted(),
  };
}
