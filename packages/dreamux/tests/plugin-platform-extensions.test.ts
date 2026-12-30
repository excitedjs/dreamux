import { describe, expect, it, vi } from 'vitest';
import type {
  PluginMcpServer,
  TeamLeaderInputOrigin,
} from '@excitedjs/dreamux-types';

import { mustNonEmptyString, mustRecord } from '../src/command/payload.js';
import { CoreCommands } from '../src/command/registry.js';
import { DREAMUX_MCP_LEASE_ENV } from '../src/mcp/launch.js';
import { teamCommands } from '../src/service/team/commands.js';
import {
  ControlledRuntimeProvider,
  deferred,
} from './helpers/controlled-runtime-provider.js';
import { dispatcherFixture, teamRequest } from './helpers/real-dispatcher.js';

function pingServer(name: string): PluginMcpServer {
  return {
    name,
    tools: [
      {
        descriptor: {
          name: 'ping',
          title: 'Ping',
          description: 'Ping test tool',
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: { msg: { type: 'string' } },
          },
        },
        execute: async (args) => ({
          ok: true,
          structured: { pong: args['msg'] ?? 'ok' },
        }),
      },
    ],
  };
}

function mcpToken(
  servers: readonly { name: string; env?: Record<string, string> }[],
  serverName: string,
): string {
  const found = servers.find((s) => s.name === serverName);
  expect(found).toBeDefined();
  const token = found!.env?.[DREAMUX_MCP_LEASE_ENV];
  expect(token).toBeTruthy();
  return token!;
}

describe('Core plugin platform extensions', () => {
  it('gives leaderInput the trusted origin at every TeamLeader input boundary', async () => {
    const fixture = await dispatcherFixture();
    const origins = new Map<string, TeamLeaderInputOrigin>();
    fixture.host.hooks.team.tap('observe-origin', (team) => {
      team.hooks.leaderInput.tap('record-origin', ({ text, origin }) => {
        origins.set(text, origin);
      });
    });
    await fixture.host.start();
    const dispatcher = await fixture.host.submitInput({
      source: 'channel',
      text: 'Start Dispatcher',
    });
    if (dispatcher.status !== 'submitted')
      throw new Error('Dispatcher did not start');
    const runtime = fixture.provider.runtimes[0]!;
    const teamToken = mcpToken(runtime.context.mcpServers, 'team');
    runtime.submissions[0]!.complete('ready');
    await dispatcher.turn.settled;

    const created = await fixture.mcpLeases.invoke(teamToken, {
      name: 'create',
      arguments: {
        name_prefix: 'check-origin',
        intent: 'Check TeamLeader input origins',
        leader_agent_runtime: 'controlled',
        prompt: 'from dispatcher create',
      },
    });
    if (!created.ok) throw new Error(created.message);
    const receipt = mustRecord(created, 'structured');
    const teamName = mustNonEmptyString(receipt, 'team_name');
    const leaderName = mustNonEmptyString(receipt, 'leader_name');
    const team = await fixture.teams.open(teamName);
    await expect(
      fixture.mcpLeases.invoke(teamToken, {
        name: 'send',
        arguments: { team_name: teamName, prompt: 'from dispatcher send' },
      }),
    ).resolves.toMatchObject({ ok: true });

    const commands = new CoreCommands(
      teamCommands({ addressedDispatcher: () => fixture.host }),
    );
    for (const source of ['channel', 'admin_socket'] as const) {
      await commands.invoke({ source, dispatcher_id: 'test' }, 'team.submit', {
        team_name: teamName,
        text: `from ${source}`,
        attrs: { origin: 'plugin' },
      });
    }

    const member = await team.teammates.spawn({
      name: 'member',
      intent: 'Report to leader',
      prompt: 'Send a message',
    });
    expect(member.status).toBe('submitted');
    const memberToken = mcpToken(
      fixture.provider.runtimes.at(-1)!.context.mcpServers,
      'teammate',
    );
    await expect(
      fixture.mcpLeases.invoke(memberToken, {
        name: 'send',
        arguments: {
          name: leaderName,
          prompt: 'from member',
        },
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      team.submitLeader({ text: 'from plugin', attrs: { origin: 'channel' } }),
    ).resolves.toEqual({ status: 'submitted' });

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:59Z'));
      await team.scheduler.create({
        cron: '* * * * *',
        tz: 'UTC',
        prompt: 'from cron',
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(origins.get('from cron')).toBe('cron'));
    } finally {
      vi.useRealTimers();
    }
    expect(origins).toEqual(
      new Map([
        ['from dispatcher create', 'dispatcher'],
        ['from dispatcher send', 'dispatcher'],
        ['from channel', 'channel'],
        ['from admin_socket', 'dispatcher'],
        ['from member', 'member'],
        ['from plugin', 'plugin'],
        ['from cron', 'cron'],
      ]),
    );
  });

  it('validates plugin MCP servers per tap, rejects reserved/duplicate collisions atomically, and keeps healthy taps', async () => {
    const fixture = await dispatcherFixture();
    fixture.host.hooks.team.tap('mcp-validation', (team) => {
      // Collides with built-in 'team' MCP server -> whole tap dropped.
      team.hooks.leaderLaunch.tapPromise('colliding-builtin', async (draft) => {
        draft.instructions.push('from colliding-builtin');
        draft.mcpServers.push(pingServer('team'));
      });
      // Healthy tap registers 'custom' server.
      team.hooks.leaderLaunch.tapPromise('healthy-custom', async (draft) => {
        draft.instructions.push(`leader:${draft.leaderName}`);
        draft.mcpServers.push(pingServer('custom'));
      });
      // Duplicate plugin server name -> whole tap dropped.
      team.hooks.leaderLaunch.tapPromise('duplicate-plugin', async (draft) => {
        draft.instructions.push('from duplicate-plugin');
        draft.mcpServers.push(pingServer('custom'));
      });
      // Malformed empty tool list -> whole tap dropped.
      team.hooks.leaderLaunch.tapPromise('empty-tools', async (draft) => {
        draft.instructions.push('from empty-tools');
        draft.mcpServers.push({ name: 'empty', tools: [] });
      });
    });

    await fixture.teams.createFromRequest(
      teamRequest('mcp-val', 'Start leader'),
    );
    const runtime = fixture.provider.runtimes[0]!;
    const serverNames = runtime.context.mcpServers.map((s) => s.name);
    expect(serverNames).toContain('custom');
    expect(serverNames).not.toContain('empty');
    expect(runtime.context.systemPrompt?.append).not.toContain(
      'from colliding-builtin',
    );
    expect(runtime.context.systemPrompt?.append).not.toContain(
      'from duplicate-plugin',
    );
    expect(runtime.context.systemPrompt?.append).not.toContain(
      'from empty-tools',
    );
    expect(
      runtime.context.systemPrompt?.append?.some((line) =>
        line.startsWith('leader:'),
      ),
    ).toBe(true);

    // Real lease invocation succeeds through McpLeaseRegistry.
    const token = mcpToken(runtime.context.mcpServers, 'custom');
    const result = await fixture.mcpLeases.invoke(token, {
      name: 'ping',
      arguments: { msg: 'hello' },
    });
    expect(result).toEqual({ ok: true, structured: { pong: 'hello' } });
  });

  it('refreshes live TeamLeader launch on leaderInput.refreshLaunch while waiting for active turns and preserving session_id', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'sess-leader-1', publishReady: true });
    provider.planNext({ continuity: 'resumed', publishReady: true });
    const fixture = await dispatcherFixture({ provider });

    let activated = false;
    let leaderNameSeen = '';
    fixture.host.hooks.team.tap('dynamic-refresh', (team) => {
      team.hooks.leaderInput.tapPromise('broken-tap', async (ctx) => {
        ctx.appendInstructions.push('must-not-leak');
        throw new Error('boom');
      });
      team.hooks.leaderInput.tapPromise('trigger', async (ctx) => {
        if (ctx.text.includes('activate dynamic')) {
          activated = true;
          ctx.refreshLaunch = true;
          ctx.appendInstructions.push('Dynamic mode is now active.');
        }
      });
      team.hooks.leaderLaunch.tapPromise('inject', async (draft) => {
        leaderNameSeen = draft.leaderName;
        if (!activated) return;
        draft.mcpServers.push(pingServer('dynamic'));
        draft.instructions.push('Dynamic server injected.');
      });
    });

    const created = await fixture.teams.createFromRequest(
      teamRequest('refresh-team', 'Initial turn'),
    );
    const firstRuntime = provider.runtimes[0]!;
    expect(firstRuntime.context.mcpServers.map((s) => s.name)).not.toContain(
      'dynamic',
    );
    expect(leaderNameSeen).toBe(created.leader_name);

    // First turn is STILL active (unsettled). Submit refresh turn concurrently.
    const refreshTurnPromise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'Please activate dynamic now',
      deliverCompletionToDispatcher: false,
    });

    // Give microtasks a chance to enter refresh; first runtime must NOT stop yet.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(firstRuntime.stopCount).toBe(0);
    expect(provider.runtimes).toHaveLength(1);

    // Settle the active turn -> refresh stops generation 1, preserves session_id, launches generation 2.
    firstRuntime.submissions[0]!.complete('first done');
    const admission = await refreshTurnPromise;
    expect(admission.status).toBe('submitted');
    expect(firstRuntime.stopCount).toBe(1);
    expect(provider.runtimes).toHaveLength(2);

    const secondRuntime = provider.runtimes[1]!;
    expect(secondRuntime.context.identity.sessionId).toBe('sess-leader-1');
    expect(secondRuntime.context.mcpServers.map((s) => s.name)).toContain(
      'dynamic',
    );
    expect(secondRuntime.context.systemPrompt?.append).toContain(
      'Dynamic server injected.',
    );
    expect(secondRuntime.inputs[0]).toContain('Dynamic mode is now active.');
    expect(secondRuntime.inputs[0]).not.toContain('must-not-leak');

    // Old generation's MCP lease is revoked; new generation's 'dynamic' server works.
    const oldTeamToken = mcpToken(firstRuntime.context.mcpServers, 'team');
    const revoked = await fixture.mcpLeases.invoke(oldTeamToken, {
      name: 'status',
      arguments: {},
    });
    expect(revoked.ok).toBe(false);

    const newDynToken = mcpToken(secondRuntime.context.mcpServers, 'dynamic');
    const ok = await fixture.mcpLeases.invoke(newDynToken, {
      name: 'ping',
      arguments: { msg: 'refreshed' },
    });
    expect(ok).toEqual({ ok: true, structured: { pong: 'refreshed' } });
    secondRuntime.submissions[0]!.complete('done');
  });

  it('projects only the replacement runtime turn end for an input that refreshes launch', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ publishReady: true });
    provider.planNext({ publishReady: true });
    const fixture = await dispatcherFixture({ provider, channel: true });
    fixture.host.hooks.team.tap('refresh', (team) => {
      team.hooks.leaderInput.tapPromise('refresh', async (ctx) => {
        if (ctx.text === 'refresh now') ctx.refreshLaunch = true;
      });
    });
    await fixture.host.start();

    const created = await fixture.teams.createFromRequest(
      teamRequest('refresh-events', 'Initial turn'),
    );
    const oldRuntime = provider.runtimes[0]!;
    oldRuntime.submissions[0]!.complete('ready');

    const stop = oldRuntime.runtime.stop;
    const stopSpy = vi
      .spyOn(oldRuntime.runtime, 'stop')
      .mockImplementationOnce(async () => {
        oldRuntime.context.events({
          kind: 'turn.ended',
          occurredAt: Date.now(),
          status: 'interrupted',
          reason: null,
        });
        await oldRuntime.context.state.publish({
          kind: 'status',
          status: 'stopping',
        });
        await stop();
        await oldRuntime.context.state.publish({
          kind: 'status',
          status: 'stopped',
        });
      });

    const { receivedEvents } = fixture.channel.sessions.get('fixture-channel')!;
    const turnEndStatuses = () =>
      receivedEvents.flatMap((event) =>
        event.kind === 'teammate.activity' &&
        event.teammateName === created.leader_name &&
        event.activity.kind === 'turn.ended'
          ? [event.activity.status]
          : [],
      );

    const admission = await fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'refresh now',
      deliverCompletionToDispatcher: false,
    });
    if (admission.status !== 'submitted')
      throw new Error('turn was not admitted');
    expect(stopSpy).toHaveBeenCalledOnce();
    expect(turnEndStatuses()).toEqual([]);

    const newRuntime = provider.runtimes[1]!;
    newRuntime.context.events({
      kind: 'turn.ended',
      occurredAt: Date.now(),
      status: 'completed',
      reason: null,
    });
    newRuntime.submissions[0]!.complete('done');
    await admission.turn.settled;

    expect(turnEndStatuses()).toEqual(['completed']);
  });

  it.each([
    'waiting for the active turn',
    'composing launch options',
    'tearing down the runtime',
  ] as const)(
    'cancels a launch refresh when /stop interrupts while %s',
    async (phase) => {
      const composingLaunch = phase === 'composing launch options';
      const stoppingRuntime = phase === 'tearing down the runtime';
      const replacesRuntime = composingLaunch || stoppingRuntime;
      const launchEntered = deferred<void>();
      const launchBarrier = deferred<void>();
      const stopBarrier = deferred<void>();
      const acceptedOptions = vi.fn();
      const provider = new ControlledRuntimeProvider();
      provider.planNext({
        publishReady: true,
        sessionId: 'sess-interrupt-refresh',
        ...(stoppingRuntime ? { stopBarrier: stopBarrier.promise } : {}),
      });
      provider.planNext({ continuity: 'resumed', publishReady: true });
      const fixture = await dispatcherFixture({ provider, channel: true });
      fixture.releases.push(
        () => launchBarrier.resolve(),
        () => stopBarrier.resolve(),
      );
      let refreshRequested = false;
      fixture.host.hooks.team.tap('interrupt-refresh', (team) => {
        team.hooks.leaderInput.tap('refresh', (ctx) => {
          if (ctx.text !== 'refresh now') return;
          ctx.refreshLaunch = true;
          refreshRequested = true;
        });
        team.hooks.leaderLaunch.tap('refresh-options', (draft) => {
          if (!refreshRequested) return;
          draft.instructions.push('refreshed launch');
          draft.mcpServers.push(pingServer('refreshed'));
          draft.onAccepted = acceptedOptions;
        });
        team.hooks.leaderLaunch.tapPromise('hold-composition', async () => {
          if (!refreshRequested || !composingLaunch) return;
          launchEntered.resolve();
          await launchBarrier.promise;
        });
      });
      await fixture.host.start();
      const created = await fixture.teams.createFromRequest(
        teamRequest('interrupt-refresh', 'Initial turn'),
      );
      const team = await fixture.teams.open(created.team_name);
      const initial = provider.runtimes[0]!;
      const originalTurn = initial.submissions[0]!;
      const nativeInterrupt = vi
        .spyOn(initial.runtime, 'interrupt')
        .mockImplementationOnce(async () => {
          if (composingLaunch) return { status: 'idle' };
          originalTurn.stop();
          return { status: 'interrupted' };
        });
      if (replacesRuntime) originalTurn.complete('done');

      const refresh = fixture.teams.submitToLeader(created.team_name, {
        origin: 'channel',
        source: 'channel',
        sourceId: 'refresh-interrupt',
        text: 'refresh now',
        deliverCompletionToDispatcher: false,
      });
      const { receivedEvents } =
        fixture.channel.sessions.get('fixture-channel')!;
      await vi.waitFor(() => {
        expect(receivedEvents).toContainEqual(
          expect.objectContaining({
            kind: 'teammate.input',
            teammateName: created.leader_name,
            sourceId: 'refresh-interrupt',
          }),
        );
      });
      if (stoppingRuntime) await initial.stopStarted.promise;
      else if (composingLaunch) await launchEntered.promise;
      expect(acceptedOptions).toHaveBeenCalledTimes(replacesRuntime ? 1 : 0);
      expect(initial.stopCount).toBe(stoppingRuntime ? 1 : 0);

      const interrupt = team.interruptLeader();
      if (!stoppingRuntime) await interrupt;
      launchBarrier.resolve();
      stopBarrier.resolve();
      await expect(interrupt).resolves.toEqual({ status: 'interrupted' });
      await expect(refresh).resolves.toEqual({ status: 'stopped' });
      expect(nativeInterrupt).toHaveBeenCalledTimes(stoppingRuntime ? 0 : 1);
      expect(provider.runtimes).toHaveLength(1);
      expect(initial.inputs).toHaveLength(1);
      expect(receivedEvents).not.toContainEqual(
        expect.objectContaining({
          kind: 'teammate.activity',
          teammateName: created.leader_name,
          activity: expect.objectContaining({
            kind: 'turn.ended',
            status: 'failed',
          }),
        }),
      );
      if (replacesRuntime) {
        expect(receivedEvents).toContainEqual(
          expect.objectContaining({
            kind: 'teammate.activity',
            teammateName: created.leader_name,
            activity: expect.objectContaining({ kind: 'turn.interrupted' }),
          }),
        );
        expect(receivedEvents).toContainEqual(
          expect.objectContaining({
            kind: 'teammate.activity',
            teammateName: created.leader_name,
            activity: expect.objectContaining({
              kind: 'turn.ended',
              status: 'interrupted',
            }),
          }),
        );
      }

      const followup = await team.submitInput(
        { source: 'channel', text: 'ordinary follow-up' },
        'channel',
      );
      expect(followup.status).toBe('submitted');
      expect(provider.runtimes).toHaveLength(replacesRuntime ? 2 : 1);
      const resumed = provider.runtimes.at(-1)!;
      const refreshedServer = resumed.context.mcpServers.some(
        (server) => server.name === 'refreshed',
      );
      expect(refreshedServer).toBe(replacesRuntime);
      expect(
        resumed.context.systemPrompt?.append?.includes('refreshed launch'),
      ).toBe(replacesRuntime);
      if (replacesRuntime) {
        expect(resumed.context.identity.sessionId).toBe(
          'sess-interrupt-refresh',
        );
      }
      resumed.submissions.at(-1)!.complete('done');
    },
  );

  it('moves AgentService to closing and refuses reuse when stop fails during launch refresh', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({
      sessionId: 'sess-stuck',
      publishReady: true,
      stopFailures: [new Error('cannot terminate old runtime')],
    });
    const fixture = await dispatcherFixture({ provider });

    fixture.host.hooks.team.tap('fail-refresh', (team) => {
      team.hooks.leaderInput.tapPromise('force-refresh', async (ctx) => {
        if (ctx.text.includes('refresh')) ctx.refreshLaunch = true;
      });
    });

    const created = await fixture.teams.createFromRequest(
      teamRequest('refresh-fail', 'Initial turn'),
    );
    provider.runtimes[0]!.submissions[0]!.complete('ok');

    await expect(
      fixture.teams.submitToLeader(created.team_name, {
        source: 'channel',
        text: 'refresh now',
        deliverCompletionToDispatcher: false,
      }),
    ).rejects.toThrow(
      /runtime termination during launch refresh could not be proved/,
    );
    expect(provider.runtimes).toHaveLength(1);

    // Subsequent submission must NOT reuse the stripped-lease runtime (AgentService moved to closing).
    await expect(
      fixture.teams.submitToLeader(created.team_name, {
        source: 'channel',
        text: 'ordinary follow-up',
        deliverCompletionToDispatcher: false,
      }),
    ).rejects.toThrow(/cannot accept submission/);
    expect(provider.runtimes).toHaveLength(1);
  });

  it('suppresses default member channel across initial spawn and post-restart reopen when teammateLaunch sets suppressDefaultMemberChannel', async () => {
    const provider = new ControlledRuntimeProvider();
    const fixture = await dispatcherFixture({ provider });

    let capturedTeam:
      Parameters<Parameters<typeof fixture.host.hooks.team.tap>[1]>[0] | null =
      null;
    const seenContexts: Array<{ teamId: string | null; name: string }> = [];
    const installPlugin = (host: typeof fixture.host) => {
      host.hooks.team.tap('capture', (team) => {
        capturedTeam = team;
      });
      host.hooks.teammateLaunch.tapPromise('suppress', async (draft, ctx) => {
        seenContexts.push(ctx);
        draft.suppressDefaultMemberChannel = true;
        draft.mcpServers.push(pingServer('custom-worker'));
        draft.instructions.push('Plugin-managed worker.');
      });
    };
    installPlugin(fixture.host);

    const created = await fixture.teams.createFromRequest(
      teamRequest('suppress-team', 'Leader ready'),
    );
    const leaderRuntime = provider.runtimes[0]!;
    leaderRuntime.submissions[0]!.complete('ready');
    expect(capturedTeam).not.toBeNull();

    const createdNames: string[] = [];
    const spawned = await capturedTeam!.members.spawn({
      namePrefix: 'iso',
      intent: 'Isolated member',
      prompt: 'Do isolated work',
      onCreated: (name) => {
        createdNames.push(name);
      },
    });
    expect(createdNames).toEqual([spawned.member.name]);
    expect(seenContexts).toEqual([
      { teamId: created.team_name, name: spawned.member.name },
    ]);

    const workerRuntime = provider.runtimes[1]!;
    const workerServerNames = workerRuntime.context.mcpServers.map(
      (s) => s.name,
    );
    expect(workerServerNames).toEqual(['custom-worker']);
    expect(
      workerRuntime.context.systemPrompt?.append?.join('\n'),
    ).not.toContain('teammate.send');
    expect(workerRuntime.context.systemPrompt?.append).toContain(
      'Plugin-managed worker.',
    );

    // Completing the worker's turn must NOT push any completion notification to the leader!
    const leaderInputCountBefore = leaderRuntime.inputs.length;
    workerRuntime.submissions[0]!.complete('worker done');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(leaderRuntime.inputs.length).toBe(leaderInputCountBefore);

    // Close and reopen the worker (simulating post-restart reopen): isolation must persist!
    await capturedTeam!.members.close(spawned.member.name, 'cycle');
    await capturedTeam!.members.send(spawned.member.name, {
      text: 'Reopened isolated turn',
    });
    const reopenedRuntime = provider.runtimes[2]!;
    expect(reopenedRuntime.context.mcpServers.map((s) => s.name)).toEqual([
      'custom-worker',
    ]);
    reopenedRuntime.submissions[0]!.complete('reopened done');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(leaderRuntime.inputs.length).toBe(leaderInputCountBefore);
  });

  it('fires dispatcher.hooks.stop synchronously once on close and exposes authoritative busy state', async () => {
    const provider = new ControlledRuntimeProvider();
    const gate = deferred<void>();
    provider.planNext({ startBarrier: gate.promise, stopAbortsStart: true });
    const fixture = await dispatcherFixture({ provider });

    let stopCalls = 0;
    let capturedTeam:
      Parameters<Parameters<typeof fixture.host.hooks.team.tap>[1]>[0] | null =
      null;
    fixture.host.hooks.stop.tap('watch-stop', () => {
      stopCalls += 1;
    });
    fixture.host.hooks.team.tap('capture', (team) => {
      capturedTeam = team;
    });

    const createPromise = fixture.teams.createFromRequest(
      teamRequest('busy-team', 'Blocked start'),
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(capturedTeam).not.toBeNull();
    // Leader runtime is starting -> leaderBusy() must be true!
    expect(capturedTeam!.leaderBusy()).toBe(true);

    gate.resolve();
    await createPromise;
    // Active turn is still unsettled -> leaderBusy() remains true.
    expect(capturedTeam!.leaderBusy()).toBe(true);
    provider.runtimes[0]!.submissions[0]!.complete('done');
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(capturedTeam!.leaderBusy()).toBe(false);

    // Close fires dispatcher.hooks.stop once.
    await fixture.host.close();
    await fixture.host.close();
    expect(stopCalls).toBe(1);
  });

  it('keeps ordinary inputs non-blocking while a launch refresh waits for idle, and aborts wait cleanly on host close even if stop rejects (B5 & B6)', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({
      sessionId: 'sess-nb',
      publishReady: true,
      stopFailures: [new Error('stop failed while turn active')],
    });
    const fixture = await dispatcherFixture({ provider });

    const hookGate = deferred<void>();
    fixture.host.hooks.team.tap('nb-refresh', (team) => {
      team.hooks.leaderInput.tapPromise('hook', async (ctx) => {
        if (ctx.text === 'trigger refresh') {
          ctx.refreshLaunch = true;
        }
        if (ctx.text === 'delayed input') {
          await hookGate.promise;
          ctx.refreshLaunch = true;
        }
      });
    });

    const created = await fixture.teams.createFromRequest(
      teamRequest('nb-team', 'Initial active turn'),
    );
    const rt = provider.runtimes[0]!;
    expect(rt.submissions).toHaveLength(1);

    // Queue a launch refresh while turn 1 is still active.
    const refreshPromise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'trigger refresh',
      deliverCompletionToDispatcher: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    // While refresh is waiting for idle, an ordinary non-refresh input MUST NOT block (#63)!
    const ordinary = await fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'ordinary concurrent message',
      deliverCompletionToDispatcher: false,
    });
    expect(ordinary.status).toBe('submitted');
    expect(
      rt.inputs.some((t) => t.includes('ordinary concurrent message')),
    ).toBe(true);

    // Also queue a delayed leaderInput that will resume only AFTER host.close() starts.
    const delayedPromise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'delayed input',
      deliverCompletionToDispatcher: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Host close runs while stop() fails leaving turns unsettled -> must NOT hang!
    const closePromise = fixture.host.close().catch((e: unknown) => e);
    hookGate.resolve();

    const closeErr = await closePromise;
    expect(closeErr).toBeInstanceOf(Error);
    const [refreshRes, delayedRes] = await Promise.all([
      refreshPromise.catch(() => ({ status: 'stopped' as const })),
      delayedPromise.catch(() => ({ status: 'stopped' as const })),
    ]);
    expect(refreshRes.status).toBe('stopped');
    expect(delayedRes.status).toBe('stopped');
    expect(provider.runtimes).toHaveLength(1);
  });

  it('freezes teammateLaunch context, preserves class-instance MCP execute receiver, and invokes onAccepted only when draft merges (I1 & I7)', async () => {
    const fixture = await dispatcherFixture();
    let acceptedCount = 0;
    let rejectedAccepted = 0;

    class StatefulTool {
      #secret = 'private-ok';
      readonly descriptor = {
        name: 'read_secret',
        title: 'Read Secret',
        description: 'Reads private field',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {},
        },
      };
      async execute() {
        return { ok: true as const, structured: { value: this.#secret } };
      }
    }

    let observedNameInSecondTap = '';
    let capturedTeam:
      Parameters<Parameters<typeof fixture.host.hooks.team.tap>[1]>[0] | null =
      null;
    fixture.host.hooks.team.tap('i1-i7', (team) => {
      capturedTeam = team;
      team.hooks.leaderLaunch.tapPromise('accepted-tap', async (draft) => {
        draft.mcpServers.push({
          name: 'stateful',
          tools: [new StatefulTool()],
        });
        draft.onAccepted = () => {
          acceptedCount += 1;
        };
      });
      team.hooks.leaderLaunch.tapPromise(
        'rejected-collision',
        async (draft) => {
          draft.mcpServers.push(pingServer('stateful'));
          draft.onAccepted = () => {
            rejectedAccepted += 1;
          };
        },
      );
    });

    fixture.host.hooks.teammateLaunch.tapPromise(
      'mutator',
      async (_draft, ctx) => {
        (ctx as { name: string }).name = 'tampered';
      },
    );
    fixture.host.hooks.teammateLaunch.tapPromise(
      'observer',
      async (_draft, ctx) => {
        observedNameInSecondTap = ctx.name;
      },
    );

    const created = await fixture.teams.createFromRequest(
      teamRequest('i1-i7-team', 'Start'),
    );
    expect(acceptedCount).toBe(1);
    expect(rejectedAccepted).toBe(0);

    const rt = fixture.provider.runtimes[0]!;
    const token = mcpToken(rt.context.mcpServers, 'stateful');
    const res = await fixture.mcpLeases.invoke(token, {
      name: 'read_secret',
      arguments: {},
    });
    expect(res).toEqual({ ok: true, structured: { value: 'private-ok' } });

    // Spawn a Team member and verify the frozen context could not be mutated by an earlier tap.
    rt.submissions[0]!.complete('done');
    const teamSummary = await fixture.teams.summary(created.team_name);
    expect(teamSummary.team_name).toBe(created.team_name);
    await capturedTeam!.members.spawn({
      namePrefix: 'check-freeze',
      intent: 'Check frozen context',
      prompt: 'Hi',
    });
    expect(observedNameInSecondTap).toMatch(/^tm-check-freeze-/);
  });

  it('prevents an ordinary submit from slipping into a dying runtime while launch refresh is inside prepareLaunch (Round 2 B1)', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'sess-b1', publishReady: true });
    provider.planNext({ continuity: 'resumed', publishReady: true });
    const fixture = await dispatcherFixture({ provider });

    const launchBarrier = deferred<void>();
    const launchEntered = deferred<void>();
    const inputHookDone = deferred<void>();
    let refreshArmed = false;

    fixture.host.hooks.team.tap('b1-race', (team) => {
      team.hooks.leaderInput.tapPromise('arm', async (ctx) => {
        if (ctx.text === 'trigger-refresh') {
          refreshArmed = true;
          ctx.refreshLaunch = true;
          inputHookDone.resolve();
        }
      });
      team.hooks.leaderLaunch.tapPromise('gate', async (draft) => {
        if (!refreshArmed) return;
        launchEntered.resolve();
        await launchBarrier.promise;
        draft.mcpServers.push(pingServer('after-b1'));
      });
    });

    const created = await fixture.teams.createFromRequest(
      teamRequest('b1-race-team', 'First turn'),
    );
    const gen1 = provider.runtimes[0]!;
    gen1.submissions[0]!.complete('first done');
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Start refresh on an idle runtime; race an ordinary submit right after
    // leaderInput finishes (the Round 2 B1 microtask window) and another while
    // prepareLaunch is blocked on `launchBarrier`.
    const refreshPromise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'trigger-refresh',
      deliverCompletionToDispatcher: false,
    });
    await inputHookDone.promise;
    await Promise.resolve();
    await Promise.resolve();
    const microtaskOrdinaryPromise = fixture.teams.submitToLeader(
      created.team_name,
      {
        source: 'channel',
        text: 'ordinary-during-microtask',
        deliverCompletionToDispatcher: false,
      },
    );
    // If the microtask submit legitimately entered gen1 BEFORE swap started,
    // verify gen1 has NOT been stopped yet and complete it cleanly (M1).
    let preSwapSettledCleanly = true;
    await Promise.race([
      launchEntered.promise,
      new Promise<void>((resolve) => setTimeout(resolve, 25)).then(() => {
        if (gen1.submissions.length > 1) {
          preSwapSettledCleanly = gen1.stopCount === 0;
          for (const sub of gen1.submissions.slice(1)) sub.complete('pre-swap');
        }
      }),
    ]);
    await launchEntered.promise;
    // Also verify when launchEntered won the race that any gen1 extra submission
    // settled cleanly as a completion (never interrupted as 'stopped').
    for (const sub of gen1.submissions.slice(1)) {
      await expect(sub.submission.settled).resolves.toMatchObject({
        kind: 'completion',
      });
    }
    expect(preSwapSettledCleanly).toBe(true);
    const gen1SubmissionsAtPrepare = gen1.submissions.length;

    // Submit another ordinary message while prepareLaunch is paused: it MUST block
    // on the atomic swap gate instead of sneaking into gen1 before gen1 is stopped.
    const ordinaryPromise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'ordinary-during-prepare',
      deliverCompletionToDispatcher: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gen1.submissions).toHaveLength(gen1SubmissionsAtPrepare);

    launchBarrier.resolve();
    const [refreshRes, microtaskRes, ordinaryRes] = await Promise.all([
      refreshPromise,
      microtaskOrdinaryPromise,
      ordinaryPromise,
    ]);
    expect(refreshRes.status).toBe('submitted');
    expect(microtaskRes.status).toBe('submitted');
    expect(ordinaryRes.status).toBe('submitted');
    expect(gen1.submissions).toHaveLength(gen1SubmissionsAtPrepare);
    const gen2 = provider.runtimes[1]!;
    expect(
      gen1.inputs.some((t) => t.includes('ordinary-during-microtask')) ||
        gen2.inputs.some((t) => t.includes('ordinary-during-microtask')),
    ).toBe(true);
    expect(gen2.inputs.some((t) => t.includes('ordinary-during-prepare'))).toBe(
      true,
    );
    for (const sub of gen2.submissions) sub.complete('ok');
  });

  it('isolates malformed draft mutations, non-function onAccepted, rejecting async onAccepted, and malformed leaderInput appendInstructions per tap (Round 2 I2 + Round 3 Minor #2)', async () => {
    const fixture = await dispatcherFixture();
    let healthyHookRan = false;

    fixture.host.hooks.team.tap('i2-hardening', (team) => {
      team.hooks.leaderLaunch.tapPromise('bad-skills-null', async (draft) => {
        (draft as unknown as { skillSources: unknown }).skillSources = null;
      });
      team.hooks.leaderLaunch.tapPromise(
        'partial-skill-bad-instructions',
        async (draft) => {
          draft.skillSources.push({
            name: 'leaked-skill',
            path: '/tmp/must-not-leak',
            source: 'plugin:bad',
          });
          (draft as unknown as { instructions: unknown }).instructions = null;
        },
      );
      team.hooks.leaderLaunch.tapPromise(
        'bad-onAccepted-type',
        async (draft) => {
          draft.instructions.push('must-not-leak-bad-onAccepted');
          (draft as unknown as { onAccepted: unknown }).onAccepted = 42;
        },
      );
      team.hooks.leaderLaunch.tapPromise(
        'async-reject-onAccepted',
        async (draft) => {
          draft.instructions.push('accepted-despite-async-cb');
          draft.onAccepted = async () => {
            throw new Error('async onAccepted failure');
          };
        },
      );
      team.hooks.leaderInput.tapPromise('bad-append-null', async (ctx) => {
        (ctx as unknown as { appendInstructions: unknown }).appendInstructions =
          null;
      });
      team.hooks.leaderInput.tapPromise('healthy-input', async (ctx) => {
        healthyHookRan = true;
        ctx.appendInstructions.push('healthy-reminder');
      });
    });

    const created = await fixture.teams.createFromRequest(
      teamRequest('i2-team', 'Start'),
    );
    const rt = fixture.provider.runtimes[0]!;
    expect(rt.context.skillSources.some((s) => s.name === 'leaked-skill')).toBe(
      false,
    );
    expect(rt.context.systemPrompt?.append).not.toContain(
      'must-not-leak-bad-onAccepted',
    );
    expect(rt.context.systemPrompt?.append).toContain(
      'accepted-despite-async-cb',
    );
    rt.submissions[0]!.complete('done');

    const res = await fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'follow-up',
      deliverCompletionToDispatcher: false,
    });
    expect(res.status).toBe('submitted');
    expect(healthyHookRan).toBe(true);
    expect(rt.inputs.at(-1)).toContain('healthy-reminder');
    rt.submissions.at(-1)!.complete('ok');
  });

  it('guards TeamLeader plugin MCP delegates with team.assertOpen() as soon as dissolve begins', async () => {
    const provider = new ControlledRuntimeProvider();
    const stopGate = deferred<void>();
    provider.planNext({ stopBarrier: stopGate.promise, publishReady: true });
    const fixture = await dispatcherFixture({ provider });

    let toolCalls = 0;
    fixture.host.hooks.team.tap('guarded-plugin-mcp', (team) => {
      team.hooks.leaderLaunch.tapPromise('add-guarded', async (draft) => {
        draft.mcpServers.push({
          name: 'guarded',
          tools: [
            {
              descriptor: {
                name: 'ping',
                title: 'Ping',
                description: 'Ping test tool',
                inputSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {},
                },
              },
              execute: async () => {
                toolCalls += 1;
                return { ok: true, structured: { ok: true } };
              },
            },
          ],
        });
      });
    });

    const created = await fixture.teams.createFromRequest(
      teamRequest('guarded-mcp', 'Start leader'),
    );
    const rt = provider.runtimes[0]!;
    const token = mcpToken(rt.context.mcpServers, 'guarded');
    rt.submissions[0]!.complete('ready');

    // Before dissolve, invocation succeeds.
    await expect(
      fixture.mcpLeases.invoke(token, { name: 'ping', arguments: {} }),
    ).resolves.toEqual({ ok: true, structured: { ok: true } });
    expect(toolCalls).toBe(1);

    // Start dissolve; immediately (before closed write or lease revocation),
    // assertOpen() must reject any plugin MCP call without running execute.
    await fixture.teams.dissolve(created.team_name, {
      note: 'closing team',
      force: true,
    });
    const whileClosing = await fixture.mcpLeases.invoke(token, {
      name: 'ping',
      arguments: {},
    });
    expect(whileClosing.ok).toBe(false);
    if (!whileClosing.ok) {
      expect(whileClosing.message).toMatch(/closing|closed/i);
    }
    expect(toolCalls).toBe(1);

    stopGate.resolve();
  });

  it('rejects plugin MCP tools whose inputSchema uses a top-level combinator', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ publishReady: true });
    const fixture = await dispatcherFixture({ provider });
    let badAccepted = false;

    fixture.host.hooks.team.tap('bad-combinator-mcp', (team) => {
      team.hooks.leaderLaunch.tap('add-bad-combinator', (draft) => {
        draft.mcpServers.push({
          name: 'bad-combinator',
          tools: [
            {
              descriptor: {
                name: 'bad_tool',
                title: 'Bad Tool',
                description: 'Uses top-level allOf',
                inputSchema: {
                  type: 'object',
                  allOf: [{ required: ['x'] }],
                  properties: { x: { type: 'string' } },
                },
              },
              execute: async () => ({ ok: true, structured: {} }),
            },
          ],
        });
        draft.onAccepted = () => {
          badAccepted = true;
        };
      });
    });

    await fixture.teams.createFromRequest(
      teamRequest('bad-combinator-team', 'Start leader'),
    );
    const rt = provider.runtimes[0]!;
    expect(rt.context.mcpServers.map((s) => s.name)).not.toContain(
      'bad-combinator',
    );
    expect(badAccepted).toBe(false);
    rt.submissions[0]!.complete('done');
  });
});
