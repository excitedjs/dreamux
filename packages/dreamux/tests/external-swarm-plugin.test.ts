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

    // 6. Worker posts to `#backend` mentioning `@coordinator` -> wakes TeamLeader via doorbell!
    const postRes = await callTool(coder1Token, 'post_message', {
      channel: 'backend',
      text: '@coordinator API endpoints ready for review!',
    });
    expect(postRes.ok).toBe(true);
    if (postRes.ok) {
      expect((postRes.structured as { woke: string[] }).woke).toEqual([
        'coordinator',
      ]);
    }
    expect(leaderGen2.inputs.length).toBe(leaderInputsBefore + 1);
    expect(leaderGen2.inputs.at(-1)).toContain(
      'API endpoints ready for review!',
    );
    leaderGen2.submissions.at(-1)!.complete('Reviewed.');

    // 7. Recursive helper: coder-1 adds helper `lint` (inherits channels + coder-1's worktree, `added_by: 'coder-1'`).
    //    Unsubscribe `coder-2` from `#backend` first to test strict channel visibility on `seqs`, mentions, and handoff!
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

    const backendPostSeq = postRes.ok
      ? (postRes.structured as { seq: number }).seq
      : 0;
    const coder2ReadSeqs = await callTool(coder2Token, 'read_board', {
      seqs: [backendPostSeq],
    });
    expect(coder2ReadSeqs.ok).toBe(true);
    if (coder2ReadSeqs.ok) {
      // Unsubscribed worker CANNOT read `#backend` entry even via explicit `seqs`!
      expect(
        (coder2ReadSeqs.structured as { entries: unknown[] }).entries,
      ).toEqual([]);
    }

    // Mentioning unsubscribed `@coder-2` in `#backend` must NOT wake coder-2 or leak preview (B2).
    const coder2InputsBefore = coder2Runtime.inputs.length;
    const leakAttempt = await callTool(coder1Token, 'post_message', {
      channel: 'backend',
      text: '@coder-2 secret backend payload',
    });
    expect(leakAttempt.ok).toBe(true);
    if (leakAttempt.ok) {
      expect((leakAttempt.structured as { woke: string[] }).woke).toEqual([]);
      expect(
        (leakAttempt.structured as { warnings?: string[] }).warnings?.some(
          (w) => w.includes('not subscribed'),
        ),
      ).toBe(true);
    }
    expect(coder2Runtime.inputs.length).toBe(coder2InputsBefore);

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

    // Round 2 I5: Switching an `inherit` helper's model preserves coder-1's worktree cwd!
    const lintSwitched = await callTool(leaderSwarmToken!, 'swarm', {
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
    // Verify B2: coder-2's replacement handoff prompt does NOT leak `#backend` messages!
    expect(coder2Replacement.inputs[0]).not.toContain('secret backend payload');
    expect(coder2Replacement.inputs[0]).not.toContain(
      'API endpoints ready for review!',
    );
    coder2Replacement.submissions[0]!.complete('Handoff complete.');

    // Verify I10: `status` includes `read_seq`, `last_post`, and `plan`!
    const statusRes = await callTool(leaderSwarmToken!, 'swarm', {
      action: 'status',
    });
    expect(statusRes.ok).toBe(true);
    if (statusRes.ok) {
      const payload = statusRes.structured as {
        plan: { goal: string | null };
        members: Array<{
          alias: string;
          read_seq: Record<string, number>;
          last_post: unknown;
        }>;
      };
      expect(payload.plan.goal).toBe('Deliver backend + frontend cleanly');
      const c1 = payload.members.find((m) => m.alias === 'coder-1');
      expect(c1?.read_seq).toBeDefined();
      expect(c1?.last_post).not.toBeNull();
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
});
