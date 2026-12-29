import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import createSwarmPlugin, {
  type SwarmEvent,
  type SwarmPluginApi,
} from '@excitedjs/dreamux-plugin-swarm';
import type {
  AgentRuntimeMcpServer,
  ServerHost,
  TeamCreateCommand,
} from '@excitedjs/dreamux-types';
import { HookMap, SyncHook } from 'tapable';
import { afterEach, describe, expect, it } from 'vitest';

import { DREAMUX_MCP_LEASE_ENV } from '../src/mcp/launch.js';
import { teamCreatePayloadHash } from '../src/service/team/create-request.js';
import { ControlledRuntimeProvider } from './helpers/controlled-runtime-provider.js';
import { dispatcherFixture } from './helpers/real-dispatcher.js';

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

describe('External @excitedjs/dreamux-plugin-swarm E2E', () => {
  it('activates dynamically on "swarm it", preserves leader session_id, orchestrates isolated workers/worktrees/channels/helpers/model-handoff, emits API events, and cleans up on dissolve', async () => {
    const repoDir = await createGitRepo();
    const stateDir = await mkdtemp(join(tmpdir(), 'dreamux-swarm-state-'));
    tempDirs.push(stateDir);

    const provider = new ControlledRuntimeProvider();
    // Generation 1 of TeamLeader publishes a durable sessionId.
    provider.planNext({ sessionId: 'leader-session-42', publishReady: true });
    // Generation 2 (after `swarm it` refresh) resumes the exact same sessionId.
    provider.planNext({ continuity: 'resumed', publishReady: true });

    const fixture = await dispatcherFixture({ provider });
    // Add a second configured runtime so `models` and `model` handoff can switch to it.
    fixture.config.agents['alt-model'] = {
      provider: 'builtin:controlled',
      config: {},
      description: 'Secondary model for handoff',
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
    const swarmTurn = await fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'Looks good, swarm it and parallelize the backend and frontend!',
      deliverCompletionToDispatcher: false,
    });
    expect(swarmTurn.status).toBe('submitted');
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

    // 3. Coordinator sets title, lists models, creates topic channel `#backend`, updates plan.
    const titleRes = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'title',
      title: 'Parallelize full-stack feature',
    });
    expect(titleRes).toEqual({
      ok: true,
      structured: { title: 'Parallelize full-stack feature' },
    });

    const modelsRes = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'models',
    });
    expect(modelsRes.ok).toBe(true);
    if (modelsRes.ok) {
      const models = (modelsRes.structured as { models: Array<{ id: string }> })
        .models;
      expect(models.map((m) => m.id)).toEqual(
        expect.arrayContaining(['controlled', 'alt-model']),
      );
    }

    const chRes = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'channel',
      channel_op: 'create',
      channel: 'backend',
      description: 'Backend API design',
    });
    expect(chRes.ok).toBe(true);

    const planRes = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'plan',
      plan_op: 'set_goal',
      goal: 'Deliver backend + frontend cleanly',
    });
    expect(planRes.ok).toBe(true);
    const taskRes = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'plan',
      plan_op: 'upsert_task',
      task: {
        id: 'api',
        title: 'Build API endpoints',
        owner: 'coder-1',
        status: 'in_progress',
      },
    });
    expect(taskRes.ok).toBe(true);

    // 4. Spawn sharded workers with `workspace: 'share'` (real PR #524 managed git worktree!).
    const addRes = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'add',
      name: 'coder',
      brief: 'Implement assigned slice',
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
              workspace_path: string;
              branch: string | null;
            }>;
          }
        ).added
      : [];
    expect(addedList.map((a) => a.alias)).toEqual(['coder-1', 'coder-2']);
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

    const helperRes = await callTool(coder1Token, 'swarm', {
      action: 'add',
      name: 'lint',
      brief: 'Run linter checks',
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

    // Round 2 I4: Coordinator CANNOT kill or model-switch coder-1 while its `inherit`
    // helper `lint` is still alive inside coder-1's `share` worktree!
    const killParentWhileBorrowed = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'kill',
      name: 'coder-1',
    });
    expect(killParentWhileBorrowed.ok).toBe(false);
    if (!killParentWhileBorrowed.ok) {
      expect(killParentWhileBorrowed.message).toContain('@lint');
    }

    // Worker `coder-1` CAN switch the model of its own idle helper `lint`
    // (preserving coder-1's worktree cwd), but CANNOT switch sibling `coder-2`!
    const forbiddenModelSwitch = await callTool(coder1Token, 'swarm', {
      action: 'model',
      name: 'coder-2',
      model: 'alt-model',
    });
    expect(forbiddenModelSwitch.ok).toBe(false);

    const lintSwitched = await callTool(coder1Token, 'swarm', {
      action: 'model',
      name: 'lint',
      model: 'alt-model',
    });
    expect(lintSwitched.ok).toBe(true);
    const lintReplacement = provider.runtimes[5]!;
    expect(lintReplacement.context.cwd).toBe(addedList[0]!.workspace_path);
    lintReplacement.submissions[0]!.complete('Lint handoff clean.');

    // coder-1 CAN kill its own helper `lint`!
    const ownKill = await callTool(coder1Token, 'swarm', {
      action: 'kill',
      name: 'lint',
    });
    expect(ownKill).toEqual({ ok: true, structured: { killed: ['lint'] } });

    // 8. Model handoff: refused while `coder-2` is still busy, succeeds once idle, and NEVER leaks `#backend`!
    const busySwitch = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'model',
      name: 'coder-2',
      model: 'alt-model',
    });
    expect(busySwitch.ok).toBe(false);
    if (!busySwitch.ok) {
      expect(busySwitch.message).toContain('busy');
    }

    coder2Runtime.submissions[0]!.complete('Client ready.');
    await new Promise((resolve) => setTimeout(resolve, 15));
    const switched = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'model',
      name: 'coder-2',
      model: 'alt-model',
      reason: 'Switch to faster runtime',
    });
    expect(switched.ok).toBe(true);
    const coder2Replacement = provider.runtimes[6]!;
    expect(coder2Replacement.context.mcpServers.map((s) => s.name)).toEqual([
      'swarm',
    ]);
    // Verify handoff context stays scoped to coder-2's own subscribed channels.
    expect(coder2Replacement.inputs[0]).not.toContain(
      'please match the schema in #2',
    );
    expect(coder2Replacement.inputs[0]).not.toContain(
      'API endpoints ready for review!',
    );
    coder2Replacement.submissions[0]!.complete('Handoff complete.');

    // Verify `swarm(action="status")` and `read_board(status=true)` AGY formats!
    const statusRes = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'status',
    });
    expect(statusRes.ok).toBe(true);
    if (statusRes.ok) {
      const payload = statusRes.structured as {
        head: number;
        plan: { goal: string | null };
        members: Array<{
          name: string;
          role: string;
          last_read_seq: number;
          last_post_seq: number | null;
          last_post_time: string | null;
        }>;
      };
      expect(payload.head).toBeGreaterThan(0);
      expect(payload.plan.goal).toBe('Deliver backend + frontend cleanly');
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
      coder2Replacement.context.cwd,
    ];
    for (let i = 0; i < 100; i += 1) {
      const remaining = await Promise.all(managedPaths.map((p) => exists(p)));
      if (remaining.every((present) => !present)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    for (const p of managedPaths) {
      expect(await exists(p)).toBe(false);
    }
    await mkdir(join(stateDir, 'checked'), { recursive: true });
  }, 20_000);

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
              execute: async () => ({ ok: true, structured: {} }),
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
      arguments: { action: 'add', name: 'worker', brief: 'Isolated work' },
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
                  structured: { owner: 'conflicting-leader-plugin' },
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
      structured: { killed: ['coder-1'] },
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
      structured: { killed: ['sub'] },
    });
    expect(await exists(subPath)).toBe(false);

    const dissolve = await fixture.teams.dissolve(created.team_name, {
      note: 'Nested share test finished',
      force: true,
    });
    expect(dissolve.accepted).toBe(true);
  }, 20_000);
});
