import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type {
  PluginMcpServer,
  TeamLeaderInputOrigin,
} from '@excitedjs/dreamux-types';

import { mustNonEmptyString, mustRecord } from '../src/command/payload.js';
import { CoreCommands } from '../src/command/registry.js';
import { DREAMUX_MCP_LEASE_ENV } from '../src/mcp/launch.js';
import { TeammateCollection } from '../src/service/agent/index.js';
import { RuntimeGeneration } from '../src/service/agent/runtime-generation.js';
import { AgentRuntimeStateStore } from '../src/service/agent/runtime-state.js';
import { teamCommands } from '../src/service/team/commands.js';
import { TeamClosedError } from '../src/service/team/errors.js';
import { TeamStore } from '../src/service/team/store.js';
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
          value: { pong: args['msg'] ?? 'ok' },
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

  it('refreshes live TeamLeader launch on leaderInput.refreshLaunch by directly stopping Gen 1 and preserving session_id', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'sess-leader-1', publishReady: true });
    provider.planNext({ continuity: 'resumed', publishReady: true });
    const fixture = await dispatcherFixture({ provider });

    let activated = false;
    let leaderNameSeen = '';
    fixture.host.hooks.team.tap('dynamic-refresh', (team) => {
      team.hooks.leaderInput.tapPromise('broken-tap', async (ctx) => {
        ctx.refreshLaunch = true;
        throw new Error('boom');
      });
      team.hooks.leaderInput.tapPromise('trigger', async (ctx) => {
        if (ctx.text.includes('activate dynamic')) {
          activated = true;
          ctx.refreshLaunch = true;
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

    // First turn is STILL active (unsettled). Submit refresh turn -> directly
    // stops generation 1 (settling Turn 1 as stopped), preserves session_id,
    // and launches generation 2 with the updated MCP server and instructions.
    const admission = await fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'Please activate dynamic now',
      deliverCompletionToDispatcher: false,
    });
    expect(admission.status).toBe('submitted');
    expect(firstRuntime.stopCount).toBe(1);
    await expect(
      firstRuntime.submissions[0]!.submission.settled,
    ).resolves.toEqual({ kind: 'stopped' });
    expect(provider.runtimes).toHaveLength(2);

    const secondRuntime = provider.runtimes[1]!;
    expect(secondRuntime.context.identity.sessionId).toBe('sess-leader-1');
    expect(secondRuntime.context.mcpServers.map((s) => s.name)).toContain(
      'dynamic',
    );
    expect(secondRuntime.context.systemPrompt?.append).toContain(
      'Dynamic server injected.',
    );
    expect(secondRuntime.inputs[0]).toContain('Please activate dynamic now');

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

  it.each(['composing launch options', 'tearing down the runtime'] as const)(
    'cancels a launch refresh when /stop interrupts while %s',
    async (phase) => {
      const composingLaunch = phase === 'composing launch options';
      const stoppingRuntime = phase === 'tearing down the runtime';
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
        .mockImplementationOnce(async () => ({ status: 'idle' }));
      originalTurn.complete('done');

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
      else await launchEntered.promise;
      // Post-commit onAccepted MUST NOT fire before recycleForLaunchRefresh commits.
      expect(acceptedOptions).toHaveBeenCalledTimes(0);
      expect(initial.stopCount).toBe(stoppingRuntime ? 1 : 0);

      const interrupt = team.interruptLeader();
      if (!stoppingRuntime) await interrupt;
      launchBarrier.resolve();
      stopBarrier.resolve();
      await expect(interrupt).resolves.toEqual({ status: 'interrupted' });
      await expect(refresh).resolves.toEqual({ status: 'stopped' });
      // `/stop` during `compose()` aborts cleanly before `recycleForLaunchRefresh`
      // starts (leaving Gen 1 untouched and skipping `onAccepted`); `/stop` after
      // `recycleForLaunchRefresh` already started finishes teardown and commits.
      expect(acceptedOptions).toHaveBeenCalledTimes(stoppingRuntime ? 1 : 0);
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

      const followup = await team.submitInput(
        { source: 'channel', text: 'ordinary follow-up' },
        'channel',
      );
      expect(followup.status).toBe('submitted');
      expect(provider.runtimes).toHaveLength(stoppingRuntime ? 2 : 1);
      const resumed = provider.runtimes.at(-1)!;
      const refreshedServer = resumed.context.mcpServers.some(
        (server) => server.name === 'refreshed',
      );
      expect(refreshedServer).toBe(stoppingRuntime);
      expect(
        resumed.context.systemPrompt?.append?.includes('refreshed launch'),
      ).toBe(stoppingRuntime);
      if (stoppingRuntime) {
        expect(resumed.context.identity.sessionId).toBe(
          'sess-interrupt-refresh',
        );
      }
      resumed.submissions.at(-1)!.complete('done');
    },
  );

  it('preserves Gen 1 eventLease so delayed native turn.ended(interrupted) closes the card when /stop cancels a refresh during compose() while Turn 1 is active', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'sess-compose-active', publishReady: true });
    const fixture = await dispatcherFixture({ provider, channel: true });
    const composeEntered = deferred<void>();
    const composeBarrier = deferred<void>();
    const acceptedOptions = vi.fn();
    fixture.releases.push(() => composeBarrier.resolve());
    let refreshing = false;
    fixture.host.hooks.team.tap('compose-active-stop', (team) => {
      team.hooks.leaderInput.tap('trigger', (ctx) => {
        if (ctx.text === 'refresh during active turn') {
          refreshing = true;
          ctx.refreshLaunch = true;
        }
      });
      team.hooks.leaderLaunch.tapPromise('hold-compose', async (draft) => {
        if (!refreshing) return;
        draft.onAccepted = acceptedOptions;
        composeEntered.resolve();
        await composeBarrier.promise;
      });
    });
    await fixture.host.start();
    const created = await fixture.teams.createFromRequest(
      teamRequest('compose-active-stop-team', 'Turn 1 actively running'),
    );
    const gen1 = provider.runtimes[0]!;
    const { receivedEvents } = fixture.channel.sessions.get('fixture-channel')!;
    const eventsBefore = receivedEvents.length;

    // Model Claude Code / Codex: runtime.interrupt() resolves `{ status: 'interrupted' }`
    // on control_response BEFORE native `result` -> `turn.ended('interrupted')` arrives.
    vi.spyOn(gen1.runtime, 'interrupt').mockImplementationOnce(async () => ({
      status: 'interrupted',
    }));

    const refreshPromise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'refresh during active turn',
      deliverCompletionToDispatcher: false,
    });
    await composeEntered.promise;

    // User sends /stop while Turn 1 is active and refresh is still in compose().
    await expect(
      fixture.teams.interruptLeader(created.team_name),
    ).resolves.toEqual({ status: 'interrupted' });

    // compose() finishes BEFORE Turn 1's delayed native turn.ended arrives.
    composeBarrier.resolve();
    await expect(refreshPromise).resolves.toEqual({ status: 'stopped' });
    // Must NOT have called recycleForLaunchRefresh() or silenced Gen 1's eventLease!
    expect(gen1.stopCount).toBe(0);
    expect(acceptedOptions).toHaveBeenCalledTimes(0);

    // Delayed native turn.ended('interrupted') arrives on Gen 1 and closes the card cleanly.
    gen1.context.events({
      kind: 'turn.ended',
      occurredAt: Date.now(),
      status: 'interrupted',
      reason: null,
    });
    gen1.submissions[0]!.stop();

    const ends = receivedEvents
      .slice(eventsBefore)
      .flatMap((e) =>
        e.kind === 'teammate.activity' &&
        e.teammateName === created.leader_name &&
        e.activity.kind === 'turn.ended'
          ? [{ status: e.activity.status, continues: e.continues }]
          : [],
      );
    expect(ends).toEqual([{ status: 'interrupted', continues: undefined }]);
  });

  it('moves AgentService to closing, skips onAccepted, and refuses reuse when stop fails during launch refresh', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({
      sessionId: 'sess-stuck',
      publishReady: true,
      stopFailures: [new Error('cannot terminate old runtime')],
    });
    const fixture = await dispatcherFixture({ provider });
    const acceptedRefresh = vi.fn();
    let refreshAttempted = false;

    fixture.host.hooks.team.tap('fail-refresh', (team) => {
      team.hooks.leaderInput.tapPromise('force-refresh', async (ctx) => {
        if (ctx.text.includes('refresh')) {
          refreshAttempted = true;
          ctx.refreshLaunch = true;
        }
      });
      team.hooks.leaderLaunch.tap('observe-accepted', (draft) => {
        if (!refreshAttempted) return;
        draft.onAccepted = acceptedRefresh;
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
    expect(acceptedRefresh).not.toHaveBeenCalled();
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

  it('keeps ordinary inputs non-blocking on normal turns (#63), holds ordinary inputs behind a refresh swap, and aborts cleanly on host close even if stop rejects (B5 & B6)', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({
      sessionId: 'sess-nb',
      publishReady: true,
      stopFailures: [new Error('stop failed while turn active')],
    });
    const fixture = await dispatcherFixture({ provider });

    const composeEntered = deferred<void>();
    const composeBarrier = deferred<void>();
    const hookGate = deferred<void>();
    fixture.releases.push(
      () => composeBarrier.resolve(),
      () => hookGate.resolve(),
    );
    let refreshing = false;
    fixture.host.hooks.team.tap('nb-refresh', (team) => {
      team.hooks.leaderInput.tapPromise('hook', async (ctx) => {
        if (ctx.text === 'trigger refresh') {
          refreshing = true;
          ctx.refreshLaunch = true;
        }
        if (ctx.text === 'delayed input') {
          await hookGate.promise;
          ctx.refreshLaunch = true;
        }
      });
      team.hooks.leaderLaunch.tapPromise('hold-compose', async () => {
        if (!refreshing) return;
        composeEntered.resolve();
        await composeBarrier.promise;
      });
    });

    const created = await fixture.teams.createFromRequest(
      teamRequest('nb-team', 'Initial active turn'),
    );
    const rt = provider.runtimes[0]!;
    expect(rt.submissions).toHaveLength(1);

    // (a) During a normal active turn with NO launch refresh, ordinary inputs
    // remain 100% non-blocking (#63).
    const nonBlockingOrdinary = await fixture.teams.submitToLeader(
      created.team_name,
      {
        source: 'channel',
        text: 'ordinary during normal active turn',
        deliverCompletionToDispatcher: false,
      },
    );
    expect(nonBlockingOrdinary.status).toBe('submitted');
    expect(
      rt.inputs.some((t) => t.includes('ordinary during normal active turn')),
    ).toBe(true);

    // (b) Once a launch refresh claims `swap`, a concurrent ordinary input
    // waits on `swap` instead of entering dying Gen 1.
    const refreshPromise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'trigger refresh',
      deliverCompletionToDispatcher: false,
    });
    await composeEntered.promise;

    const heldOrdinaryPromise = fixture.teams.submitToLeader(
      created.team_name,
      {
        source: 'channel',
        text: 'ordinary held during refresh swap',
        deliverCompletionToDispatcher: false,
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      rt.inputs.some((t) => t.includes('ordinary held during refresh swap')),
    ).toBe(false);

    // Also queue a delayed leaderInput that will resume only AFTER host.close() starts.
    const delayedPromise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'delayed input',
      deliverCompletionToDispatcher: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Host close runs while stop() fails leaving turns unsettled -> must NOT hang!
    const closePromise = fixture.host.close().catch((e: unknown) => e);
    await rt.stopStarted.promise;
    composeBarrier.resolve();
    hookGate.resolve();

    const closeErr = await closePromise;
    expect(closeErr).toBeInstanceOf(Error);
    const [refreshRes, heldOrdinaryRes, delayedRes] = await Promise.all([
      refreshPromise,
      heldOrdinaryPromise,
      delayedPromise,
    ]);
    expect(refreshRes.status).toBe('stopped');
    expect(heldOrdinaryRes.status).toBe('stopped');
    expect(delayedRes.status).toBe('stopped');
    expect(provider.runtimes).toHaveLength(1);
  });

  it('direct stop refresh: mid-turn refreshLaunch stops Gen 1 immediately without calling interrupt(), settles Turn 1 as stopped, and runs the refreshing input on Gen 2', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'sess-direct-stop-1', publishReady: true });
    provider.planNext({ continuity: 'resumed', publishReady: true });
    const fixture = await dispatcherFixture({ provider, channel: true });
    let refreshed = false;
    fixture.host.hooks.team.tap('direct-stop-basic', (team) => {
      team.hooks.leaderInput.tap('trigger', (ctx) => {
        if (ctx.text === 'swarm it') {
          ctx.refreshLaunch = true;
          refreshed = true;
        }
      });
      team.hooks.leaderLaunch.tap('add-mcp', (draft) => {
        if (!refreshed) return;
        draft.instructions.push('direct-stop-gen2');
        draft.mcpServers.push(pingServer('directstop'));
      });
    });
    await fixture.host.start();
    const created = await fixture.teams.createFromRequest(
      teamRequest('direct-stop-team', 'Long running Turn 1'),
    );
    const gen1 = provider.runtimes[0]!;
    const interruptSpy = vi.spyOn(gen1.runtime, 'interrupt');
    const { receivedEvents } = fixture.channel.sessions.get('fixture-channel')!;
    const eventsBefore = receivedEvents.length;

    const admitted = await fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'swarm it',
      deliverCompletionToDispatcher: false,
    });
    expect(admitted.status).toBe('submitted');
    expect(interruptSpy).toHaveBeenCalledTimes(0);
    expect(gen1.stopCount).toBe(1);
    await expect(gen1.submissions[0]!.submission.settled).resolves.toEqual({
      kind: 'stopped',
    });
    expect(provider.runtimes).toHaveLength(2);

    const gen2 = provider.runtimes[1]!;
    expect(gen2.context.identity.sessionId).toBe('sess-direct-stop-1');
    expect(gen2.context.mcpServers.some((s) => s.name === 'directstop')).toBe(
      true,
    );
    expect(gen2.inputs[0]).toContain('swarm it');

    gen2.context.events({
      kind: 'turn.ended',
      occurredAt: Date.now(),
      status: 'completed',
      reason: null,
    });
    gen2.submissions[0]!.complete('gen2 answer');

    const ends = receivedEvents
      .slice(eventsBefore)
      .flatMap((e) =>
        e.kind === 'teammate.activity' &&
        e.teammateName === created.leader_name &&
        e.activity.kind === 'turn.ended'
          ? [{ status: e.activity.status, continues: e.continues }]
          : [],
      );
    expect(ends).toEqual([{ status: 'completed', continues: undefined }]);
  });

  it('direct stop refresh: concurrent TeamMate completion arriving while refresh compose/stop is in flight never enters dying Gen 1 and lands cleanly on Gen 2', async () => {
    const provider = new ControlledRuntimeProvider();
    const stopBarrier = deferred<void>();
    provider.planNext({
      sessionId: 'sess-direct-comp',
      publishReady: true,
      stopBarrier: stopBarrier.promise,
    }); // leader Gen 1
    provider.planNext({ publishReady: true }); // member
    provider.planNext({ continuity: 'resumed', publishReady: true }); // leader Gen 2
    const fixture = await dispatcherFixture({ provider });
    fixture.releases.push(() => stopBarrier.resolve());

    fixture.host.hooks.team.tap('direct-stop-comp', (team) => {
      team.hooks.leaderInput.tap('trigger', (ctx) => {
        if (ctx.text === 'refresh leader now') ctx.refreshLaunch = true;
      });
    });

    const created = await fixture.teams.createFromRequest(
      teamRequest('direct-comp-team', 'Initial active leader turn'),
    );
    const leaderGen1 = provider.runtimes[0]!;
    const team = await fixture.teams.open(created.team_name);
    await team.teammates.spawn({
      name: 'helper',
      intent: 'finish during direct-stop refresh',
      prompt: 'compute',
    });
    const memberRuntime = provider.runtimes[1]!;

    const refreshPromise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'refresh leader now',
      deliverCompletionToDispatcher: false,
    });
    await leaderGen1.stopStarted.promise;

    // Member finishes while Gen 1 is stopping under `swap`.
    memberRuntime.submissions[0]!.complete('member result while stopping');
    await new Promise((resolve) => setTimeout(resolve, 25));
    // Must NOT have entered dying Gen 1!
    expect(leaderGen1.inputs).toHaveLength(1);

    stopBarrier.resolve();
    await expect(refreshPromise).resolves.toMatchObject({
      status: 'submitted',
    });

    const leaderGen2 = provider.runtimes[2]!;
    await vi.waitFor(() => {
      expect(
        leaderGen2.inputs.some((t) =>
          t.includes('member result while stopping'),
        ),
      ).toBe(true);
    });
    expect(leaderGen1.inputs).toHaveLength(1);
    expect(
      leaderGen2.inputs.some((t) => t.includes('refresh leader now')),
    ).toBe(true);
  });

  it('direct stop refresh: pending in-flight runtime.submit() ACK settled as stopped by Gen 1 stop() tags continues: true without closing Gen 2 card', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'sess-direct-ack', publishReady: true });
    provider.planNext({ continuity: 'resumed', publishReady: true });
    const fixture = await dispatcherFixture({ provider, channel: true });
    const submitEntered = deferred<void>();
    const pendingAck = deferred<{ status: 'stopped' }>();
    fixture.releases.push(() => pendingAck.resolve({ status: 'stopped' }));

    fixture.host.hooks.team.tap('direct-ack', (team) => {
      team.hooks.leaderInput.tap('trigger', (ctx) => {
        if (ctx.text === 'refresh while ack pending') ctx.refreshLaunch = true;
      });
    });

    await fixture.host.start();
    const created = await fixture.teams.createFromRequest(
      teamRequest('direct-ack-team', 'Initial'),
    );
    const gen1 = provider.runtimes[0]!;
    gen1.submissions[0]!.complete('init done');

    const { receivedEvents } = fixture.channel.sessions.get('fixture-channel')!;
    const eventsBefore = receivedEvents.length;

    vi.spyOn(gen1.runtime, 'submit').mockImplementationOnce(async () => {
      submitEntered.resolve();
      return pendingAck.promise;
    });
    const origStop = gen1.runtime.stop.bind(gen1.runtime);
    vi.spyOn(gen1.runtime, 'stop').mockImplementationOnce(async () => {
      // Real runtimes settle any pending submit() as stopped/ambiguous on stop().
      pendingAck.resolve({ status: 'stopped' });
      await origStop();
    });

    const turn1Promise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'turn 1 awaiting ack',
      deliverCompletionToDispatcher: false,
    });
    await submitEntered.promise;

    const refreshAdmission = await fixture.teams.submitToLeader(
      created.team_name,
      {
        source: 'channel',
        text: 'refresh while ack pending',
        deliverCompletionToDispatcher: false,
      },
    );
    await expect(turn1Promise).resolves.toEqual({ status: 'stopped' });
    expect(refreshAdmission.status).toBe('submitted');
    expect(provider.runtimes).toHaveLength(2);

    const gen2 = provider.runtimes[1]!;
    gen2.context.events({
      kind: 'turn.ended',
      occurredAt: Date.now(),
      status: 'completed',
      reason: null,
    });
    gen2.submissions[0]!.complete('gen2 done');

    const ends = receivedEvents
      .slice(eventsBefore)
      .flatMap((e) =>
        e.kind === 'teammate.activity' &&
        e.teammateName === created.leader_name &&
        e.activity.kind === 'turn.ended'
          ? [{ status: e.activity.status, continues: e.continues }]
          : [],
      );
    // Turn 1's stopped admission failure carries `continues: true` (because the
    // refresh submission was already queued/in-flight), so Gen 2's card stays open
    // and closes cleanly as `completed` with `continues: undefined`.
    expect(ends).toEqual([
      { status: 'failed', continues: true },
      { status: 'completed', continues: undefined },
    ]);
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
        return { ok: true as const, value: { value: this.#secret } };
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

  it('isolates malformed draft mutations, non-function onAccepted, rejecting async onAccepted, and non-boolean leaderInput refreshLaunch per tap (Round 2 I2 + Round 3 Minor #2)', async () => {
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
      team.hooks.leaderInput.tapPromise(
        'bad-refreshLaunch-type',
        async (ctx) => {
          (ctx as unknown as { refreshLaunch: unknown }).refreshLaunch = 'yes';
        },
      );
      team.hooks.leaderInput.tapPromise('healthy-input', async () => {
        healthyHookRan = true;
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
    expect(fixture.provider.runtimes).toHaveLength(1);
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
                return { ok: true, value: { ok: true } };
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
              execute: async () => ({ ok: true, value: {} }),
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

  it('never double-stops runtime or fires onAccepted when host stop races compose()', async () => {
    const provider = new ControlledRuntimeProvider();
    const stopBarrier = deferred<void>();
    const launchEntered = deferred<void>();
    const launchBarrier = deferred<void>();
    provider.planNext({
      sessionId: 'sess-stop-race',
      publishReady: true,
      stopBarrier: stopBarrier.promise,
    });
    const fixture = await dispatcherFixture({ provider });
    fixture.releases.push(
      () => launchBarrier.resolve(),
      () => stopBarrier.resolve(),
    );
    const acceptedRefresh = vi.fn();
    let refreshArmed = false;

    fixture.host.hooks.team.tap('stop-race', (team) => {
      team.hooks.leaderInput.tap('arm', (ctx) => {
        if (ctx.text === 'refresh during stop') {
          refreshArmed = true;
          ctx.refreshLaunch = true;
        }
      });
      team.hooks.leaderLaunch.tapPromise('hold', async (draft) => {
        if (!refreshArmed) return;
        draft.onAccepted = acceptedRefresh;
        launchEntered.resolve();
        await launchBarrier.promise;
      });
    });

    const created = await fixture.teams.createFromRequest(
      teamRequest('stop-race-team', 'Initial'),
    );
    const gen1 = provider.runtimes[0]!;
    gen1.submissions[0]!.complete('ready');

    const refreshPromise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'refresh during stop',
      deliverCompletionToDispatcher: false,
    });
    await launchEntered.promise;

    // Begin host stop while compose() is suspended; stop() is now in flight.
    const hostClosePromise = fixture.host.close();
    await gen1.stopStarted.promise;

    // Resume compose() while gen1.stop() is STILL in flight, then finish stop().
    launchBarrier.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gen1.stopCount).toBe(1);
    stopBarrier.resolve();

    await hostClosePromise;
    await expect(refreshPromise).resolves.toEqual({ status: 'stopped' });
    expect(gen1.stopCount).toBe(1);
    expect(acceptedRefresh).not.toHaveBeenCalled();
    expect(provider.runtimes).toHaveLength(1);
  });

  it('projects retiring Turn 1 turn.ended (completed and failed) with continues: true while refresh is composing so Gen 2 completion or failure finishes cleanly', async () => {
    for (const scenario of [
      {
        slug: 'wait-end-ok',
        turn1Status: 'completed' as const,
        turn1Reason: null,
        failGen2Start: false,
      },
      {
        slug: 'wait-end-gen1-fail',
        turn1Status: 'failed' as const,
        turn1Reason: 'upstream error',
        failGen2Start: false,
      },
      {
        slug: 'wait-end-gen2-fail',
        turn1Status: 'failed' as const,
        turn1Reason: 'upstream error',
        failGen2Start: true,
      },
    ]) {
      const provider = new ControlledRuntimeProvider();
      provider.planNext({ sessionId: 'sess-wait-end', publishReady: true });
      provider.planNext({ continuity: 'resumed', publishReady: true });
      const fixture = await dispatcherFixture({ provider, channel: true });
      const composeEntered = deferred<void>();
      const composeBarrier = deferred<void>();
      fixture.releases.push(() => composeBarrier.resolve());
      let refreshing = false;
      fixture.host.hooks.team.tap('continues-wait-end', (team) => {
        team.hooks.leaderInput.tap('trigger', (ctx) => {
          if (ctx.text === 'refresh while busy') {
            refreshing = true;
            ctx.refreshLaunch = true;
          }
        });
        team.hooks.leaderLaunch.tapPromise('hold-compose', async () => {
          if (!refreshing) return;
          composeEntered.resolve();
          await composeBarrier.promise;
        });
      });
      await fixture.host.start();
      const created = await fixture.teams.createFromRequest(
        teamRequest(scenario.slug, 'Initial turn'),
      );
      const gen1 = provider.runtimes[0]!;
      if (scenario.failGen2Start) {
        const originalCreate = provider.createRuntime.bind(provider);
        vi.spyOn(provider, 'createRuntime').mockImplementationOnce(
          async (context) => {
            const runtime = await originalCreate(context);
            return {
              ...runtime,
              start: async () => {
                throw new Error('gen2 boot failed');
              },
            };
          },
        );
      }
      const { receivedEvents } =
        fixture.channel.sessions.get('fixture-channel')!;
      const turnEnds = () =>
        receivedEvents.flatMap((event) =>
          event.kind === 'teammate.activity' &&
          event.teammateName === created.leader_name &&
          event.activity.kind === 'turn.ended'
            ? [
                {
                  status: event.activity.status,
                  reason: event.activity.reason,
                  continues: event.continues,
                },
              ]
            : [],
        );

      const refreshPromise = fixture.teams.submitToLeader(created.team_name, {
        source: 'channel',
        text: 'refresh while busy',
        deliverCompletionToDispatcher: false,
      });
      await composeEntered.promise;

      // Turn 1 emits its natural turn.ended while the refresh is composing.
      // Core projects it with `continues: true` (preserving any failure reason)
      // instead of dropping it or closing the queued turn's display surface.
      gen1.context.events({
        kind: 'turn.ended',
        occurredAt: Date.now(),
        status: scenario.turn1Status,
        reason: scenario.turn1Reason,
      });
      expect(turnEnds()).toEqual([
        {
          status: scenario.turn1Status,
          reason: scenario.turn1Reason,
          continues: true,
        },
      ]);

      if (scenario.turn1Status === 'failed') {
        gen1.submissions[0]!.fail(new Error(scenario.turn1Reason!));
      } else {
        gen1.submissions[0]!.complete('turn 1 finished');
      }
      composeBarrier.resolve();

      if (scenario.failGen2Start) {
        await expect(refreshPromise).rejects.toThrow(/gen2 boot failed/);
        expect(turnEnds()).toEqual([
          {
            status: scenario.turn1Status,
            reason: scenario.turn1Reason,
            continues: true,
          },
          {
            status: 'failed',
            reason: 'gen2 boot failed',
            continues: undefined,
          },
        ]);
      } else {
        const admission = await refreshPromise;
        expect(admission.status).toBe('submitted');
        expect(turnEnds()).toEqual([
          {
            status: scenario.turn1Status,
            reason: scenario.turn1Reason,
            continues: true,
          },
        ]);
        const gen2 = provider.runtimes[1]!;
        gen2.context.events({
          kind: 'turn.ended',
          occurredAt: Date.now(),
          status: 'completed',
          reason: null,
        });
        gen2.submissions[0]!.complete('turn 2 finished');
        expect(turnEnds()).toEqual([
          {
            status: scenario.turn1Status,
            reason: scenario.turn1Reason,
            continues: true,
          },
          { status: 'completed', reason: null, continues: undefined },
        ]);
      }
    }
  });

  it('settles a continued display as completed when replacement runtime returns appended without an active turn, while leaving busy appended turns open', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'sess-appended-idle', publishReady: true });
    provider.planNext({
      continuity: 'resumed',
      publishReady: true,
      // Models a runtime such as Pi returning `{ status: 'appended' }` when an
      // extension handles an input directly on an idle runtime with no turn.
      delayedAdmission: Promise.resolve({ status: 'appended' }),
    });
    const fixture = await dispatcherFixture({ provider, channel: true });
    const composeEntered = deferred<void>();
    const composeBarrier = deferred<void>();
    fixture.releases.push(() => composeBarrier.resolve());
    let refreshing = false;
    fixture.host.hooks.team.tap('appended-refresh', (team) => {
      team.hooks.leaderInput.tap('trigger', (ctx) => {
        if (ctx.text === 'refresh into handled') {
          refreshing = true;
          ctx.refreshLaunch = true;
        }
      });
      team.hooks.leaderLaunch.tapPromise('hold-compose', async () => {
        if (!refreshing) return;
        composeEntered.resolve();
        await composeBarrier.promise;
      });
    });
    await fixture.host.start();
    const created = await fixture.teams.createFromRequest(
      teamRequest('appended-idle-team', 'Initial active turn'),
    );
    const gen1 = provider.runtimes[0]!;
    const { receivedEvents } = fixture.channel.sessions.get('fixture-channel')!;
    const turnEnds = () =>
      receivedEvents.flatMap((event) =>
        event.kind === 'teammate.activity' &&
        event.teammateName === created.leader_name &&
        event.activity.kind === 'turn.ended'
          ? [
              {
                status: event.activity.status,
                reason: event.activity.reason,
                continues: event.continues,
              },
            ]
          : [],
      );

    // Queue refresh while Turn 1 is active; hold compose so Gen 1 emits its natural turn.ended first.
    const refreshPromise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'refresh into handled',
      deliverCompletionToDispatcher: false,
    });
    await composeEntered.promise;

    // Gen 1 emits its natural turn.ended (`continues: true`) and settles.
    gen1.context.events({
      kind: 'turn.ended',
      occurredAt: Date.now(),
      status: 'completed',
      reason: null,
    });
    gen1.submissions[0]!.complete('turn 1 finished');
    composeBarrier.resolve();

    // Gen 2 returns `{ status: 'appended' }` with no unsettled turn -> Core
    // settles the continued surface with a final non-continues completed end.
    await expect(refreshPromise).resolves.toEqual({ status: 'appended' });
    expect(turnEnds()).toEqual([
      { status: 'completed', reason: null, continues: true },
      { status: 'completed', reason: null, continues: undefined },
    ]);

    // Contrast: when a turn IS unsettled on Gen 2, an `appended` follow-up must
    // NOT prematurely project `turn.ended` — the active turn closes it natively.
    const gen2 = provider.runtimes[1]!;
    const busyStart = await fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'start active turn on gen2',
      deliverCompletionToDispatcher: false,
    });
    expect(busyStart.status).toBe('submitted');

    vi.spyOn(gen2.runtime, 'submit').mockImplementationOnce(async () => ({
      status: 'appended',
    }));
    const busyFollowUp = await fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'busy follow-up appended to active turn',
      deliverCompletionToDispatcher: false,
    });
    expect(busyFollowUp).toEqual({ status: 'appended' });
    expect(turnEnds()).toHaveLength(2);

    // Only when the active turn itself ends does the final turn.ended appear.
    gen2.context.events({
      kind: 'turn.ended',
      occurredAt: Date.now(),
      status: 'completed',
      reason: null,
    });
    gen2.submissions[0]!.complete('gen2 active done');
    expect(turnEnds()).toEqual([
      { status: 'completed', reason: null, continues: true },
      { status: 'completed', reason: null, continues: undefined },
      { status: 'completed', reason: null, continues: undefined },
    ]);
  });

  it('keeps Core event stream self-consistent across concurrent appended admissions, pre-projection hooks, and synchronous turn completion', async () => {
    // Case 1: C already passed projectInput (waiting in launchRefresh) while B
    // settles as idle `{ status: 'appended' }` -> B emits NO synthetic completed
    // end; C's final turn.ended closes the stream.
    {
      const provider = new ControlledRuntimeProvider();
      provider.planNext({ sessionId: 'sess-case1', publishReady: true });
      provider.planNext({ continuity: 'resumed', publishReady: true });
      const fixture = await dispatcherFixture({ provider, channel: true });
      const bSubmitStarted = deferred<void>();
      const bSubmitRelease = deferred<void>();
      fixture.releases.push(() => bSubmitRelease.resolve());

      fixture.host.hooks.team.tap('case1-refresh', (team) => {
        team.hooks.leaderInput.tap('trigger-c', (ctx) => {
          if (ctx.text === 'input C refresh') ctx.refreshLaunch = true;
        });
      });
      await fixture.host.start();
      const created = await fixture.teams.createFromRequest(
        teamRequest('case1-queued', 'Initial'),
      );
      const gen1 = provider.runtimes[0]!;
      gen1.submissions[0]!.complete('init done');

      const { receivedEvents } =
        fixture.channel.sessions.get('fixture-channel')!;
      const eventsBefore = receivedEvents.length;
      const leaderEvents = () =>
        receivedEvents
          .slice(eventsBefore)
          .filter(
            (e) =>
              (e.kind === 'teammate.input' || e.kind === 'teammate.activity') &&
              e.teammateName === created.leader_name,
          );

      // Hold B's runtime.submit so C enters projectInput + LaunchRefreshGate
      // while B is still in flight (then B resolves as `{ status: 'appended' }`).
      vi.spyOn(gen1.runtime, 'submit').mockImplementationOnce(async () => {
        bSubmitStarted.resolve();
        await bSubmitRelease.promise;
        return { status: 'appended' };
      });
      const bPromise = fixture.teams.submitToLeader(created.team_name, {
        source: 'channel',
        text: 'input B appended',
        deliverCompletionToDispatcher: false,
      });
      await bSubmitStarted.promise;

      const cPromise = fixture.teams.submitToLeader(created.team_name, {
        source: 'channel',
        text: 'input C refresh',
        deliverCompletionToDispatcher: false,
      });
      await vi.waitFor(() =>
        expect(
          leaderEvents().some(
            (e) =>
              e.kind === 'teammate.input' && e.content === 'input C refresh',
          ),
        ).toBe(true),
      );

      // Release B as idle `appended` while C is already announced and queued.
      bSubmitRelease.resolve();
      await expect(bPromise).resolves.toEqual({ status: 'appended' });

      // C proceeds onto Gen 2 and finishes.
      const cAdmission = await cPromise;
      expect(cAdmission.status).toBe('submitted');
      const turnEndsBeforeCFinishes = leaderEvents().filter(
        (e) =>
          e.kind === 'teammate.activity' && e.activity.kind === 'turn.ended',
      );
      expect(turnEndsBeforeCFinishes).toEqual([]);

      const gen2 = provider.runtimes[1]!;
      gen2.context.events({
        kind: 'turn.ended',
        occurredAt: Date.now(),
        status: 'completed',
        reason: null,
      });
      gen2.submissions[0]!.complete('C done');

      const turnEnds = leaderEvents().flatMap((e) =>
        e.kind === 'teammate.activity' && e.activity.kind === 'turn.ended'
          ? [{ status: e.activity.status, continues: e.continues }]
          : [],
      );
      expect(turnEnds).toEqual([{ status: 'completed', continues: undefined }]);
    }

    // Case 2: C is still suspended inside leaderInput (BEFORE projectInput(C))
    // while B settles as idle `{ status: 'appended' }`. Core closes B cleanly
    // BEFORE C is announced — and even if C is refused (TeamClosedError), B is
    // already closed with zero stream leak.
    {
      const provider = new ControlledRuntimeProvider();
      provider.planNext({ publishReady: true });
      const fixture = await dispatcherFixture({ provider, channel: true });
      const cHookEntered = deferred<void>();
      const cHookRelease = deferred<void>();
      fixture.releases.push(() => cHookRelease.resolve());

      fixture.host.hooks.team.tap('case2-pre-project', (team) => {
        team.hooks.leaderInput.tapPromise('hold-c', async (ctx) => {
          if (ctx.text === 'input C blocked') {
            cHookEntered.resolve();
            await cHookRelease.promise;
          }
        });
      });
      await fixture.host.start();
      const created = await fixture.teams.createFromRequest(
        teamRequest('case2-pre-project', 'Initial'),
      );
      const gen1 = provider.runtimes[0]!;
      gen1.submissions[0]!.complete('init done');

      const { receivedEvents } =
        fixture.channel.sessions.get('fixture-channel')!;
      const eventsBefore = receivedEvents.length;
      const leaderTimeline = () =>
        receivedEvents.slice(eventsBefore).flatMap((e) => {
          if (
            e.kind === 'teammate.input' &&
            e.teammateName === created.leader_name
          ) {
            return [`input:${e.content}`];
          }
          if (
            e.kind === 'teammate.activity' &&
            e.teammateName === created.leader_name &&
            e.activity.kind === 'turn.ended'
          ) {
            return [`end:${e.activity.status}:${String(e.continues ?? false)}`];
          }
          return [];
        });

      // Start C so it pauses inside leaderInput (before projectInput(C)).
      const cPromise = fixture.teams.submitToLeader(created.team_name, {
        source: 'channel',
        text: 'input C blocked',
        deliverCompletionToDispatcher: false,
      });
      await cHookEntered.promise;

      // B runs and settles as idle `{ status: 'appended' }` while C has NOT
      // entered projectInput yet -> B closes cleanly right away.
      vi.spyOn(gen1.runtime, 'submit').mockImplementationOnce(async () => ({
        status: 'appended',
      }));
      await expect(
        fixture.teams.submitToLeader(created.team_name, {
          source: 'channel',
          text: 'input B idle',
          deliverCompletionToDispatcher: false,
        }),
      ).resolves.toEqual({ status: 'appended' });
      expect(leaderTimeline()).toEqual([
        'input:input B idle',
        'end:completed:false',
      ]);

      // Dissolve Team before releasing C -> C throws TeamClosedError without
      // ever announcing input C; B's stream is already cleanly closed.
      await fixture.teams.dissolve(created.team_name, {
        note: 'closing before C',
        force: true,
      });
      cHookRelease.resolve();
      await expect(cPromise).rejects.toBeInstanceOf(TeamClosedError);
      expect(leaderTimeline()).toEqual([
        'input:input B idle',
        'end:completed:false',
      ]);
    }

    // Case 3: A fast synchronous turn completing inside `runtime.submit()` MUST
    // NOT see its own queued work token or emit a spurious `continues: true`.
    {
      const provider = new ControlledRuntimeProvider();
      provider.planNext({ publishReady: true });
      const fixture = await dispatcherFixture({ provider, channel: true });
      await fixture.host.start();
      const created = await fixture.teams.createFromRequest(
        teamRequest('case3-sync-turn', 'Initial'),
      );
      const gen1 = provider.runtimes[0]!;
      gen1.submissions[0]!.complete('init done');

      const { receivedEvents } =
        fixture.channel.sessions.get('fixture-channel')!;
      const eventsBefore = receivedEvents.length;

      const originalSubmit = gen1.runtime.submit.bind(gen1.runtime);
      vi.spyOn(gen1.runtime, 'submit').mockImplementationOnce(async (input) => {
        // Emit turn.ended synchronously inside runtime.submit() before returning.
        gen1.context.events({
          kind: 'turn.ended',
          occurredAt: Date.now(),
          status: 'completed',
          reason: null,
        });
        const admitted = await originalSubmit(input);
        gen1.submissions.at(-1)!.complete('instant');
        return admitted;
      });

      const admitted = await fixture.teams.submitToLeader(created.team_name, {
        source: 'channel',
        text: 'instant turn',
        deliverCompletionToDispatcher: false,
      });
      expect(admitted.status).toBe('submitted');

      const ends = receivedEvents
        .slice(eventsBefore)
        .flatMap((e) =>
          e.kind === 'teammate.activity' &&
          e.teammateName === created.leader_name &&
          e.activity.kind === 'turn.ended'
            ? [{ status: e.activity.status, continues: e.continues }]
            : [],
        );
      expect(ends).toEqual([{ status: 'completed', continues: undefined }]);
    }
  });

  it('releases pending refresh queued-work tokens synchronously on host stop so the runtime stop turn.ended(interrupted) is not tagged continues', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'sess-stop-continues', publishReady: true });
    const fixture = await dispatcherFixture({ provider, channel: true });
    const composeEntered = deferred<void>();
    const composeBarrier = deferred<void>();
    fixture.releases.push(() => composeBarrier.resolve());
    let refreshing = false;
    fixture.host.hooks.team.tap('stop-continues', (team) => {
      team.hooks.leaderInput.tap('arm-c', (ctx) => {
        if (ctx.text === 'input C refresh') {
          refreshing = true;
          ctx.refreshLaunch = true;
        }
      });
      team.hooks.leaderLaunch.tapPromise('hold-compose', async () => {
        if (!refreshing) return;
        composeEntered.resolve();
        await composeBarrier.promise;
      });
    });
    await fixture.host.start();
    const created = await fixture.teams.createFromRequest(
      teamRequest('stop-continues-team', 'Turn B active'),
    );
    const gen1 = provider.runtimes[0]!;
    const { receivedEvents } = fixture.channel.sessions.get('fixture-channel')!;
    const eventsBefore = receivedEvents.length;

    // Queue C past projectInput into LaunchRefreshGate while B is still running.
    const cPromise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'input C refresh',
      deliverCompletionToDispatcher: false,
    });
    await composeEntered.promise;

    // Model Pi's `closeForStop`: runtime.stop() synchronously emits
    // `turn.ended(interrupted, 'runtime stopped')` before stopping submissions.
    const originalStop = gen1.runtime.stop.bind(gen1.runtime);
    vi.spyOn(gen1.runtime, 'stop').mockImplementationOnce(async () => {
      gen1.context.events({
        kind: 'turn.ended',
        occurredAt: Date.now(),
        status: 'interrupted',
        reason: 'runtime stopped',
      });
      composeBarrier.resolve();
      await originalStop();
    });

    await fixture.host.close();
    await expect(cPromise).resolves.toEqual({ status: 'stopped' });

    const ends = receivedEvents.slice(eventsBefore).flatMap((e) =>
      e.kind === 'teammate.activity' &&
      e.teammateName === created.leader_name &&
      e.activity.kind === 'turn.ended'
        ? [
            {
              status: e.activity.status,
              reason: e.activity.reason,
              continues: e.continues,
            },
          ]
        : [],
    );
    // First terminal is the runtime's own `interrupted` WITHOUT `continues: true`,
    // so an open card closes as interrupted rather than remaining open for C's
    // aborted `stopped` failure to turn host shutdown into a RUN_ERROR.
    expect(ends[0]).toEqual({
      status: 'interrupted',
      reason: 'runtime stopped',
      continues: undefined,
    });
  });

  it('tags a failed pre-ACK admission with continues: true while another overlapping admission is still in flight, then closes cleanly when the last admission fails', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ publishReady: true });
    const fixture = await dispatcherFixture({ provider, channel: true });
    const bEntered = deferred<void>();
    const bRelease = deferred<void>();
    const cEntered = deferred<void>();
    const cRelease = deferred<void>();
    fixture.releases.push(
      () => bRelease.resolve(),
      () => cRelease.resolve(),
    );
    await fixture.host.start();
    const created = await fixture.teams.createFromRequest(
      teamRequest('overlap-fail-team', 'Initial'),
    );
    const gen1 = provider.runtimes[0]!;
    gen1.submissions[0]!.complete('ready');

    const { receivedEvents } = fixture.channel.sessions.get('fixture-channel')!;
    const eventsBefore = receivedEvents.length;
    const turnEnds = () =>
      receivedEvents.slice(eventsBefore).flatMap((e) =>
        e.kind === 'teammate.activity' &&
        e.teammateName === created.leader_name &&
        e.activity.kind === 'turn.ended'
          ? [
              {
                status: e.activity.status,
                reason: e.activity.reason,
                continues: e.continues,
              },
            ]
          : [],
      );

    let call = 0;
    vi.spyOn(gen1.runtime, 'submit').mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        bEntered.resolve();
        await bRelease.promise;
        return { status: 'failed', error: new Error('B rejected') };
      }
      cEntered.resolve();
      await cRelease.promise;
      return { status: 'failed', error: new Error('C rejected') };
    });

    // Both B and C pass projectInput and enter runtime.submit() before either ACKs.
    const bPromise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'input B',
      deliverCompletionToDispatcher: false,
    });
    await bEntered.promise;
    const cPromise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'input C',
      deliverCompletionToDispatcher: false,
    });
    await cEntered.promise;

    // B fails while C is still in flight -> continues: true keeps the card alive.
    bRelease.resolve();
    await expect(bPromise).resolves.toMatchObject({ status: 'failed' });
    expect(turnEnds()).toEqual([
      { status: 'failed', reason: 'B rejected', continues: true },
    ]);

    // C then fails with nothing else queued or unsettled -> closes without continues.
    cRelease.resolve();
    await expect(cPromise).resolves.toMatchObject({ status: 'failed' });
    expect(turnEnds()).toEqual([
      { status: 'failed', reason: 'B rejected', continues: true },
      { status: 'failed', reason: 'C rejected', continues: undefined },
    ]);
  });

  it('does not tag a failed follow-up admission with continues: true merely because an earlier retained turn is still running', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ publishReady: true });
    const fixture = await dispatcherFixture({ provider, channel: true });
    await fixture.host.start();
    const created = await fixture.teams.createFromRequest(
      teamRequest('retained-turn-fail-team', 'Turn B still running'),
    );
    const gen1 = provider.runtimes[0]!;
    // Turn B is submitted and retained (inFlightAdmissions === 0, retainedTurns.size === 1).
    expect(gen1.submissions).toHaveLength(1);

    const { receivedEvents } = fixture.channel.sessions.get('fixture-channel')!;
    const eventsBefore = receivedEvents.length;

    vi.spyOn(gen1.runtime, 'submit').mockImplementationOnce(async () => ({
      status: 'failed',
      error: new Error('C failed while B runs'),
    }));

    const failedFollowUp = await fixture.teams.submitToLeader(
      created.team_name,
      {
        source: 'channel',
        text: 'follow-up C',
        deliverCompletionToDispatcher: false,
      },
    );
    expect(failedFollowUp).toMatchObject({ status: 'failed' });

    const ends = receivedEvents.slice(eventsBefore).flatMap((e) =>
      e.kind === 'teammate.activity' &&
      e.teammateName === created.leader_name &&
      e.activity.kind === 'turn.ended'
        ? [
            {
              status: e.activity.status,
              reason: e.activity.reason,
              continues: e.continues,
            },
          ]
        : [],
    );
    expect(ends).toEqual([
      {
        status: 'failed',
        reason: 'C failed while B runs',
        continues: undefined,
      },
    ]);

    gen1.submissions[0]!.complete('B done');
  });

  it('clears non-refresh queued work paused in state.update({ intent }) on host stop so native stop turn.ended(interrupted) is not tagged continues', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ publishReady: true });
    const fixture = await dispatcherFixture({ provider, channel: true });
    const updateEntered = deferred<void>();
    const updateRelease = deferred<void>();
    fixture.releases.push(() => updateRelease.resolve());

    await fixture.host.start();
    const created = await fixture.teams.createFromRequest(
      teamRequest('nonrefresh-stop-team', 'Turn B active'),
    );
    const gen1 = provider.runtimes[0]!;
    const { receivedEvents } = fixture.channel.sessions.get('fixture-channel')!;
    const eventsBefore = receivedEvents.length;

    const origUpdate = AgentRuntimeStateStore.prototype.update;
    const updateSpy = vi
      .spyOn(AgentRuntimeStateStore.prototype, 'update')
      .mockImplementation(async function (this: AgentRuntimeStateStore, patch) {
        if (patch.intent === 'non-refresh intent') {
          updateEntered.resolve();
          await updateRelease.promise;
        }
        return origUpdate.call(this, patch);
      });

    try {
      // Non-refresh C carries `intent`, passes projectInput, and pauses in state.update.
      const cPromise = fixture.teams.submitToLeader(created.team_name, {
        source: 'channel',
        text: 'input C with intent',
        intent: 'non-refresh intent',
        deliverCompletionToDispatcher: false,
      });
      await updateEntered.promise;

      const originalStop = gen1.runtime.stop.bind(gen1.runtime);
      vi.spyOn(gen1.runtime, 'stop').mockImplementationOnce(async () => {
        gen1.context.events({
          kind: 'turn.ended',
          occurredAt: Date.now(),
          status: 'interrupted',
          reason: 'runtime stopped',
        });
        updateRelease.resolve();
        await originalStop();
      });

      await fixture.host.close();
      await expect(cPromise).resolves.toEqual({ status: 'stopped' });

      const ends = receivedEvents.slice(eventsBefore).flatMap((e) =>
        e.kind === 'teammate.activity' &&
        e.teammateName === created.leader_name &&
        e.activity.kind === 'turn.ended'
          ? [
              {
                status: e.activity.status,
                reason: e.activity.reason,
                continues: e.continues,
              },
            ]
          : [],
      );
      expect(ends[0]).toEqual({
        status: 'interrupted',
        reason: 'runtime stopped',
        continues: undefined,
      });
    } finally {
      updateSpy.mockRestore();
    }
  });

  it('handles /stop arriving right after launch-refresh swap starts Gen 2 as interrupted rather than failed', async () => {
    const provider = new ControlledRuntimeProvider();
    const gen2StartBarrier = deferred<void>();
    provider.planNext({ sessionId: 'sess-post-swap-stop', publishReady: true });
    provider.planNext({
      continuity: 'resumed',
      publishReady: true,
      startBarrier: gen2StartBarrier.promise,
    });
    const fixture = await dispatcherFixture({ provider, channel: true });
    fixture.releases.push(() => gen2StartBarrier.resolve());

    fixture.host.hooks.team.tap('post-swap-stop', (team) => {
      team.hooks.leaderInput.tap('trigger', (ctx) => {
        if (ctx.text === 'trigger refresh') ctx.refreshLaunch = true;
      });
    });
    await fixture.host.start();
    const created = await fixture.teams.createFromRequest(
      teamRequest('post-swap-stop-team', 'Initial'),
    );
    const gen1 = provider.runtimes[0]!;
    gen1.submissions[0]!.complete('init done');

    const { receivedEvents } = fixture.channel.sessions.get('fixture-channel')!;
    const eventsBefore = receivedEvents.length;

    // Resolve the Team handle upfront so `team.interruptLeader()` enters
    // `AgentService.interrupt()` synchronously inside `deps.beginStart()` ->
    // `RuntimeGeneration.ensureStarted()` for Gen 2 — the exact window right
    // after `performSwap` commits and before `runInterruptibleRefresh` unwinds.
    const team = await fixture.teams.open(created.team_name);
    let interruptPromise: Promise<unknown> | null = null;
    const origEnsureStarted = RuntimeGeneration.prototype.ensureStarted;
    const startSpy = vi
      .spyOn(RuntimeGeneration.prototype, 'ensureStarted')
      .mockImplementationOnce(function (this: RuntimeGeneration, wake) {
        const started = origEnsureStarted.call(this, wake);
        interruptPromise = team.interruptLeader();
        return started;
      });

    try {
      const refreshPromise = fixture.teams.submitToLeader(created.team_name, {
        source: 'channel',
        text: 'trigger refresh',
        deliverCompletionToDispatcher: false,
      });
      await vi.waitFor(() => expect(interruptPromise).not.toBeNull());
      gen2StartBarrier.resolve();

      await expect(interruptPromise!).resolves.toEqual({
        status: 'interrupted',
      });
      await expect(refreshPromise).resolves.toEqual({ status: 'stopped' });
    } finally {
      startSpy.mockRestore();
    }

    const leaderActivities = receivedEvents
      .slice(eventsBefore)
      .flatMap((e) =>
        e.kind === 'teammate.activity' && e.teammateName === created.leader_name
          ? [e]
          : [],
      );
    expect(
      leaderActivities.some((e) => e.activity.kind === 'turn.interrupted'),
    ).toBe(true);
    const ends = leaderActivities.flatMap((e) =>
      e.activity.kind === 'turn.ended'
        ? [{ status: e.activity.status, continues: e.continues }]
        : [],
    );
    expect(ends).toEqual([{ status: 'interrupted', continues: undefined }]);
  });

  it('does not emit a phantom turn.interrupted card when an active turn finishes naturally during /stop of a queued refresh', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'sess-natural-race', publishReady: true });
    const fixture = await dispatcherFixture({ provider, channel: true });
    const composeEntered = deferred<void>();
    const composeBarrier = deferred<void>();
    fixture.releases.push(() => composeBarrier.resolve());
    let refreshing = false;
    fixture.host.hooks.team.tap('natural-race', (team) => {
      team.hooks.leaderInput.tap('arm-c', (ctx) => {
        if (ctx.text === 'queued refresh C') {
          refreshing = true;
          ctx.refreshLaunch = true;
        }
      });
      team.hooks.leaderLaunch.tapPromise('hold-compose', async () => {
        if (!refreshing) return;
        composeEntered.resolve();
        await composeBarrier.promise;
      });
    });
    await fixture.host.start();
    const created = await fixture.teams.createFromRequest(
      teamRequest('natural-race-team', 'Turn B active'),
    );
    const gen1 = provider.runtimes[0]!;
    const { receivedEvents } = fixture.channel.sessions.get('fixture-channel')!;
    const eventsBefore = receivedEvents.length;

    // Queue refresh C while Turn B is running; pause inside compose() before Gen 1 stops.
    const cPromise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'queued refresh C',
      deliverCompletionToDispatcher: false,
    });
    await composeEntered.promise;

    // Turn B finishes naturally right before Gen 1's interrupt() observes idle.
    vi.spyOn(gen1.runtime, 'interrupt').mockImplementationOnce(async () => {
      gen1.context.events({
        kind: 'turn.ended',
        occurredAt: Date.now(),
        status: 'completed',
        reason: null,
      });
      gen1.submissions[0]!.complete('B finished naturally');
      return { status: 'idle' };
    });

    const interruptPromise = fixture.teams.interruptLeader(created.team_name);
    await expect(interruptPromise).resolves.toEqual({ status: 'interrupted' });
    composeBarrier.resolve();
    await expect(cPromise).resolves.toEqual({ status: 'stopped' });

    const leaderActivities = receivedEvents
      .slice(eventsBefore)
      .flatMap((e) =>
        e.kind === 'teammate.activity' && e.teammateName === created.leader_name
          ? [e]
          : [],
      );
    expect(
      leaderActivities.some((e) => e.activity.kind === 'turn.interrupted'),
    ).toBe(false);
    const ends = leaderActivities.flatMap((e) =>
      e.activity.kind === 'turn.ended'
        ? [{ status: e.activity.status, continues: e.continues }]
        : [],
    );
    expect(ends).toEqual([{ status: 'completed', continues: undefined }]);
  });

  it('delivers a concurrent member completion to Gen 2 instead of dropping it during launch refresh', async () => {
    const provider = new ControlledRuntimeProvider();
    const stopBarrier = deferred<void>();
    provider.planNext({
      sessionId: 'sess-comp-leader',
      publishReady: true,
      stopBarrier: stopBarrier.promise,
    }); // leader gen1
    provider.planNext({ publishReady: true }); // member
    provider.planNext({ continuity: 'resumed', publishReady: true }); // leader gen2
    const fixture = await dispatcherFixture({ provider });
    fixture.releases.push(() => stopBarrier.resolve());

    fixture.host.hooks.team.tap('comp-refresh', (team) => {
      team.hooks.leaderInput.tap('trigger', (ctx) => {
        if (ctx.text === 'refresh leader') ctx.refreshLaunch = true;
      });
    });

    const created = await fixture.teams.createFromRequest(
      teamRequest('comp-refresh-team', 'Start leader'),
    );
    const leaderGen1 = provider.runtimes[0]!;
    leaderGen1.submissions[0]!.complete('ready');

    const team = await fixture.teams.open(created.team_name);
    const spawned = await team.teammates.spawn({
      name: 'helper',
      intent: 'Produce a completion mid-refresh',
      prompt: 'Do work',
    });
    expect(spawned.status).toBe('submitted');
    const memberRuntime = provider.runtimes[1]!;

    // Start leader launch refresh; hold gen1 teardown on stopBarrier.
    const refreshPromise = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'refresh leader',
      deliverCompletionToDispatcher: false,
    });
    await leaderGen1.stopStarted.promise;

    // Member finishes while leader is mid-recycle!
    memberRuntime.submissions[0]!.complete('member report ready');
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Finish gen1 teardown -> Gen 2 starts and must receive BOTH the refresh turn and the member completion.
    stopBarrier.resolve();
    const admission = await refreshPromise;
    expect(admission.status).toBe('submitted');

    const leaderGen2 = provider.runtimes[2]!;
    await vi.waitFor(() => {
      expect(
        leaderGen2.inputs.some((text) => text.includes('member report ready')),
      ).toBe(true);
    });
    expect(
      leaderGen2.inputs.some((text) => text.includes('refresh leader')),
    ).toBe(true);
    for (const sub of leaderGen2.submissions) sub.complete('done');
  });

  it('coalesces back-to-back queued launch refreshes into a single runtime swap', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'sess-coalesce', publishReady: true });
    provider.planNext({ continuity: 'resumed', publishReady: true });
    const fixture = await dispatcherFixture({ provider });
    let leaderLaunchCount = 0;

    fixture.host.hooks.team.tap('coalesce-refresh', (team) => {
      team.hooks.leaderInput.tap('trigger', (ctx) => {
        if (ctx.text.startsWith('refresh ')) ctx.refreshLaunch = true;
      });
      team.hooks.leaderLaunch.tap('count', (draft) => {
        leaderLaunchCount += 1;
        if (leaderLaunchCount >= 2) {
          draft.instructions.push('coalesced-gen2');
        }
      });
    });

    const created = await fixture.teams.createFromRequest(
      teamRequest('coalesce-team', 'Initial active turn'),
    );
    const gen1 = provider.runtimes[0]!;
    expect(leaderLaunchCount).toBe(1);

    // Queue TWO refresh submissions while Turn 1 is still running.
    const r1 = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'refresh one',
      deliverCompletionToDispatcher: false,
    });
    const r2 = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'refresh two',
      deliverCompletionToDispatcher: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    gen1.submissions[0]!.complete('turn 1 done');
    const [res1, res2] = await Promise.all([r1, r2]);
    expect(res1.status).toBe('submitted');
    expect(res2.status).toBe('submitted');
    expect(gen1.stopCount).toBe(1);
    expect(leaderLaunchCount).toBe(2);
    expect(provider.runtimes).toHaveLength(2);

    const gen2 = provider.runtimes[1]!;
    expect(gen2.inputs.some((t) => t.includes('refresh one'))).toBe(true);
    expect(gen2.inputs.some((t) => t.includes('refresh two'))).toBe(true);
    for (const sub of gen2.submissions) sub.complete('done');
  });

  it('projects failed end when runtime.interrupt() throws and keeps concurrent /stop ordering intact', async () => {
    // Part 1: throwing runtime.interrupt() must still close the projected display card as failed.
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ publishReady: true });
    const fixture = await dispatcherFixture({ provider, channel: true });
    const launchEntered = deferred<void>();
    const launchBarrier = deferred<void>();
    fixture.releases.push(() => launchBarrier.resolve());
    let arm = false;

    fixture.host.hooks.team.tap('interrupt-throw', (team) => {
      team.hooks.leaderInput.tap('arm', (ctx) => {
        if (ctx.text === 'refresh-throw') {
          arm = true;
          ctx.refreshLaunch = true;
        }
      });
      team.hooks.leaderLaunch.tapPromise('hold', async () => {
        if (!arm) return;
        launchEntered.resolve();
        await launchBarrier.promise;
      });
    });
    await fixture.host.start();
    const created = await fixture.teams.createFromRequest(
      teamRequest('interrupt-throw-team', 'Initial'),
    );
    const team = await fixture.teams.open(created.team_name);
    const gen1 = provider.runtimes[0]!;
    gen1.submissions[0]!.complete('ready');
    vi.spyOn(gen1.runtime, 'interrupt').mockRejectedValueOnce(
      new Error('interrupt rpc failed'),
    );

    const refresh = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'refresh-throw',
      deliverCompletionToDispatcher: false,
    });
    await launchEntered.promise;

    await expect(team.interruptLeader()).rejects.toThrow(
      /interrupt rpc failed/,
    );
    launchBarrier.resolve();
    await expect(refresh).resolves.toEqual({ status: 'stopped' });

    const { receivedEvents } = fixture.channel.sessions.get('fixture-channel')!;
    expect(receivedEvents).toContainEqual(
      expect.objectContaining({
        kind: 'teammate.activity',
        teammateName: created.leader_name,
        activity: expect.objectContaining({
          kind: 'turn.ended',
          status: 'failed',
        }),
      }),
    );

    // Part 2: concurrent /stop calls must not overwrite the first interrupt's settlement waiter.
    const provider2 = new ControlledRuntimeProvider();
    provider2.planNext({ publishReady: true });
    const fixture2 = await dispatcherFixture({
      provider: provider2,
      channel: true,
    });
    const launch2Entered = deferred<void>();
    const launch2Barrier = deferred<void>();
    const firstInterruptGate = deferred<void>();
    fixture2.releases.push(
      () => launch2Barrier.resolve(),
      () => firstInterruptGate.resolve(),
    );
    let arm2 = false;
    fixture2.host.hooks.team.tap('concurrent-stop', (team2) => {
      team2.hooks.leaderInput.tap('arm', (ctx) => {
        if (ctx.text === 'refresh-concurrent-stop') {
          arm2 = true;
          ctx.refreshLaunch = true;
        }
      });
      team2.hooks.leaderLaunch.tapPromise('hold', async () => {
        if (!arm2) return;
        launch2Entered.resolve();
        await launch2Barrier.promise;
      });
    });
    await fixture2.host.start();
    const created2 = await fixture2.teams.createFromRequest(
      teamRequest('concurrent-stop-team', 'Initial'),
    );
    const team2 = await fixture2.teams.open(created2.team_name);
    const rt2 = provider2.runtimes[0]!;
    rt2.submissions[0]!.complete('ready');
    let interruptCall = 0;
    vi.spyOn(rt2.runtime, 'interrupt').mockImplementation(async () => {
      interruptCall += 1;
      if (interruptCall === 1) await firstInterruptGate.promise;
      return { status: 'idle' };
    });

    const refresh2 = fixture2.teams.submitToLeader(created2.team_name, {
      source: 'channel',
      text: 'refresh-concurrent-stop',
      deliverCompletionToDispatcher: false,
    });
    await launch2Entered.promise;

    const stop1 = team2.interruptLeader();
    const stop2 = team2.interruptLeader();
    await expect(stop2).resolves.toEqual({ status: 'idle' });
    launch2Barrier.resolve();

    let refresh2SettledBeforeStop1 = false;
    void refresh2.then(() => {
      refresh2SettledBeforeStop1 = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(refresh2SettledBeforeStop1).toBe(false);

    firstInterruptGate.resolve();
    await expect(stop1).resolves.toEqual({ status: 'interrupted' });
    await expect(refresh2).resolves.toEqual({ status: 'stopped' });
  });

  it('reports leaderBusy() true while compose() is running during launch refresh', async () => {
    const provider = new ControlledRuntimeProvider();
    provider.planNext({ sessionId: 'sess-busy-refresh', publishReady: true });
    provider.planNext({ continuity: 'resumed', publishReady: true });
    const fixture = await dispatcherFixture({ provider });
    const launchEntered = deferred<void>();
    const launchBarrier = deferred<void>();
    fixture.releases.push(() => launchBarrier.resolve());
    let arm = false;

    fixture.host.hooks.team.tap('busy-compose', (team) => {
      team.hooks.leaderInput.tap('arm', (ctx) => {
        if (ctx.text === 'check busy') {
          arm = true;
          ctx.refreshLaunch = true;
        }
      });
      team.hooks.leaderLaunch.tapPromise('hold', async () => {
        if (!arm) return;
        launchEntered.resolve();
        await launchBarrier.promise;
      });
    });

    const created = await fixture.teams.createFromRequest(
      teamRequest('busy-compose-team', 'Initial'),
    );
    const team = await fixture.teams.open(created.team_name);
    provider.runtimes[0]!.submissions[0]!.complete('ready');
    await vi.waitFor(() => expect(team.leaderBusy()).toBe(false));

    const refresh = fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      text: 'check busy',
      deliverCompletionToDispatcher: false,
    });
    await launchEntered.promise;
    expect(team.leaderBusy()).toBe(true);

    launchBarrier.resolve();
    await expect(refresh).resolves.toMatchObject({ status: 'submitted' });
    provider.runtimes[1]!.submissions[0]!.complete('done');
    await vi.waitFor(() => expect(team.leaderBusy()).toBe(false));
  });

  it('returns status stopped for activeOnly send while member is mid-close', async () => {
    const provider = new ControlledRuntimeProvider();
    const stopBarrier = deferred<void>();
    provider.planNext({ publishReady: true }); // leader
    provider.planNext({ publishReady: true, stopBarrier: stopBarrier.promise }); // member
    const fixture = await dispatcherFixture({ provider });
    fixture.releases.push(() => stopBarrier.resolve());

    const created = await fixture.teams.createFromRequest(
      teamRequest('active-only-closing', 'Leader'),
    );
    provider.runtimes[0]!.submissions[0]!.complete('ready');
    const team = await fixture.teams.open(created.team_name);
    const spawned = await team.members.spawn({
      namePrefix: 'worker',
      intent: 'Closing member',
      prompt: 'Work',
    });
    const memberRuntime = provider.runtimes[1]!;
    memberRuntime.submissions[0]!.complete('done');

    const closing = team.members.close(spawned.member.name, 'shutting down');
    await memberRuntime.stopStarted.promise;

    // Member is currently in phase === 'closing' (still in entities map).
    await expect(
      team.members.send(spawned.member.name, {
        text: 'late doorbell',
        activeOnly: true,
      }),
    ).resolves.toEqual({ status: 'stopped' });

    stopBarrier.resolve();
    await closing;
  });

  it('skips leaderInput on duplicate sourceId and on a closing Team', async () => {
    const provider = new ControlledRuntimeProvider();
    const stopBarrier = deferred<void>();
    provider.planNext({ publishReady: true, stopBarrier: stopBarrier.promise });
    const fixture = await dispatcherFixture({ provider });
    fixture.releases.push(() => stopBarrier.resolve());
    const seenTexts: string[] = [];

    fixture.host.hooks.team.tap('dedupe-and-close', (team) => {
      team.hooks.leaderInput.tap('record', (ctx) => {
        seenTexts.push(ctx.text);
      });
    });

    const created = await fixture.teams.createFromRequest(
      teamRequest('dedupe-close-team', 'Initial'),
    );
    const rt = provider.runtimes[0]!;
    rt.submissions[0]!.complete('ready');

    const first = await fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      sourceId: 'dup-key-1',
      text: 'once only',
      deliverCompletionToDispatcher: false,
    });
    expect(first.status).toBe('submitted');
    const second = await fixture.teams.submitToLeader(created.team_name, {
      source: 'channel',
      sourceId: 'dup-key-1',
      text: 'once only',
      deliverCompletionToDispatcher: false,
    });
    expect(second.status).toBe('duplicate');
    expect(seenTexts.filter((t) => t === 'once only')).toEqual(['once only']);
    rt.submissions[1]!.complete('done');

    const team = await fixture.teams.open(created.team_name);
    await fixture.teams.dissolve(created.team_name, {
      note: 'closing now',
      force: true,
    });
    await expect(
      team.submitInput(
        { source: 'channel', text: 'after dissolve' },
        'channel',
      ),
    ).rejects.toThrow(/closing|closed/i);
    expect(seenTexts).not.toContain('after dissolve');

    stopBarrier.resolve();
  });

  it('rejects TeamLeader submission with TeamClosedError without projecting or submitting when force dissolve begins while leaderInput is suspended', async () => {
    for (const refreshLaunch of [false, true]) {
      const provider = new ControlledRuntimeProvider();
      provider.planNext({ publishReady: true });
      const fixture = await dispatcherFixture({ provider, channel: true });
      const hookEntered = deferred<void>();
      const hookBarrier = deferred<void>();
      const recordWriteStarted = deferred<void>();
      const recordWriteBarrier = deferred<void>();
      fixture.releases.push(
        () => hookBarrier.resolve(),
        () => recordWriteBarrier.resolve(),
      );

      fixture.host.hooks.team.tap('dissolve-during-leader-input', (team) => {
        team.hooks.leaderInput.tapPromise('hold-hook', async (ctx) => {
          if (ctx.text !== 'raced input') return;
          hookEntered.resolve();
          await hookBarrier.promise;
          ctx.refreshLaunch = refreshLaunch;
        });
      });

      const originalAcquire = TeamStore.prototype.acquire;
      const acquireSpy = vi
        .spyOn(TeamStore.prototype, 'acquire')
        .mockImplementation(async function (this: TeamStore, teamId: string) {
          const handle = await originalAcquire.call(this, teamId);
          const originalUpdate = handle.update.bind(handle);
          return {
            ...handle,
            get current() {
              return handle.current;
            },
            update: async (patch) => {
              if (patch.status === 'closed') {
                recordWriteStarted.resolve();
                await recordWriteBarrier.promise;
              }
              return originalUpdate(patch);
            },
          };
        });

      try {
        await fixture.host.start();
        const created = await fixture.teams.createFromRequest(
          teamRequest(
            refreshLaunch ? 'dissolve-race-refresh' : 'dissolve-race-plain',
            'Initial turn',
          ),
        );
        const rt = provider.runtimes[0]!;
        rt.submissions[0]!.complete('ready');
        const inputsBefore = rt.inputs.length;
        const { receivedEvents } =
          fixture.channel.sessions.get('fixture-channel')!;
        const eventsBefore = receivedEvents.length;

        // Start leader submission and pause inside leaderInput.
        const submitPromise = fixture.teams.submitToLeader(created.team_name, {
          source: 'channel',
          text: 'raced input',
          deliverCompletionToDispatcher: false,
        });
        await hookEntered.promise;

        // Start force dissolve and pause its closed-record write BEFORE leader.close() runs
        // (so leader.phase is still 'active', while team.assertOpen() now throws TeamClosedError).
        await fixture.teams.dissolve(created.team_name, {
          note: 'force closing mid-hook',
          force: true,
        });
        await recordWriteStarted.promise;

        // Resume leaderInput while closed-record write is still pending.
        hookBarrier.resolve();
        await expect(submitPromise).rejects.toBeInstanceOf(TeamClosedError);

        // Zero display projection and zero runtime submission for the raced input.
        const eventsAfter = receivedEvents.slice(eventsBefore);
        expect(
          eventsAfter.some(
            (event) =>
              event.kind === 'teammate.input' &&
              event.content === 'raced input',
          ),
        ).toBe(false);
        expect(
          eventsAfter.some(
            (event) =>
              event.kind === 'teammate.activity' &&
              event.activity.kind === 'turn.ended',
          ),
        ).toBe(false);
        expect(rt.inputs).toHaveLength(inputsBefore);

        recordWriteBarrier.resolve();
      } finally {
        acquireSpy.mockRestore();
      }
    }
  });

  it('allows teammateLaunch plugins to contribute instructions, skillSources, and mcpServers on locked Workflow TeamMates while keeping built-in teammate absent', async () => {
    const fixture = await dispatcherFixture();
    const skillRoot = await mkdtemp(join(tmpdir(), 'dreamux-wf-skill-'));
    await mkdir(join(skillRoot, 'wf-helper'), { recursive: true });
    await writeFile(
      join(skillRoot, 'wf-helper', 'SKILL.md'),
      '---\nname: wf-helper\ndescription: Workflow helper skill\n---\n',
    );
    const pluginAccepted = vi.fn();

    try {
      fixture.host.hooks.teammateLaunch.tap('generic-plugin', (draft) => {
        draft.instructions.push('from-generic-plugin');
        draft.skillSources.push({
          name: 'wf-helper',
          path: skillRoot,
          source: 'plugin:generic',
        });
        draft.mcpServers.push(pingServer('workflow-plugin-tool'));
        draft.onAccepted = pluginAccepted;
      });

      const created = await fixture.teams.createFromRequest(
        teamRequest('locked-mcp-team', 'Leader'),
      );
      fixture.provider.runtimes[0]!.submissions[0]!.complete('ready');
      const team = await fixture.teams.open(created.team_name);
      if (!(team.teammates instanceof TeammateCollection)) {
        throw new Error('expected TeammateCollection');
      }

      const locked = await team.teammates.createLocked(
        {
          name: 'wf-agent',
          intent: 'Locked workflow agent',
          prompt: 'Compute JSON',
        },
        { systemPromptAppend: ['Workflow step contract'] },
      );
      try {
        const admitted = await locked.submit({
          source: 'task',
          prompt: 'Compute JSON',
        });
        expect(admitted.status).toBe('submitted');
        const wfRuntime = fixture.provider.runtimes.at(-1)!;
        expect(wfRuntime.context.mcpServers.map((s) => s.name)).toEqual([
          'workflow-plugin-tool',
        ]);
        expect(wfRuntime.context.systemPrompt?.append).toContain(
          'from-generic-plugin',
        );
        expect(
          wfRuntime.context.skillSources.some((s) => s.name === 'wf-helper'),
        ).toBe(true);
        expect(pluginAccepted).toHaveBeenCalledTimes(1);

        const token = mcpToken(
          wfRuntime.context.mcpServers,
          'workflow-plugin-tool',
        );
        await expect(
          fixture.mcpLeases.invoke(token, {
            name: 'ping',
            arguments: { msg: 'workflow' },
          }),
        ).resolves.toEqual({ ok: true, structured: { pong: 'workflow' } });
        wfRuntime.submissions[0]!.complete('{"ok":true}');
      } finally {
        locked.unlock();
      }
    } finally {
      await rm(skillRoot, { recursive: true, force: true });
    }
  });

  it('injects plugin MCP servers and fires post-commit onAccepted on the Dispatcher Agent', async () => {
    const fixture = await dispatcherFixture();
    const accepted = vi.fn();

    fixture.host.hooks.launch.tap('dispatcher-mcp', (draft) => {
      draft.mcpServers.push(pingServer('disp-custom'));
      draft.instructions.push('Dispatcher custom tool ready.');
      draft.onAccepted = accepted;
    });

    await fixture.host.start();
    expect(accepted).toHaveBeenCalledTimes(1);

    const turn = await fixture.host.submitInput({
      source: 'channel',
      text: 'Hello Dispatcher',
    });
    expect(turn.status).toBe('submitted');
    const runtime = fixture.provider.runtimes[0]!;
    expect(runtime.context.mcpServers.map((s) => s.name)).toContain(
      'disp-custom',
    );
    expect(runtime.context.systemPrompt?.append).toContain(
      'Dispatcher custom tool ready.',
    );

    const token = mcpToken(runtime.context.mcpServers, 'disp-custom');
    await expect(
      fixture.mcpLeases.invoke(token, {
        name: 'ping',
        arguments: { msg: 'dispatcher' },
      }),
    ).resolves.toEqual({ ok: true, structured: { pong: 'dispatcher' } });
    runtime.submissions[0]!.complete('done');
  });
});
