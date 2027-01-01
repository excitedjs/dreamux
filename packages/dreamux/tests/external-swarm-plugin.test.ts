import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import createSwarmPlugin, {
  type SwarmEvent,
  type SwarmPlanGoal,
  type SwarmPluginConfig,
  type SwarmPluginApi,
} from '@excitedjs/dreamux-plugin-swarm';
import type {
  AgentRuntimeMcpServer,
  DreamuxPlugin,
  ServerHost,
  TeamCreateCommand,
} from '@excitedjs/dreamux-types';
import { HookMap, SyncHook } from 'tapable';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { pluginDoctorChecks } from '../src/cli/doctor-plugins.js';
import { CoreCommands } from '../src/command/registry.js';
import { DREAMUX_MCP_LEASE_ENV } from '../src/mcp/launch.js';
import { pluginStateDir } from '../src/platform/paths.js';
import { startPlugins } from '../src/plugin/host.js';
import {
  loadPlugins,
  readPluginConfigs,
  type LoadedPlugin,
} from '../src/plugin/loader.js';
import { ProviderRegistry } from '../src/registry/registry.js';
import { AdmissionLedger } from '../src/service/agent/admission.js';
import { TeammateCollection } from '../src/service/agent/index.js';
import { teamCommands } from '../src/service/team/commands.js';
import { createTeamMcpDelegate } from '../src/service/team/mcp.js';
import { teamCreatePayloadHash } from '../src/service/team/create-request.js';
import {
  ControlledRuntimeProvider,
  deferred,
} from './helpers/controlled-runtime-provider.js';
import { dispatcherFixture, teamRequest } from './helpers/real-dispatcher.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0).reverse()) {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
});

async function createGitRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-repo-'));
  tempDirs.push(dir);
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], {
    cwd: dir,
  });
  await writeFile(join(dir, 'README.md'), '# test repo\n', 'utf8');
  await execFileAsync('git', ['add', 'README.md'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

function findLeaseToken(
  servers: readonly AgentRuntimeMcpServer[],
  serverName: string,
): string | null {
  const server = servers.find((s) => s.name === serverName);
  return server?.env?.[DREAMUX_MCP_LEASE_ENV] ?? null;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

type Fixture = Awaited<ReturnType<typeof dispatcherFixture>>;

function mountSwarm(
  dispatcher: Fixture['host'],
  log: Fixture['log'],
  stateDir: string,
  config: Partial<SwarmPluginConfig>,
) {
  const plugin = createSwarmPlugin();
  const events: SwarmEvent[] = [];
  (plugin.api as SwarmPluginApi).subscribe((event) => events.push(event));
  const dispatcherHook = new SyncHook<[Fixture['host']]>(['dispatcher']);
  plugin.server?.({
    config: plugin.config?.read(config),
    logger: log,
    stateDir,
    hooks: {
      dispatcher:
        dispatcherHook as unknown as ServerHost['hooks']['dispatcher'],
      plugin: new HookMap(
        () => new SyncHook<[unknown]>(['api']),
      ) as unknown as ServerHost['hooks']['plugin'],
    },
  });
  dispatcherHook.call(dispatcher);
  return events;
}

describe('External @excitedjs/dreamux-plugin-swarm E2E', () => {
  it('activates dynamically on "swarm it", preserves leader session_id, orchestrates isolated workers/worktrees/channels/helpers, emits API events, and cleans up on dissolve', async () => {
    const repoDir = await createGitRepo();
    const stateDir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-state-'));
    tempDirs.push(stateDir);

    const provider = new ControlledRuntimeProvider();
    // Generation 1 of TeamLeader publishes a durable sessionId.
    provider.planNext({ sessionId: 'leader-session-42', publishReady: true });
    // Generation 2 (after `swarm it` refresh) resumes the exact same sessionId.
    provider.planNext({ continuity: 'resumed', publishReady: true });

    const fixture = await dispatcherFixture({ provider });
    // Expose a second configured runtime for discovery and add.
    fixture.config.agents['alt-model'] = {
      provider: 'builtin:controlled',
      config: {},
      description: 'Secondary runtime',
      tags: ['fast'],
    };

    // Mount the external Swarm plugin strictly via Dreamux's public ServerHost contract.
    const plugin = createSwarmPlugin();
    const apiEvents: SwarmEvent[] = [];
    const sub = (plugin.api as SwarmPluginApi).subscribe((ev) =>
      apiEvents.push(ev),
    );
    const dispatcherHook = new SyncHook<[typeof fixture.host]>(['dispatcher']);
    const host: ServerHost = {
      config: plugin.config?.read({
        stallCheckIntervalMs: 60_000,
        stallIdleThresholdMs: 120_000,
        stallCooldownMs: 300_000,
      }),
      logger: fixture.log,
      stateDir,
      hooks: Object.freeze({
        dispatcher:
          dispatcherHook as unknown as ServerHost['hooks']['dispatcher'],
        plugin: new HookMap(
          () => new SyncHook<[unknown]>(['api']),
        ) as unknown as ServerHost['hooks']['plugin'],
      }),
    };
    plugin.server?.(host);
    dispatcherHook.call(fixture.host);

    // 1. Create a real Team in the git repo (no `swarm it` yet -> ZERO swarm overhead!).
    const createCommand: TeamCreateCommand = {
      request_id: 'swarm-e2e-1',
      name_prefix: 'swarm-demo',
      intent: 'Ship swarm plugin',
      leader: {
        agent_runtime: 'controlled',
        prompt: 'Inspect the repository first.',
      },
      repo: { mode: 'reuse-cwd', path: repoDir },
    };
    const created = await fixture.teams.createFromRequest({
      requestId: createCommand.request_id,
      payloadHash: teamCreatePayloadHash(createCommand),
      command: createCommand,
      deliverCompletionToDispatcher: false,
    });

    const leaderGen1 = provider.runtimes[0]!;
    expect(findLeaseToken(leaderGen1.context.mcpServers, 'swarm')).toBeNull();
    expect(
      leaderGen1.context.skillSources.some((s) => s.name === 'swarm'),
    ).toBe(false);
    leaderGen1.submissions[0]!.complete('Repo inspected.');

    // 2. Inbound user turn with `swarm it` triggers dynamic refresh preserving session_id!
    const commands = new CoreCommands(
      teamCommands({ addressedDispatcher: () => fixture.host }),
    );
    const swarmTurn = await commands.invoke(
      {
        source: 'channel',
        dispatcher_id: fixture.host.id,
        channel_id: 'channel-test',
      },
      'team.submit',
      {
        team_name: created.team_name,
        text: 'Looks good, swarm it and parallelize the backend and frontend!',
      },
    );
    expect(swarmTurn).toMatchObject({ status: 'submitted' });
    expect(leaderGen1.stopCount).toBe(1);
    expect(provider.runtimes).toHaveLength(2);

    const leaderGen2 = provider.runtimes[1]!;
    expect(leaderGen2.context.identity.sessionId).toBe('leader-session-42');
    expect(
      leaderGen2.context.skillSources.some((s) => s.name === 'swarm'),
    ).toBe(true);
    const leaderSwarmToken = findLeaseToken(
      leaderGen2.context.mcpServers,
      'swarm',
    );
    expect(leaderSwarmToken).toBeTruthy();

    // Helper to invoke a tool via the real McpLeaseRegistry.
    const callTool = async (
      token: string,
      name: string,
      args: Record<string, unknown>,
    ) => {
      const res = await fixture.mcpLeases.invoke(token, {
        name,
        arguments: args,
      });
      return res;
    };

    // 3. Coordinator sets title, discovers runtimes, creates topic channel `#backend`, updates plan.
    const titleRes = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'title',
      title: 'Parallelize full-stack feature',
    });
    expect(titleRes).toEqual({
      ok: true,
      structured: { title: 'Parallelize full-stack feature' },
    });

    const teammateToken = findLeaseToken(
      leaderGen2.context.mcpServers,
      'teammate',
    )!;
    const runtimesRes = await callTool(teammateToken, 'get_capabilities', {});
    expect(runtimesRes).toMatchObject({
      ok: true,
      structured: {
        agent_runtimes: expect.arrayContaining([
          expect.objectContaining({ id: 'controlled' }),
          expect.objectContaining({ id: 'alt-model' }),
        ]),
      },
    });
    expect(
      await callTool(leaderSwarmToken!, 'swarm', {
        action: 'agent_runtimes',
      }),
    ).toMatchObject({ ok: false });
    expect(
      await callTool(leaderSwarmToken!, 'swarm', {
        action: 'add',
        name: 'invalid',
        brief: 'No runtime',
      }),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining('agent_runtime'),
    });

    const chRes = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'channel',
      channel_op: 'create',
      channel: 'backend',
      description: 'Backend API design',
    });
    expect(chRes.ok).toBe(true);

    const plan = {
      goal: { title: 'Deliver backend and frontend', line: 'Verify together' },
      tasks: { 'coder-1': 'Build REST API', 'coder-2': 'Build CLI client' },
      threads: [
        {
          id: 'api',
          title: 'Ship API and client',
          tasks: ['coder-1', 'coder-2'],
        },
      ],
    };
    const planRes = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'plan',
      ...plan,
    });
    expect(planRes).toMatchObject({
      ok: true,
      structured: { ...plan, version: 1, updatedAt: expect.any(Number) },
    });
    expect(
      await callTool(leaderSwarmToken!, 'swarm', { action: 'plan' }),
    ).toEqual(planRes);

    // 4. Spawn sharded workers with `workspace: 'share'` (real PR #524 managed git worktree!).
    const addRes = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'add',
      name: 'coder',
      brief: 'Implement assigned slice',
      agent_runtime: 'alt-model',
      workspace: 'share',
      channels: ['main', 'backend'],
      tasks: ['Build REST API', 'Build CLI client'],
    });
    expect(addRes.ok).toBe(true);
    const addedList = addRes.ok
      ? (
          addRes.structured as {
            added: Array<{
              alias: string;
              concrete_name: string;
              agent_runtime: string;
              workspace_path: string;
              branch: string | null;
            }>;
          }
        ).added
      : [];
    expect(addedList.map((a) => a.alias)).toEqual(['coder-1', 'coder-2']);
    expect(addedList.map((a) => a.agent_runtime)).toEqual([
      'alt-model',
      'alt-model',
    ]);
    // Both workers received isolated managed git worktrees distinct from repoDir!
    expect(addedList[0]!.workspace_path).not.toBe(repoDir);
    expect(addedList[1]!.workspace_path).not.toBe(addedList[0]!.workspace_path);
    expect(addedList[0]!.branch).toBeTruthy();
    expect(await exists(addedList[0]!.workspace_path)).toBe(true);

    // 5. Verify worker isolation: worker has ONLY 'swarm' MCP server (NO 'teammate' server).
    const coder1Runtime = provider.runtimes[2]!;
    const coder2Runtime = provider.runtimes[3]!;
    expect(coder1Runtime.context.mcpServers.map((s) => s.name)).toEqual([
      'swarm',
    ]);
    expect(coder2Runtime.context.mcpServers.map((s) => s.name)).toEqual([
      'swarm',
    ]);
    expect(
      coder1Runtime.context.skillSources.some(
        (skill) => skill.name === 'swarm',
      ),
    ).toBe(false);
    expect(coder1Runtime.context.systemPrompt?.append?.join(' ')).toContain(
      'Your `agent_runtime` is "alt-model"',
    );
    const coder1Token = findLeaseToken(
      coder1Runtime.context.mcpServers,
      'swarm',
    )!;
    const coder2Token = findLeaseToken(
      coder2Runtime.context.mcpServers,
      'swarm',
    )!;

    // Completing coder-1's turn does NOT push a #471 turn-end spam notification to leaderGen2!
    leaderGen2.submissions[0]!.complete('Dispatched workers.');
    const leaderInputsBefore = leaderGen2.inputs.length;
    coder1Runtime.submissions[0]!.complete('Finished API draft.');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(leaderGen2.inputs.length).toBe(leaderInputsBefore);

    // 6. Worker omits `channel` -> defaults to first non-main subscribed channel (`#backend`),
    //    and `@coordinator` wakes TeamLeader via AGY-formatted full-body doorbell!
    const postRes = await callTool(coder1Token, 'post_message', {
      text: '@coordinator API endpoints ready for review!',
    });
    expect(postRes.ok).toBe(true);
    if (postRes.ok) {
      expect((postRes.structured as { channel: string }).channel).toBe(
        'backend',
      );
      expect((postRes.structured as { woke: string[] }).woke).toEqual([
        'coordinator',
      ]);
    }
    expect(leaderGen2.inputs.length).toBe(leaderInputsBefore + 1);
    const backendSeq = postRes.ok
      ? (postRes.structured as { seq: number }).seq
      : 0;
    expect(leaderGen2.inputs.at(-1)).toMatch(
      new RegExp(
        `\\[swarm\\] #${backendSeq} \\(#backend\\) @coder-1 \\(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}\\)\\n@coordinator API endpoints ready for review!`,
      ),
    );
    expect(leaderGen2.inputs.at(-1)).not.toContain('read_board');
    leaderGen2.submissions.at(-1)!.complete('Reviewed.');

    // Verify full-body delivery advanced coordinator's read cursor automatically without calling read_board.
    const statusAfterDelivery = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'status',
    });
    expect(statusAfterDelivery.ok).toBe(true);
    if (statusAfterDelivery.ok) {
      const members = (
        statusAfterDelivery.structured as {
          members: Array<{
            name: string;
            role: string;
            read_seq: Record<string, number>;
          }>;
        }
      ).members;
      const coordRow = members.find((m) => m.name === 'coordinator');
      expect(coordRow?.role).toBe('coordinator');
      expect(coordRow?.read_seq['backend']).toBe(backendSeq);
    }

    // 7. Channels, cross-channel @mentions, read_board formats, and recursive helpers:
    //    Unsubscribe `coder-2` from `#backend`.
    const unsubRes = await callTool(coder2Token, 'swarm', {
      action: 'channel',
      channel_op: 'unsubscribe',
      channel: 'backend',
    });
    expect(unsubRes.ok).toBe(true);

    // Public `#main` channel cannot be unsubscribed.
    const unsubMain = await callTool(coder2Token, 'swarm', {
      action: 'channel',
      channel_op: 'unsubscribe',
      channel: 'main',
    });
    expect(unsubMain.ok).toBe(false);

    // Default `read_board` view for coder-2 (main only) omits `#backend`,
    // while explicit `seqs` and `channel: "*"` allow reading cross-channel posts!
    const coder2DefaultBoard = await callTool(coder2Token, 'read_board', {});
    expect(coder2DefaultBoard.ok).toBe(true);
    if (coder2DefaultBoard.ok) {
      const payload = coder2DefaultBoard.structured as {
        head: number;
        messages: Array<{ seq: number; agent: string; time: string }>;
      };
      expect(payload.head).toBe(backendSeq);
      expect(payload.messages.some((m) => m.seq === backendSeq)).toBe(false);
    }

    const coder2ReadSeqs = await callTool(coder2Token, 'read_board', {
      seqs: [backendSeq],
    });
    expect(coder2ReadSeqs.ok).toBe(true);
    if (coder2ReadSeqs.ok) {
      const payload = coder2ReadSeqs.structured as {
        messages: Array<{ seq: number; agent: string; channel: string }>;
      };
      expect(payload.messages).toHaveLength(1);
      expect(payload.messages[0]!.seq).toBe(backendSeq);
      expect(payload.messages[0]!.agent).toBe('coder-1');
      expect(payload.messages[0]!.channel).toBe('backend');
    }

    const coder2StarBoard = await callTool(coder2Token, 'read_board', {
      channel: '*',
    });
    expect(coder2StarBoard.ok).toBe(true);
    if (coder2StarBoard.ok) {
      const msgs = (
        coder2StarBoard.structured as { messages: Array<{ seq: number }> }
      ).messages;
      expect(msgs.some((m) => m.seq === backendSeq)).toBe(true);
    }

    // Mentions cross channels: mentioning `@coder-2` in `#backend` wakes coder-2!
    const coder2InputsBefore = coder2Runtime.inputs.length;
    const crossMention = await callTool(coder1Token, 'post_message', {
      channel: 'backend',
      text: '@coder-2 please match the schema in #2',
    });
    expect(crossMention.ok).toBe(true);
    if (crossMention.ok) {
      expect((crossMention.structured as { woke: string[] }).woke).toEqual([
        'coder-2',
      ]);
    }
    expect(coder2Runtime.inputs.length).toBe(coder2InputsBefore + 1);
    expect(coder2Runtime.inputs.at(-1)).toContain(
      'please match the schema in #2',
    );
    coder2Runtime.submissions.at(-1)!.complete('Schema noted.');

    expect(await callTool(coder2Token, 'read_board', {})).toMatchObject({
      ok: true,
      structured: {
        messages: expect.arrayContaining([
          expect.objectContaining({
            text: '@coder-2 please match the schema in #2',
            channel: 'backend',
          }),
        ]),
      },
    });

    expect(
      await callTool(coder1Token, 'post_message', {
        channel: 'backend',
        text: '@coder-2 Please review the final schema',
      }),
    ).toMatchObject({ ok: true, structured: { woke: ['coder-2'] } });
    expect(coder2Runtime.inputs.at(-1)).toContain(
      'Please review the final schema',
    );
    expect(coder2Runtime.inputs.at(-1)).not.toContain(
      'please match the schema in #2',
    );
    expect(coder2Runtime.inputs.at(-1)).not.toContain('read_board');
    coder2Runtime.submissions.at(-1)!.complete('Final schema reviewed.');

    const helperRes = await callTool(coder1Token, 'swarm', {
      action: 'add',
      name: 'lint',
      brief: 'Run linter checks',
      agent_runtime: 'alt-model',
    });
    expect(helperRes.ok).toBe(true);
    const helperRuntime = provider.runtimes[4]!;
    // Helper with `workspace: 'inherit'` runs inside coder-1's isolated worktree (I4)!
    expect(helperRuntime.context.cwd).toBe(addedList[0]!.workspace_path);
    helperRuntime.submissions[0]!.complete('Lint clean.');

    // coder-1 CANNOT kill sibling coder-2 (added by coordinator)!
    const forbiddenKill = await callTool(coder1Token, 'swarm', {
      action: 'kill',
      name: 'coder-2',
    });
    expect(forbiddenKill.ok).toBe(false);

    // Round 2 I4: Coordinator CANNOT kill coder-1 while its `inherit`
    // helper `lint` is still alive inside coder-1's `share` worktree!
    const killParentWhileBorrowed = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'kill',
      name: 'coder-1',
    });
    expect(killParentWhileBorrowed.ok).toBe(false);
    if (!killParentWhileBorrowed.ok) {
      expect(killParentWhileBorrowed.message).toContain('@lint');
    }

    // coder-1 CAN kill its own helper `lint`!
    const ownKill = await callTool(coder1Token, 'swarm', {
      action: 'kill',
      name: 'lint',
    });
    expect(ownKill).toEqual({
      ok: true,
      structured: {
        killed: ['lint'],
        worktrees: [
          {
            alias: 'lint',
            cleanupState: 'not-managed',
            path: addedList[0]!.workspace_path,
            branch: null,
          },
        ],
      },
    });
    coder2Runtime.submissions[0]!.complete('Client ready.');

    // Verify `swarm(action="status")` and `read_board(status=true)` AGY formats!
    const statusRes = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'status',
    });
    expect(statusRes.ok).toBe(true);
    if (statusRes.ok) {
      const payload = statusRes.structured as {
        head: number;
        plan: { goal: SwarmPlanGoal | null };
        members: Array<{
          name: string;
          role: string;
          last_read_seq: number;
          last_post_seq: number | null;
          last_post_time: string | null;
        }>;
      };
      expect(payload.head).toBeGreaterThan(0);
      expect(payload.plan.goal).toEqual(plan.goal);
      const coord = payload.members.find((m) => m.name === 'coordinator');
      expect(coord?.role).toBe('coordinator');
      const c1 = payload.members.find((m) => m.name === 'coder-1');
      expect(c1?.role).toBe('worker');
      expect(c1?.last_post_seq).not.toBeNull();
      expect(c1?.last_post_time).toMatch(
        /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
      );
    }

    const statusTableRes = await callTool(leaderSwarmToken!, 'read_board', {
      status: true,
    });
    expect(statusTableRes.ok).toBe(true);
    if (statusTableRes.ok) {
      expect(statusTableRes.text).toContain('head: #');
      expect(statusTableRes.text).toContain(
        '| member | state | read | last post | channels |',
      );
      expect(statusTableRes.text).toContain('| coordinator |');
      expect(statusTableRes.text).toContain('| coder-1 |');
    }

    // Verify I8: read-only Plugin API emits frozen snapshots (mutations fail / cannot corrupt store).
    expect(apiEvents.some((e) => e.kind === 'board.posted')).toBe(true);
    expect(apiEvents.some((e) => e.kind === 'member.updated')).toBe(true);
    expect(apiEvents.some((e) => e.kind === 'plan.updated')).toBe(true);
    const firstBoardEvent = apiEvents.find((e) => e.kind === 'board.posted')!;
    expect(Object.isFrozen(firstBoardEvent)).toBe(true);
    expect(Object.isFrozen(firstBoardEvent.entry)).toBe(true);
    sub.unsubscribe();

    const dirtyCheckout = addedList[1]!;
    const draftPath = join(dirtyCheckout.workspace_path, 'draft.txt');
    await writeFile(draftPath, 'Uncommitted work');
    const killDirty = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'kill',
      name: dirtyCheckout.alias,
    });
    expect(killDirty).toEqual({
      ok: true,
      structured: {
        killed: [dirtyCheckout.alias],
        worktrees: [
          {
            alias: dirtyCheckout.alias,
            path: dirtyCheckout.workspace_path,
            branch: dirtyCheckout.branch,
            cleanupState: 'retained-dirty',
          },
        ],
      },
    });
    expect(await readFile(draftPath, 'utf8')).toBe('Uncommitted work');

    await expect(
      fixture.teams.dissolve(created.team_name, {
        note: 'Keep dirty work',
        force: false,
      }),
    ).rejects.toMatchObject({ code: 'TEAM_DISSOLVE_BLOCKED' });
    expect(await readFile(draftPath, 'utf8')).toBe('Uncommitted work');

    // 9. Dissolving the Team stops everything and cleans up ALL `workspace: 'share'` managed worktrees!
    const dissolve = await fixture.teams.dissolve(created.team_name, {
      note: 'Swarm finished',
      force: true,
    });
    expect(dissolve.accepted).toBe(true);
    // Wait for async dissolve worktree reclamation across EVERY member checkout
    // before `afterEach` removes the temp workspace (prevents Windows EBUSY).
    const managedPaths = [
      addedList[0]!.workspace_path,
      addedList[1]!.workspace_path,
    ];
    for (let i = 0; i < 100; i += 1) {
      const remaining = await Promise.all(managedPaths.map((p) => exists(p)));
      if (remaining.every((present) => !present)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    for (const p of managedPaths) {
      expect(await exists(p)).toBe(false);
    }
  }, 20_000);

  it('keeps accepted Swarm launch options when the first activation turn is interrupted during runtime teardown', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-interrupt-'));
    tempDirs.push(stateDir);
    const stopBarrier = deferred<void>();
    const provider = new ControlledRuntimeProvider();
    provider.planNext({
      publishReady: true,
      sessionId: 'leader-swarm-interrupt',
      stopBarrier: stopBarrier.promise,
    });
    provider.planNext({ continuity: 'resumed', publishReady: true });
    const fixture = await dispatcherFixture({ provider });
    fixture.releases.push(() => stopBarrier.resolve());
    mountSwarm(fixture.host, fixture.log, stateDir, {
      stallCheckIntervalMs: 60_000,
    });
    await fixture.host.start();

    const created = await fixture.teams.createFromRequest(
      teamRequest('interrupt-swarm', 'Initial turn'),
    );
    const leader = provider.runtimes[0]!;
    expect(findLeaseToken(leader.context.mcpServers, 'swarm')).toBeNull();
    leader.submissions[0]!.complete('Ready');

    const submit = (text: string) =>
      fixture.teams.submitToLeader(created.team_name, {
        origin: 'channel',
        source: 'channel',
        text,
        deliverCompletionToDispatcher: false,
      });
    const canceled = submit('First request to swarm it');
    await leader.stopStarted.promise;
    const interrupted = fixture.teams.interruptLeader(created.team_name);
    stopBarrier.resolve();
    await interrupted;
    await expect(canceled).resolves.toEqual({ status: 'stopped' });
    expect(provider.runtimes).toHaveLength(1);
    expect(leader.inputs).toHaveLength(1);

    await expect(submit('Check current tools')).resolves.toMatchObject({
      status: 'submitted',
    });
    const resumed = provider.runtimes[1]!;
    expect(resumed.context.identity.sessionId).toBe('leader-swarm-interrupt');
    expect(
      resumed.context.skillSources.some((skill) => skill.name === 'swarm'),
    ).toBe(true);
    const token = findLeaseToken(resumed.context.mcpServers, 'swarm')!;
    expect(
      await fixture.mcpLeases.invoke(token, {
        name: 'swarm',
        arguments: { action: 'status' },
      }),
    ).toMatchObject({ ok: true, structured: { active: true } });
    resumed.submissions[0]!.complete('Tools ready');

    await expect(submit('Second request to swarm it')).resolves.toMatchObject({
      status: 'submitted',
    });
    expect(provider.runtimes).toHaveLength(2);
    expect(resumed.inputs).toEqual([
      expect.stringContaining('Check current tools'),
      expect.stringContaining('Second request to swarm it'),
    ]);
    resumed.submissions[1]!.complete('Ready to swarm');
  });

  it('ignores activation from member MCP, Team cron, and plugin input, and accepts Dispatcher create and send', async () => {
    const fixture = await dispatcherFixture();
    const stateDir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-origin-'));
    tempDirs.push(stateDir);
    mountSwarm(fixture.host, fixture.log, stateDir, {
      stallCheckIntervalMs: 60_000,
    });
    await fixture.host.start();

    const created = await fixture.teams.createFromRequest(
      teamRequest('origin-check', 'Initial turn'),
    );
    const leader = fixture.provider.runtimes[0]!;
    leader.submissions[0]!.complete('Ready');
    const team = await fixture.teams.open(created.team_name);
    const stateFile = join(stateDir, fixture.host.id, team.id, 'swarm.json');
    const assertInactive = async (input: string) => {
      expect(leader.inputs.at(-1)).toContain(input);
      expect(leader.stopCount).toBe(0);
      expect(findLeaseToken(leader.context.mcpServers, 'swarm')).toBeNull();
      expect(await exists(stateFile)).toBe(false);
      leader.submissions.at(-1)!.complete('Understood');
    };

    await team.members.spawn({
      namePrefix: 'member',
      intent: 'Peer test',
      prompt: 'Ready',
    });
    const member = fixture.provider.runtimes[1]!;
    const memberToken = findLeaseToken(member.context.mcpServers, 'teammate')!;
    const peerPrompt = 'The member asks to swarm it';
    expect(
      await fixture.mcpLeases.invoke(memberToken, {
        name: 'send',
        arguments: { name: created.leader_name, prompt: peerPrompt },
      }),
    ).toMatchObject({ ok: true });
    await assertInactive(peerPrompt);

    const pluginPrompt = 'Another plugin asks to swarm it';
    expect(await team.submitLeader({ text: pluginPrompt })).toMatchObject({
      status: 'submitted',
    });
    await assertInactive(pluginPrompt);

    const cronPrompt = 'A scheduled job asks to swarm it';
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const job = await team.scheduler.create({
        cron: '* * * * *',
        tz: 'UTC',
        recurring: false,
        prompt: cronPrompt,
      });
      await vi.advanceTimersByTimeAsync(job.next_run_at! - Date.now());
      await vi.waitFor(() =>
        expect(leader.inputs.at(-1)).toContain(cronPrompt),
      );
    } finally {
      vi.useRealTimers();
    }
    await assertInactive(cronPrompt);

    const sent = await createTeamMcpDelegate({ teams: fixture.teams }).call({
      name: 'send',
      arguments: {
        team_name: created.team_name,
        prompt: 'Dispatcher asks to swarm it',
      },
    });
    expect(sent).toMatchObject({ ok: true });
    const refreshed = fixture.provider.runtimes[2]!;
    expect(findLeaseToken(refreshed.context.mcpServers, 'swarm')).toBeTruthy();
    refreshed.submissions[0]!.complete('Swarm enabled');

    await fixture.teams.createFromRequest(
      teamRequest('create-active', 'Start this Team and swarm it'),
    );
    const createdActive = fixture.provider.runtimes[3]!;
    expect(
      findLeaseToken(createdActive.context.mcpServers, 'swarm'),
    ).toBeTruthy();
    createdActive.submissions[0]!.complete('Swarm enabled at creation');
  });

  it('restores Swarm on a fresh Dispatcher start and the watchdog wakes a stopped worker', async () => {
    const fixture = await dispatcherFixture();
    const stateDir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-restart-'));
    tempDirs.push(stateDir);
    mountSwarm(fixture.host, fixture.log, stateDir, {
      stallCheckIntervalMs: 60_000,
    });
    await fixture.host.start();
    const created = await fixture.teams.createFromRequest(
      teamRequest('restart-swarm', 'Please swarm it'),
    );
    const leader = fixture.provider.runtimes[0]!;
    const swarmToken = findLeaseToken(leader.context.mcpServers, 'swarm')!;
    expect(
      await fixture.mcpLeases.invoke(swarmToken, {
        name: 'swarm',
        arguments: {
          action: 'add',
          name: 'worker',
          brief: 'Report your findings',
          agent_runtime: 'controlled',
        },
      }),
    ).toMatchObject({ ok: true });
    const worker = fixture.provider.runtimes[1]!;
    worker.submissions[0]!.complete('Parked until asked for my report');
    leader.submissions[0]!.complete('Assigned');
    await fixture.host.close();
    expect(worker.stopCount).toBe(1);
    const restored = fixture.build();
    const origins: string[] = [];
    restored.host.hooks.team.tap('observe-origin', (_team, event) =>
      origins.push(event.origin),
    );
    const events = mountSwarm(restored.host, fixture.log, stateDir, {
      stallCheckIntervalMs: 10,
      stallIdleThresholdMs: 10,
      stallCooldownMs: 60_000,
    });
    await restored.host.start();
    expect(origins).toEqual(['rebuild']);

    await vi.waitFor(() => {
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'board.posted',
            entry: expect.objectContaining({
              kind: 'stall',
              mentions: ['worker'],
            }),
          }),
        ]),
      );
      expect(fixture.provider.runtimes[2]?.inputs[0]).toContain(
        '[stall] @worker',
      );
    });
    const reopenedWorker = fixture.provider.runtimes[2]!;
    expect(
      findLeaseToken(reopenedWorker.context.mcpServers, 'swarm'),
    ).toBeTruthy();
    reopenedWorker.submissions[0]!.complete('Alert seen');

    expect(
      await restored.teams.submitToLeader(created.team_name, {
        source: 'task',
        text: 'Check the restored roster',
        deliverCompletionToDispatcher: false,
      }),
    ).toMatchObject({ status: 'submitted' });
    const restoredLeader = fixture.provider.runtimes[3]!;
    expect(
      restoredLeader.context.skillSources.some(
        (skill) => skill.name === 'swarm',
      ),
    ).toBe(true);
    const restoredToken = findLeaseToken(
      restoredLeader.context.mcpServers,
      'swarm',
    )!;
    expect(
      await fixture.mcpLeases.invoke(restoredToken, {
        name: 'post_message',
        arguments: { text: '@worker Send your report' },
      }),
    ).toMatchObject({ ok: true, structured: { woke: ['worker'] } });
    expect(reopenedWorker.inputs.at(-1)).toContain('@worker Send your report');
    reopenedWorker.submissions.at(-1)!.complete('Report sent');
    restoredLeader.submissions[0]!.complete('Roster checked');
  });

  it('fails closed on worker isolation AND rejects add loudly when another plugin collides on MCP name "swarm" (Round 2 B3 + Round 3 I1)', async () => {
    const repoDir = await createGitRepo();
    const stateDir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-b3-'));
    tempDirs.push(stateDir);

    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'leader-b3', publishReady: true });
    provider.planNext({ continuity: 'resumed', publishReady: true });

    const fixture = await dispatcherFixture({ provider });

    // An earlier unrelated plugin claims MCP server name 'swarm' on teammateLaunch!
    fixture.host.hooks.teammateLaunch.tapPromise(
      'conflicting-plugin',
      async (draft) => {
        draft.mcpServers.push({
          name: 'swarm',
          tools: [
            {
              descriptor: {
                name: 'noop',
                title: 'Noop',
                description: 'Colliding server',
                inputSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {},
                },
              },
              execute: async () => ({ ok: true, value: {} }),
            },
          ],
        });
      },
    );

    const plugin = createSwarmPlugin();
    const dispatcherHook = new SyncHook<[typeof fixture.host]>(['dispatcher']);
    const host: ServerHost = {
      config: plugin.config?.read(undefined),
      logger: fixture.log,
      stateDir,
      hooks: Object.freeze({
        dispatcher:
          dispatcherHook as unknown as ServerHost['hooks']['dispatcher'],
        plugin: new HookMap(
          () => new SyncHook<[unknown]>(['api']),
        ) as unknown as ServerHost['hooks']['plugin'],
      }),
    };
    plugin.server?.(host);
    dispatcherHook.call(fixture.host);

    const createCommand: TeamCreateCommand = {
      request_id: 'swarm-b3-1',
      name_prefix: 'swarm-b3',
      intent: 'Verify fail-closed isolation',
      leader: { agent_runtime: 'controlled', prompt: 'Ready' },
      repo: { mode: 'reuse-cwd', path: repoDir },
    };
    const created = await fixture.teams.createFromRequest({
      requestId: createCommand.request_id,
      payloadHash: teamCreatePayloadHash(createCommand),
      command: createCommand,
      deliverCompletionToDispatcher: false,
    });
    provider.runtimes[0]!.submissions[0]!.complete('ready');

    await fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'swarm it',
      deliverCompletionToDispatcher: false,
    });
    const leaderGen2 = provider.runtimes[1]!;
    const leaderSwarmToken = findLeaseToken(
      leaderGen2.context.mcpServers,
      'swarm',
    )!;
    expect(leaderSwarmToken).toBeTruthy();

    const addRes = await fixture.mcpLeases.invoke(leaderSwarmToken, {
      name: 'swarm',
      arguments: {
        action: 'add',
        name: 'worker',
        brief: 'Isolated work',
        agent_runtime: 'controlled',
      },
    });
    // Round 3 I1: add MUST fail loudly and close the unusable worker instead of
    // returning ok when Swarm's own MCP tools were rejected by a name collision.
    expect(addRes.ok).toBe(false);
    if (!addRes.ok) {
      expect(addRes.message).toMatch(/Swarm MCP tools were not accepted/);
    }

    // Round 2 B3: Even while launching before rejection, the independent
    // `swarm-isolation` tap STILL suppressed the default `teammate` channel!
    const workerRt = provider.runtimes[2]!;
    expect(workerRt.context.mcpServers.map((s) => s.name)).not.toContain(
      'teammate',
    );
    expect(workerRt.stopCount).toBe(1);
    leaderGen2.submissions[0]!.complete('spawned');
  });

  it('does not inject Swarm instructions or start watchdog when another plugin collides on leader MCP name "swarm"', async () => {
    const repoDir = await createGitRepo();
    const stateDir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-leader-col-'));
    tempDirs.push(stateDir);

    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'leader-col', publishReady: true });
    provider.planNext({ continuity: 'resumed', publishReady: true });

    const fixture = await dispatcherFixture({ provider });

    // An earlier plugin claims MCP server name 'swarm' on leaderLaunch!
    fixture.host.hooks.team.tap('conflicting-leader-plugin', (team) => {
      team.hooks.leaderLaunch.tapPromise(
        'conflicting-leader-plugin',
        async (draft) => {
          draft.mcpServers.push({
            name: 'swarm',
            tools: [
              {
                descriptor: {
                  name: 'noop',
                  title: 'Noop',
                  description: 'Colliding leader server',
                  inputSchema: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {},
                  },
                },
                execute: async () => ({
                  ok: true,
                  value: { owner: 'conflicting-leader-plugin' },
                }),
              },
            ],
          });
        },
      );
    });

    const plugin = createSwarmPlugin();
    const dispatcherHook = new SyncHook<[typeof fixture.host]>(['dispatcher']);
    const host: ServerHost = {
      config: plugin.config?.read(undefined),
      logger: fixture.log,
      stateDir,
      hooks: Object.freeze({
        dispatcher:
          dispatcherHook as unknown as ServerHost['hooks']['dispatcher'],
        plugin: new HookMap(
          () => new SyncHook<[unknown]>(['api']),
        ) as unknown as ServerHost['hooks']['plugin'],
      }),
    };
    plugin.server?.(host);
    dispatcherHook.call(fixture.host);

    const createCommand: TeamCreateCommand = {
      request_id: 'swarm-leader-col-1',
      name_prefix: 'swarm-leader-col',
      intent: 'Verify leader MCP collision leaves instructions clean',
      leader: { agent_runtime: 'controlled', prompt: 'Ready' },
      repo: { mode: 'reuse-cwd', path: repoDir },
    };
    const created = await fixture.teams.createFromRequest({
      requestId: createCommand.request_id,
      payloadHash: teamCreatePayloadHash(createCommand),
      command: createCommand,
      deliverCompletionToDispatcher: false,
    });
    provider.runtimes[0]!.submissions[0]!.complete('ready');

    const res = await fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'swarm it please',
      deliverCompletionToDispatcher: false,
    });
    expect(res.status).toBe('submitted');

    const leaderGen2 = provider.runtimes[1]!;
    // Swarm's leaderLaunch draft was rejected on MCP name collision:
    // neither skill nor Swarm instructions were injected into launch or input reminder.
    expect(
      leaderGen2.context.skillSources.some((s) => s.name === 'swarm'),
    ).toBe(false);
    const leaderSystemText = [
      leaderGen2.context.systemPrompt?.replace ?? '',
      ...(leaderGen2.context.systemPrompt?.append ?? []),
    ].join('\n');
    expect(leaderSystemText).not.toContain('You are the Swarm coordinator');
    expect(leaderGen2.inputs[0]).not.toContain('Dreamux Swarm mode is active');
    expect(leaderGen2.inputs[0]).not.toContain('You are the Swarm coordinator');

    // The colliding plugin owns the `'swarm'` MCP server, not Dreamux Swarm.
    const collidingToken = findLeaseToken(
      leaderGen2.context.mcpServers,
      'swarm',
    )!;
    expect(collidingToken).toBeTruthy();
    const noopRes = await fixture.mcpLeases.invoke(collidingToken, {
      name: 'noop',
      arguments: {},
    });
    expect(noopRes).toEqual({
      ok: true,
      structured: { owner: 'conflicting-leader-plugin' },
    });
    const swarmToolRes = await fixture.mcpLeases.invoke(collidingToken, {
      name: 'swarm',
      arguments: { action: 'status' },
    });
    expect(swarmToolRes.ok).toBe(false);
    leaderGen2.submissions[0]!.complete('done');
  });

  it('stops a borrower before removing its owner worktree during a numbered-group kill', async () => {
    const repoDir = await createGitRepo();
    const stateDir = await mkdtemp(
      join(tmpdir(), 'dreamux-swarm-group-close-'),
    );
    tempDirs.push(stateDir);
    const fixture = await dispatcherFixture();
    const borrowerStop = deferred<void>();
    fixture.releases.push(() => borrowerStop.resolve());
    mountSwarm(fixture.host, fixture.log, stateDir, {
      stallCheckIntervalMs: 60_000,
    });

    const request = teamRequest('share-group-close', 'Please swarm it');
    const command: TeamCreateCommand = {
      ...request.command,
      repo: { mode: 'reuse-cwd', path: repoDir },
    };
    await fixture.teams.createFromRequest({
      ...request,
      command,
      payloadHash: teamCreatePayloadHash(command),
    });
    const swarmTool = (
      runtime: (typeof fixture.provider.runtimes)[number],
      args: Record<string, unknown>,
    ) =>
      fixture.mcpLeases.invoke(
        findLeaseToken(runtime.context.mcpServers, 'swarm')!,
        {
          name: 'swarm',
          arguments: args,
        },
      );

    const leader = fixture.provider.runtimes[0]!;
    expect(
      await swarmTool(leader, {
        action: 'add',
        name: 'report-1',
        brief: 'Own the shared workspace',
        agent_runtime: 'controlled',
        workspace: 'share',
      }),
    ).toMatchObject({ ok: true });
    const owner = fixture.provider.runtimes[1]!;
    const checkout = owner.context.cwd;
    expect(checkout).not.toBe(repoDir);
    fixture.provider.planNext({ stopBarrier: borrowerStop.promise });
    expect(
      await swarmTool(owner, {
        action: 'add',
        name: 'report-2',
        brief: 'Borrow the shared workspace',
        agent_runtime: 'controlled',
        workspace: 'inherit',
      }),
    ).toMatchObject({ ok: true });
    const borrower = fixture.provider.runtimes[2]!;
    expect(borrower.context.cwd).toBe(checkout);

    const close = swarmTool(leader, { action: 'kill', name: 'report' });
    try {
      await borrower.stopStarted.promise;
      expect(owner.stopCount).toBe(0);
      expect(await exists(checkout)).toBe(true);
    } finally {
      borrowerStop.resolve();
      await close;
    }
    expect(await close).toMatchObject({
      ok: true,
      structured: {
        killed: ['report-2', 'report-1'],
        worktrees: [
          { alias: 'report-2', cleanupState: 'not-managed' },
          { alias: 'report-1', cleanupState: 'deleted', path: checkout },
        ],
      },
    });
    expect(await exists(checkout)).toBe(false);
    leader.submissions[0]!.complete('Group closed');
  });

  it('cleans up nested share worktrees cleanly even when parent share worker is killed before child', async () => {
    const repoDir = await createGitRepo();
    const stateDir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-nested-wt-'));
    tempDirs.push(stateDir);

    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'leader-nested', publishReady: true });
    provider.planNext({ continuity: 'resumed', publishReady: true });

    const fixture = await dispatcherFixture({ provider });
    const plugin = createSwarmPlugin();
    const dispatcherHook = new SyncHook<[typeof fixture.host]>(['dispatcher']);
    const host: ServerHost = {
      config: plugin.config?.read(undefined),
      logger: fixture.log,
      stateDir,
      hooks: Object.freeze({
        dispatcher:
          dispatcherHook as unknown as ServerHost['hooks']['dispatcher'],
        plugin: new HookMap(
          () => new SyncHook<[unknown]>(['api']),
        ) as unknown as ServerHost['hooks']['plugin'],
      }),
    };
    plugin.server?.(host);
    dispatcherHook.call(fixture.host);

    const createCommand: TeamCreateCommand = {
      request_id: 'swarm-nested-1',
      name_prefix: 'swarm-nested',
      intent: 'Verify nested share worktree cleanup',
      leader: { agent_runtime: 'controlled', prompt: 'Ready' },
      repo: { mode: 'reuse-cwd', path: repoDir },
    };
    const created = await fixture.teams.createFromRequest({
      requestId: createCommand.request_id,
      payloadHash: teamCreatePayloadHash(createCommand),
      command: createCommand,
      deliverCompletionToDispatcher: false,
    });
    provider.runtimes[0]!.submissions[0]!.complete('ready');

    await fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'swarm it',
      deliverCompletionToDispatcher: false,
    });
    const leaderGen2 = provider.runtimes[1]!;
    const leaderToken = findLeaseToken(leaderGen2.context.mcpServers, 'swarm')!;

    // 1. Coordinator spawns `coder-1` with `workspace: 'share'`.
    const addCoder = await fixture.mcpLeases.invoke(leaderToken, {
      name: 'swarm',
      arguments: {
        action: 'add',
        name: 'coder-1',
        brief: 'Parent share worker',
        agent_runtime: 'controlled',
        workspace: 'share',
      },
    });
    expect(addCoder.ok).toBe(true);
    const coder1Path = addCoder.ok
      ? (
          addCoder.structured as {
            added: Array<{ workspace_path: string }>;
          }
        ).added[0]!.workspace_path
      : '';
    expect(coder1Path).not.toBe(repoDir);
    expect(await exists(coder1Path)).toBe(true);

    const coder1Runtime = provider.runtimes[2]!;
    const coder1Token = findLeaseToken(
      coder1Runtime.context.mcpServers,
      'swarm',
    )!;

    // 2. `coder-1` spawns helper `sub` ALSO with `workspace: 'share'` (nested linked worktree).
    const addSub = await fixture.mcpLeases.invoke(coder1Token, {
      name: 'swarm',
      arguments: {
        action: 'add',
        name: 'sub',
        brief: 'Nested share helper',
        agent_runtime: 'controlled',
        workspace: 'share',
      },
    });
    expect(addSub.ok).toBe(true);
    const subPath = addSub.ok
      ? (
          addSub.structured as {
            added: Array<{ workspace_path: string }>;
          }
        ).added[0]!.workspace_path
      : '';
    expect(subPath).not.toBe(repoDir);
    expect(subPath).not.toBe(coder1Path);
    expect(await exists(subPath)).toBe(true);

    const subRuntime = provider.runtimes[3]!;
    coder1Runtime.submissions[0]!.complete('parent done');
    subRuntime.submissions[0]!.complete('child done');
    leaderGen2.submissions[0]!.complete('dispatched');

    // 3. Coordinator kills `coder-1` FIRST -> deletes parent worktree cleanly.
    const killCoder = await fixture.mcpLeases.invoke(leaderToken, {
      name: 'swarm',
      arguments: { action: 'kill', name: 'coder-1' },
    });
    expect(killCoder).toEqual({
      ok: true,
      structured: {
        killed: ['coder-1'],
        worktrees: [
          {
            alias: 'coder-1',
            path: coder1Path,
            branch: expect.any(String),
            cleanupState: 'deleted',
          },
        ],
      },
    });
    expect(await exists(coder1Path)).toBe(false);
    expect(await exists(subPath)).toBe(true);

    // 4. Coordinator kills `sub` AFTER `coder-1`'s checkout is already deleted ->
    // `sub`'s managed worktree must still be deleted cleanly (no retained-error).
    const killSub = await fixture.mcpLeases.invoke(leaderToken, {
      name: 'swarm',
      arguments: { action: 'kill', name: 'sub' },
    });
    expect(killSub).toEqual({
      ok: true,
      structured: {
        killed: ['sub'],
        worktrees: [
          {
            alias: 'sub',
            path: subPath,
            branch: expect.any(String),
            cleanupState: 'deleted',
          },
        ],
      },
    });
    expect(await exists(subPath)).toBe(false);

    const dissolve = await fixture.teams.dissolve(created.team_name, {
      note: 'Nested share test finished',
      force: true,
    });
    expect(dissolve.accepted).toBe(true);
  }, 20_000);

  it('does not pass sourceId on Swarm doorbells or evict Core AdmissionLedger keys', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-ledger-'));
    tempDirs.push(stateDir);
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'leader-ledger', publishReady: true });
    const fixture = await dispatcherFixture({ provider });
    mountSwarm(fixture.host, fixture.log, stateDir, {
      stallCheckIntervalMs: 60_000,
    });
    await fixture.host.start();

    const created = await fixture.teams.createFromRequest(
      teamRequest('ledger-clean', 'Please swarm it'),
    );
    const leader = provider.runtimes[0]!;
    const leaderToken = findLeaseToken(leader.context.mcpServers, 'swarm')!;
    leader.submissions[0]!.complete('Swarm ready');

    // Commit a Channel dedupe key in Core's Dispatcher-wide AdmissionLedger.
    await expect(
      fixture.teams.submitToLeader(created.team_name, {
        origin: 'channel',
        source: 'channel',
        sourceId: 'feishu-msg-sentinel',
        text: 'Channel message with dedupe key',
        deliverCompletionToDispatcher: false,
      }),
    ).resolves.toMatchObject({ status: 'submitted' });
    leader.submissions[1]!.complete('Ack');

    // Add a worker and exchange doorbells in both directions while spying on AdmissionLedger.admit.
    const addRes = await fixture.mcpLeases.invoke(leaderToken, {
      name: 'swarm',
      arguments: {
        action: 'add',
        name: 'worker',
        brief: 'Help with check',
        agent_runtime: 'controlled',
      },
    });
    expect(addRes.ok).toBe(true);
    const worker = provider.runtimes[1]!;
    const workerToken = findLeaseToken(worker.context.mcpServers, 'swarm')!;
    worker.submissions[0]!.complete('Ready');

    const admitSpy = vi.spyOn(AdmissionLedger.prototype, 'admit');
    try {
      const toWorker = await fixture.mcpLeases.invoke(leaderToken, {
        name: 'post_message',
        arguments: { text: '@worker please inspect' },
      });
      expect(toWorker).toMatchObject({
        ok: true,
        structured: { woke: ['worker'] },
      });
      worker.submissions[1]!.complete('Done');

      const toLeader = await fixture.mcpLeases.invoke(workerToken, {
        name: 'post_message',
        arguments: { text: '@coordinator [done] inspected' },
      });
      expect(toLeader).toMatchObject({
        ok: true,
        structured: { woke: ['coordinator'] },
      });
      leader.submissions[2]!.complete('Reviewed');

      // Every Swarm doorbell call into Core's AdmissionLedger MUST omit sourceId.
      expect(admitSpy).toHaveBeenCalledTimes(2);
      for (const [, sourceId] of admitSpy.mock.calls) {
        expect(sourceId).toBeUndefined();
      }
    } finally {
      admitSpy.mockRestore();
    }

    // The earlier Channel dedupe key remains committed in Core's ledger.
    await expect(
      fixture.teams.submitToLeader(created.team_name, {
        origin: 'channel',
        source: 'channel',
        sourceId: 'feishu-msg-sentinel',
        text: 'Channel message with dedupe key',
        deliverCompletionToDispatcher: false,
      }),
    ).resolves.toEqual({ status: 'duplicate' });
  });

  it('loads @excitedjs/dreamux-plugin-swarm via loadPlugins, readPluginConfigs, startPlugins, and pluginDoctorChecks', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'leader-loader', publishReady: true });
    const fixture = await dispatcherFixture({ provider });

    const loaded = await loadPlugins({
      registry: new ProviderRegistry(),
      entries: [
        {
          ref: 'npm:@excitedjs/dreamux-plugin-swarm',
          config: { stallCheckIntervalMs: 60_000 },
        },
      ],
      logger: fixture.log,
    });
    readPluginConfigs(loaded, 'test-config.json');

    // Doctor reports the loaded swarm plugin as healthy and tapping dispatcher.
    const doctorChecks = pluginDoctorChecks(loaded, fixture.log);
    expect(doctorChecks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'plugin swarm',
          ok: true,
          detail: expect.stringContaining(
            'npm:@excitedjs/dreamux-plugin-swarm',
          ),
        }),
      ]),
    );
    const swarmDoctorRow = doctorChecks.find((c) => c.name === 'plugin swarm')!;
    expect(swarmDoctorRow.detail).toContain('taps: dispatcher');

    // Consumer plugin receives DreamuxPluginApis['swarm'] through real startPlugins publication.
    const receivedEvents: SwarmEvent[] = [];
    let receivedApi: SwarmPluginApi | null = null;
    const consumerPlugin: DreamuxPlugin = {
      name: 'swarm-observer',
      server(host) {
        host.hooks.plugin.for('swarm').tap('swarm-observer', (api) => {
          receivedApi = api;
          api.subscribe((event) => {
            receivedEvents.push(event);
          });
        });
      },
    };
    const withConsumer: LoadedPlugin[] = [
      ...loaded,
      {
        name: 'swarm-observer',
        source: 'test-consumer',
        plugin: consumerPlugin,
        entry: null,
        config: undefined,
        providers: [],
      },
    ];
    const started = startPlugins(withConsumer, fixture.log);
    expect(receivedApi).not.toBeNull();
    expect(started.tapOwners().dispatcher).toContain('swarm');
    expect(started.tapOwners().plugin['swarm']).toEqual(['swarm-observer']);

    started.hooks.dispatcher.call(fixture.host);
    await fixture.host.start();

    const created = await fixture.teams.createFromRequest(
      teamRequest('loader-e2e', 'Please swarm it'),
    );
    const leader = provider.runtimes[0]!;
    const leaderToken = findLeaseToken(leader.context.mcpServers, 'swarm')!;
    expect(leaderToken).toBeTruthy();

    // Durable state lives under Core's pluginStateDir('swarm')/<dispatcherId>/<teamId>/.
    const persistedPath = join(
      pluginStateDir('swarm'),
      fixture.host.id,
      created.team_name,
      'swarm.json',
    );
    const persisted = JSON.parse(await readFile(persistedPath, 'utf8')) as {
      active: boolean;
    };
    expect(persisted.active).toBe(true);

    const post = await fixture.mcpLeases.invoke(leaderToken, {
      name: 'post_message',
      arguments: { text: 'Board smoke check via real loader' },
    });
    expect(post.ok).toBe(true);
    expect(receivedEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'board.posted',
          dispatcherId: fixture.host.id,
          teamId: created.team_name,
        }),
      ]),
    );
    leader.submissions[0]!.complete('Loader E2E complete');
  });

  it('does not loop-recycle Swarm when a required skill root becomes unreadable (#2) and leaves locked Workflow TeamMates untouched (#3)', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-unreadable-'));
    const extraSkillRoot = await mkdtemp(
      join(tmpdir(), 'dreamux-swarm-extra-skill-'),
    );
    tempDirs.push(stateDir, extraSkillRoot);
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'leader-unreadable', publishReady: true });
    provider.planNext({ continuity: 'resumed', publishReady: true });
    const fixture = await dispatcherFixture({ provider });
    mountSwarm(fixture.host, fixture.log, stateDir, {
      stallCheckIntervalMs: 60_000,
    });
    await fixture.host.start();

    const base = teamRequest('unreadable-skill-root', 'Initial turn');
    const command: TeamCreateCommand = {
      ...base.command,
      leader: {
        ...base.command.leader,
        skill_sources: [
          { name: 'custom-admin', path: extraSkillRoot, source: 'admin' },
        ],
      },
    };
    const created = await fixture.teams.createFromRequest({
      ...base,
      command,
      payloadHash: teamCreatePayloadHash(command),
    });
    const leaderGen1 = provider.runtimes[0]!;
    leaderGen1.submissions[0]!.complete('Ready');

    // Remove the admin required skill root before activating Swarm so
    // composeTeamLeaderLaunchDraft degrades plugin skillSources while still
    // merging Swarm MCP + instructions and invoking onAccepted.
    await rm(extraSkillRoot, { recursive: true, force: true });

    await expect(
      fixture.teams.submitToLeader(created.team_name, {
        origin: 'channel',
        source: 'channel',
        text: 'Please swarm it',
        deliverCompletionToDispatcher: false,
      }),
    ).resolves.toMatchObject({ status: 'submitted' });
    expect(provider.runtimes).toHaveLength(2);
    const leaderGen2 = provider.runtimes[1]!;
    expect(findLeaseToken(leaderGen2.context.mcpServers, 'swarm')).toBeTruthy();
    leaderGen2.submissions[0]!.complete('Swarm active');

    // Subsequent ordinary turn MUST NOT loop-recycle the leader runtime.
    await expect(
      fixture.teams.submitToLeader(created.team_name, {
        origin: 'channel',
        source: 'channel',
        text: 'Regular follow-up',
        deliverCompletionToDispatcher: false,
      }),
    ).resolves.toMatchObject({ status: 'submitted' });
    expect(provider.runtimes).toHaveLength(2);
    leaderGen2.submissions[1]!.complete('Handled without recycle');

    // Locked Workflow TeamMate inside the active Swarm Team receives zero Swarm MCP/instructions.
    const team = await fixture.teams.open(created.team_name);
    if (!(team.teammates instanceof TeammateCollection)) {
      throw new Error(
        'expected TeamService.teammates to be TeammateCollection',
      );
    }
    const locked = await team.teammates.createLocked({
      name: 'wf-step',
      prompt: 'Run locked step',
      intent: 'Workflow step',
    });
    const lockedAdmission = await locked.submit({
      source: 'task',
      prompt: 'Execute workflow step',
    });
    expect(lockedAdmission.status).toBe('submitted');
    const lockedRuntime = provider.runtimes.at(-1)!;
    expect(lockedRuntime.context.mcpServers).toEqual([]);
    expect(
      lockedRuntime.context.systemPrompt?.append?.join(' ') ?? '',
    ).not.toContain('Dreamux Swarm');
    lockedRuntime.submissions[0]!.complete('Workflow step done');
    await locked.close({ note: 'Workflow finished' });
    locked.unlock();
  });
});
