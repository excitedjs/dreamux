import type {
  AgentRuntime,
  AgentRuntimeEventSink,
  AgentRuntimeCreateContext,
  AgentRuntimeMcpServer,
  AgentRuntimeProvider,
  AgentRuntimeStartOutcome,
  TeammateRole,
} from '@excitedjs/dreamux-types';

import { DISABLE_FEATURE_USER_INTERRUPT } from '../../agent-runtime/host-context.js';
import { hostRuntimePaths } from '../../agent-runtime/host-paths.js';
import { resolveAgent, type ResolvedAgentConfig } from '../../config/config.js';
import {
  assertUniqueMcpServerNames,
  mcpServerDescriptor,
} from '../../mcp/launch.js';
import { ensureDispatcherWorkspace } from '../dispatcher-workspace.js';
import {
  worktreeNeedsMaterialize,
  type AgentEntityIdentity,
} from './identity.js';
import type {
  AgentRuntimeGenerationLease,
  AgentRuntimeStateStore,
} from './runtime-state.js';
import {
  agentRoleNoun,
  type TeammateLaunchOptions,
  type TeammateServiceDeps,
} from './service-types.js';
import type { RunningLaunch } from './types.js';

interface RuntimeLaunchSpec {
  provider: AgentRuntimeProvider<unknown>;
  context: AgentRuntimeCreateContext<unknown>;
}

/**
 * A start's own rollback could not prove the native runtime it launched is
 * dead: `runtime.start()` failed and the `runtime.stop()` that followed also
 * failed, so a process may still be running under write authority this
 * generation already revoked.
 *
 * Carries both failures, the same information an `AggregateError` carries.
 * `AgentService` catches this specific type to move its own `phase` to
 * `'closing'` — the one runtime-generation failure that changes what the
 * entity's lifecycle owner believes about itself.
 */
export class RuntimeTerminationUnproven extends AggregateError {
  constructor(startError: unknown, stopError: unknown, message: string) {
    super([startError, stopError], message);
    this.name = 'RuntimeTerminationUnproven';
  }
}

/** Raw runtime authority retained exclusively inside one Agent entity. */
export class RuntimeGeneration {
  /**
   * The running generation: its runtime and the provider and config it was
   * launched with. One field, so they are set and cleared together and a
   * config replace that lands later cannot pair a running runtime with a
   * provider or config it was not launched with.
   */
  private live: ({ runtime: AgentRuntime } & RunningLaunch) | null = null;
  private starting: Promise<unknown> | null = null;
  /** In-flight stop for one runtime handle so concurrent stop callers join instead of double-stopping. */
  private stopping: { runtime: AgentRuntime; task: Promise<void> } | null =
    null;
  /** The generation allowed to publish runtime events. */
  private eventLease: AgentRuntimeGenerationLease | null = null;
  /**
   * Monotonically incremented synchronously whenever `stopRuntime()` begins so
   * an in-flight start or degraded-runtime recovery never spawns a replacement
   * after teardown has started (which would deadlock `stopRuntime()`).
   */
  private stopGeneration = 0;
  /**
   * The checkout creation a start is waiting on, if any. A stop aborts it, which
   * ends the `git worktree add` or setup process tree instead of waiting for it.
   */
  private materializing: AbortController | null = null;
  /**
   * The MCP lease tokens the current generation's servers were minted with.
   *
   * Releasing them is this entity's own admission edge, separate from the state
   * generation because the two need opposite orderings: MCP authority has to be
   * gone *before* a native runtime is torn down, since a live shim can start new
   * work at any instant, while the state generation has to survive *until after*
   * it, so the provider can publish its terminal status.
   */
  private mcpTokens: string[] = [];
  /**
   * What the live runtime's own `start` reported. Core reads it instead of
   * asking the runtime, which no longer answers questions about itself.
   */
  private continuity: AgentRuntimeStartOutcome['continuity'] | null = null;

  constructor(
    private readonly deps: TeammateServiceDeps,
    private readonly dispatcherId: string,
    private readonly state: AgentRuntimeStateStore,
    private options: TeammateLaunchOptions & { role: TeammateRole },
    private readonly owner: { observeRuntimeEvent: AgentRuntimeEventSink },
  ) {}

  async ensureStarted(options?: {
    wake?: boolean;
  }): Promise<AgentRuntime | null> {
    const wake = options?.wake ?? true;
    if (!wake) {
      const existing = await this.existingRuntimeAfterStart().catch(() => null);
      if (existing === null) return null;
      if (!this.state.isRuntimeDegraded()) return existing;
    }
    if (this.starting !== null) {
      await this.starting;
      return this.live?.runtime ?? null;
    }
    if (this.live !== null && !this.state.isRuntimeDegraded()) {
      return this.live.runtime;
    }
    const stopGen = this.stopGeneration;
    const promise = this.ensureLive(stopGen).finally(() => {
      if (this.starting === promise) this.starting = null;
    });
    this.starting = promise;
    await promise;
    return this.live?.runtime ?? null;
  }

  private async ensureLive(stopGen: number): Promise<void> {
    if (this.live !== null) {
      await this.retireRuntimeForReplacement(
        'runtime degraded and required replacement',
        'degraded runtime termination could not be proved',
      );
      if (stopGen !== this.stopGeneration) return;
    }
    await this.startFromRecord(stopGen);
  }

  /**
   * Discard the currently held runtime before replacing it with a fresh
   * generation (degraded recovery or launch refresh). Never calls
   * `stopRuntime()` because `stopRuntime()` awaits `this.starting` (which is
   * this operation itself). Throws {@link RuntimeTerminationUnproven} when the
   * old runtime's stop fails so callers never reuse a runtime whose leases
   * were already revoked.
   */
  private async retireRuntimeForReplacement(
    reason: string,
    unprovenDetail: string,
  ): Promise<void> {
    // Replacement may follow an already projected input. Silence teardown
    // events while stop can still publish its terminal state.
    this.eventLease = null;
    const failures: unknown[] = [];
    const attempted = new Set<AgentRuntime>();
    try {
      await this.stopOwnedRuntime(attempted, failures);
    } finally {
      this.continuity = null;
      this.state.revokeRuntimeGeneration();
      this.releaseMcpLeases();
    }
    if (failures.length > 0) {
      const name = this.state.current().name;
      throw new RuntimeTerminationUnproven(
        new Error(`${agentRoleNoun(this.options.role, name)} ${reason}`),
        failures[0],
        `${agentRoleNoun(this.options.role, name)} ${unprovenDetail}`,
      );
    }
  }

  /**
   * Replace this entity's launch options and stop any live runtime so the next
   * `ensureStarted()` recreates it with the new MCP servers, skill sources,
   * and prompt while preserving `identity.session_id`.
   *
   * Serializes through `this.starting` and checks `this.stopGeneration` plus
   * `stopSignal` so a concurrent `stopRuntime()` aborts replacement cleanly
   * instead of racing `runtime.stop()` or overwriting options on teardown.
   */
  async recycleForLaunchRefresh(
    next: TeammateLaunchOptions,
    stopSignal: AbortSignal,
  ): Promise<'applied' | 'aborted'> {
    const stopGen = this.stopGeneration;
    while (this.starting !== null) {
      await this.starting.catch(() => undefined);
    }
    if (stopGen !== this.stopGeneration || stopSignal.aborted) {
      return 'aborted';
    }
    const promise = (async (): Promise<'applied' | 'aborted'> => {
      if (this.live !== null) {
        await this.retireRuntimeForReplacement(
          'runtime launch refresh required replacement',
          'runtime termination during launch refresh could not be proved',
        );
        if (stopGen !== this.stopGeneration || stopSignal.aborted) {
          return 'aborted';
        }
      }
      this.options = { ...next, role: this.options.role };
      return 'applied';
    })().finally(() => {
      if (this.starting === promise) this.starting = null;
    });
    this.starting = promise;
    return promise;
  }

  isStarting(): boolean {
    return this.starting !== null;
  }

  async existingRuntimeAfterStart(): Promise<AgentRuntime | null> {
    await this.starting;
    return this.live?.runtime ?? null;
  }

  hasNoRuntimeAuthority(): boolean {
    return this.live === null && this.starting === null;
  }

  /**
   * The provider and config the running generation was launched with, or `null`
   * when none is running. A later config replace does not change what a running
   * runtime uses, so a reader of that runtime's session must use this pair, not
   * the current config.
   */
  runningLaunch(): RunningLaunch | null {
    if (this.live === null) return null;
    return { provider: this.live.provider, config: this.live.config };
  }

  /**
   * Whether the live runtime restored a prior session. `null` means no runtime
   * has started in this process, so continuity is simply unknown — callers must
   * not read that as "fresh".
   */
  startContinuity(): AgentRuntimeStartOutcome['continuity'] | null {
    return this.continuity;
  }

  /**
   * Release every piece of runtime ownership this entity holds.
   *
   * Runtime authority is all this releases. Whether the entity is closing for
   * good or the host is simply giving back what it started is the caller's
   * question, and nothing here writes durable state either way.
   *
   * Cleanup is terminal, so no step may be abandoned because an earlier one
   * failed: a runtime whose stop rejected must not prevent Core from joining a
   * racing start, stopping the runtime that start produced, or revoking the
   * generation lease. Native termination failures are collected and rethrown
   * together instead of being masked.
   */
  async stopRuntime(): Promise<void> {
    this.stopGeneration += 1;
    this.materializing?.abort(
      new Error(
        `${agentRoleNoun(this.options.role, this.state.current().name)} stopped while its worktree was being created`,
      ),
    );
    const failures: unknown[] = [];
    const attempted = new Set<AgentRuntime>();
    try {
      await this.stopOwnedRuntime(attempted, failures);
      // A stop racing a still-pending start must also stop the runtime that
      // appears later, so join the start and re-read the field afterwards.
      await this.starting?.catch(() => undefined);
      await this.stopOwnedRuntime(attempted, failures);
    } finally {
      // Unconditional, and after the stops: a runtime Core could not prove dead
      // must still lose its write authority over an entity it no longer owns,
      // but every runtime that stopped normally has already had its last word.
      // MCP authority is not deferred to here — each stop dropped it first, and
      // this repeats the release only to cover an entity that never had a
      // runtime to stop.
      this.continuity = null;
      this.state.revokeRuntimeGeneration();
      this.releaseMcpLeases();
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        `${agentRoleNoun(this.options.role, this.state.current().name)} could not prove runtime termination`,
      );
    }
  }

  /**
   * Stop the runtime this owner currently holds, once. The handle is released
   * only when its own stop succeeded: an unproven termination keeps the
   * authority a retry would need.
   */
  private async stopOwnedRuntime(
    attempted: Set<AgentRuntime>,
    failures: unknown[],
  ): Promise<void> {
    const runtime = this.live?.runtime;
    if (runtime === undefined || attempted.has(runtime)) return;
    attempted.add(runtime);
    if (this.stopping?.runtime === runtime) {
      try {
        await this.stopping.task;
      } catch (error) {
        failures.push(error);
      }
      return;
    }
    // Before the first await, and once per runtime rather than once per close:
    // a stop that joined a racing start is about to tear down a *newer*
    // generation whose tokens were minted after this close began, and those
    // must lose authority ahead of their own teardown too. Releasing is
    // idempotent, so repeating it costs nothing.
    this.releaseMcpLeases();
    const task = (async () => {
      await runtime.stop();
      if (this.live?.runtime === runtime) this.live = null;
    })();
    const entry = { runtime, task };
    this.stopping = entry;
    try {
      await task;
    } catch (error) {
      failures.push(error);
    } finally {
      if (this.stopping === entry) this.stopping = null;
    }
  }

  /**
   * Starting a closed Agent reopens it: that is what starting one means.
   *
   * A first start and a reopen both need an active checkout before the
   * identity can reopen or a runtime can acquire its lease.
   */
  private async startFromRecord(stopGen: number): Promise<void> {
    let identity = this.state.current();
    if (worktreeNeedsMaterialize(identity.worktree)) {
      if (stopGen !== this.stopGeneration) return;
      await this.materializeWorktree(identity);
      identity = this.state.current();
    }
    if (identity.status === 'closed') {
      identity = await this.state.update({
        status: 'starting',
        closedAt: null,
        closeNote: null,
        lastError: null,
      });
    }
    if (stopGen !== this.stopGeneration) return;
    // One lease per attempt, covering state, activity and result sinks. Every failure path
    // below revokes it, so a start that did not complete leaves no partial
    // write authority behind.
    const lease = this.state.leaseRuntimeGeneration();
    this.eventLease = lease;
    let launch: RuntimeLaunchSpec;
    let runtime: AgentRuntime;
    try {
      // Resolving the launch mints this generation's MCP servers, and minting
      // validates and freezes each catalog — so a malformed catalog fails here,
      // before any runtime is constructed, and is rolled back the same way a
      // failed construction is.
      launch = this.resolveLaunch(lease);
      runtime = await launch.provider.createRuntime({
        ...launch.context,
        disabledFeatures: [
          DISABLE_FEATURE_USER_INTERRUPT,
          ...(launch.context.disabledFeatures ?? []),
        ],
      });
    } catch (error) {
      // No runtime exists, so nothing can be holding these tokens and there is
      // no legitimate final write to wait for. Both are dropped now rather than
      // left for a later mint that may never come.
      this.releaseMcpLeases();
      this.state.revokeRuntimeGeneration();
      throw error;
    }
    if (stopGen !== this.stopGeneration) {
      this.releaseMcpLeases();
      try {
        await runtime.stop();
      } catch (stopError) {
        this.live = {
          runtime,
          provider: launch.provider,
          config: launch.context.config,
        };
        this.state.revokeRuntimeGeneration();
        throw new RuntimeTerminationUnproven(
          new Error(
            `${agentRoleNoun(this.options.role, identity.name)} stopped while starting`,
          ),
          stopError,
          `${agentRoleNoun(this.options.role, identity.name)} stopped during start and runtime termination could not be proved`,
        );
      }
      this.state.revokeRuntimeGeneration();
      return;
    }
    this.live = {
      runtime,
      provider: launch.provider,
      config: launch.context.config,
    };
    try {
      // One start path for every provider: recovery is mandatory provider
      // behavior, so Core never branches on a resume capability. The outcome
      // is captured before any submission is admitted. Whether this entity is
      // still meant to be running is its lifecycle owner's question, answered
      // once this resolves — a start never aborts itself mid-launch.
      const outcome = await runtime.start();
      this.continuity = outcome.continuity;
    } catch (error) {
      // Roll back every piece of ownership this attempt took, in the order each
      // piece requires. MCP authority goes first and synchronously: the native
      // runtime is still alive here, and so is any MCP child it already
      // launched. `stop` runs next, because a provider is allowed to publish
      // its final state while stopping and must not be fenced before it does.
      // The state lease is revoked last, on every outcome including a stop that
      // threw.
      this.releaseMcpLeases();
      try {
        await runtime.stop();
        if (this.live?.runtime === runtime) this.live = null;
        this.continuity = null;
      } catch (stopError) {
        this.state.revokeRuntimeGeneration();
        throw new RuntimeTerminationUnproven(
          error,
          stopError,
          `${agentRoleNoun(this.options.role, identity.name)} start failed and runtime termination could not be proved`,
        );
      }
      this.state.revokeRuntimeGeneration();
      throw error;
    }
  }

  /**
   * Reclaim an interrupted checkout at its recorded path first. The dispatcher
   * workspace may have moved since creation, so derive the new location from
   * current config and commit it with the worktree before Git starts.
   */
  private async materializeWorktree(
    identity: AgentEntityIdentity,
  ): Promise<void> {
    const { worktrees, config } = this.deps;
    const { worktree } = identity;
    const creation = new AbortController();
    this.materializing = creation;
    try {
      if (worktree.cleanup_state === 'preparing') {
        await this.state.update({
          worktree: await worktrees.cleanup(identity),
        });
      }
      const workspace = await worktrees.prepare({
        dispatcherId: this.dispatcherId,
        teammateName: identity.name,
        // The original linked checkout can be gone while its repository and
        // the branch recorded for this member are still available.
        cwd: identity.source_repo ?? identity.source_cwd,
        dispatcherWorkspace: await ensureDispatcherWorkspace(
          config.current(),
          this.dispatcherId,
        ),
        request: {
          mode: 'managed',
          branch: worktree.branch ?? undefined,
          base_ref: worktree.base_ref ?? undefined,
          cleanup: worktree.cleanup,
        },
      });
      await worktrees.materialize(
        { source_repo: workspace.sourceRepo, worktree: workspace.worktree },
        creation.signal,
        (next) =>
          this.state.update({
            sourceRepo: workspace.sourceRepo,
            cwd: workspace.runtimeCwd,
            runtimeCwd: workspace.runtimeCwd,
            worktree: next,
          }),
      );
    } finally {
      this.materializing = null;
    }
  }

  /** Fence event delivery at replacement or lease revocation. */
  private generationEventSink(
    lease: AgentRuntimeGenerationLease,
  ): AgentRuntimeEventSink {
    return (event) => {
      if (this.eventLease !== lease || !lease.isCurrent()) return;
      this.owner.observeRuntimeEvent(event);
    };
  }

  private resolveLaunch(lease: AgentRuntimeGenerationLease): RuntimeLaunchSpec {
    const identity = this.state.current();
    // Read fresh at the exact launch/resume moment, never carried from one
    // launch to the next: this entity outlives many runtime restarts, and a
    // `config.agents.replace` that lands between two of them must be visible
    // to the next one. The pair is kept only for the generation it launched,
    // in `live`, and dies with that runtime.
    const agent: ResolvedAgentConfig = resolveAgent(
      this.deps.config.current(),
      this.dispatcherId,
      identity.agent_runtime,
    );
    const provider = this.deps.agentRuntimeProviders.resolve(agent.provider);
    const basePrompt = this.options.systemPrompt;
    let systemPrompt = basePrompt;
    if (agent.developerInstructions) {
      // `replace` and `append` are alternative representations a provider may
      // read; extend each one the caller supplied so the addition reaches
      // whichever representation that provider uses.
      const instructions = agent.developerInstructions;
      if (basePrompt?.replace === undefined) {
        systemPrompt = {
          ...basePrompt,
          append: [...(basePrompt?.append ?? []), instructions],
        };
      } else {
        systemPrompt = {
          ...basePrompt,
          replace: `${basePrompt.replace}\n\n${instructions}`,
          ...(basePrompt.append !== undefined
            ? { append: [...basePrompt.append, instructions] }
            : {}),
        };
      }
    }
    return {
      provider: provider.implementation,
      context: {
        identity: {
          runtimeId: this.options.runtimeId,
          sessionId: identity.session_id,
        },
        config: agent.config,
        cwd: identity.cwd,
        skillSources: this.options.skillSources ?? [],
        disabledFeatures: this.options.disabledFeatures ?? [],
        ...(this.options.outputSchema !== undefined
          ? { outputSchema: this.options.outputSchema }
          : {}),
        events: this.generationEventSink(lease),
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        // A distinct lease per runtime generation: opening it revoked the
        // previous, so a stale writer cannot overwrite its successor.
        state: lease.state,
        paths: hostRuntimePaths,
        mcpServers: this.mcpServerDescriptors(lease),
        logger: this.deps.log.child({
          dispatcher_id: this.dispatcherId,
          ...(this.options.loggerFields ?? {
            teammate: identity.name,
          }),
        }),
      },
    };
  }

  /**
   * Mint this generation's MCP servers.
   *
   * One token per delegate that has something to advertise, bound to the
   * generation lease this attempt just opened. Minting is also where Core asks
   * each delegate for its catalog, validates it, and freezes it, so this is the
   * point a bad catalog fails a launch instead of a child process.
   *
   * A delegate that advertises nothing yields no token and no server: the
   * registry says so, generically, rather than each composition site predicting
   * it. Descriptors carry a socket path and an opaque token and nothing else —
   * no dispatcher id, no caller kind, no Team.
   *
   * This is also the only place a runtime's server set exists as a set, so it
   * is where the set is proven configurable: every delegate names its own
   * server, and two of them — an internal one and a Channel's, or two Channels
   * — could otherwise agree on a name, or contribute one no native config can
   * carry. Proving it here means a bad set fails the launch through the same
   * rollback as any other mint failure, before `createRuntime`.
   */
  private mcpServerDescriptors(
    lease: AgentRuntimeGenerationLease,
  ): AgentRuntimeMcpServer[] {
    const mcp = this.options.mcp;
    if (mcp === undefined) return [];
    // Close the previous attempt's edge before opening this one, so a shim from
    // a start that never finished cannot outlive the mint that replaced it.
    this.releaseMcpLeases();
    const servers: AgentRuntimeMcpServer[] = [];
    for (const delegate of mcp.delegates) {
      // The name comes back from the mint rather than being read off the
      // delegate again: one generation's registration key is decided once, when
      // its catalog is frozen, so the name proven here is the name the registry
      // holds and the name a failure will report.
      const minted = mcp.leases.mint(lease, delegate);
      if (minted === null) continue;
      this.mcpTokens.push(minted.token);
      servers.push(
        mcpServerDescriptor({
          name: minted.name,
          token: minted.token,
          adminSocketPath: mcp.adminSocketPath,
        }),
      );
    }
    assertUniqueMcpServerNames(servers);
    return servers;
  }

  /**
   * Drop this entity's MCP authority, synchronously and idempotently.
   *
   * Every caller is a teardown or an abandoned launch, and each one runs this
   * before it touches the native runtime, so there is no window in which a
   * surviving shim can still start work for an entity that is going away.
   */
  private releaseMcpLeases(): void {
    if (this.mcpTokens.length === 0) return;
    const tokens = this.mcpTokens;
    this.mcpTokens = [];
    this.options.mcp?.leases.release(tokens);
  }
}
