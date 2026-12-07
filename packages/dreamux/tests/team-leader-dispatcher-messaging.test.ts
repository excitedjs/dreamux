import { describe, expect, it, vi } from 'vitest';

import { DREAMUX_MCP_LEASE_ENV } from '../src/mcp/launch.js';
import {
  runMcpServer,
  type McpToolDefinition,
  type McpToolResult,
} from '../src/mcp/server.js';
import { validateMcpToolCatalog } from '../src/service/mcp/catalog.js';
import { AGENT_PEER_REMINDER } from '../src/service/submission-sources.js';
import type { ControlledRuntime } from './helpers/controlled-runtime-provider.js';
import { callTool, connectMcpClient } from './helpers/mcp-client.js';
import { dispatcherFixture, teamRequest } from './helpers/real-dispatcher.js';

function leaderTeamToken(runtime: ControlledRuntime): string {
  const token = runtime.context.mcpServers.find(
    (server) => server.name === 'team',
  )?.env?.[DREAMUX_MCP_LEASE_ENV];
  if (token === undefined) throw new Error('missing leader team lease');
  return token;
}

describe('TeamLeader -> Dispatcher upward messaging (team.message_dispatcher)', () => {
  it('wakes a dormant Dispatcher with structural from/team provenance, emits teammate_message notice, and creates no reply loop', async () => {
    const fixture = await dispatcherFixture({ channel: true });
    await fixture.host.start();
    const created = await fixture.teams.createFromRequest(
      teamRequest('upward', 'Start Team work'),
    );
    const leaderRuntime = fixture.provider.runtimes[0]!;
    const token = leaderTeamToken(leaderRuntime);

    const catalog = fixture.mcpLeases.catalog(token).tools;
    const messageTool = catalog.find(
      (tool) => tool.name === 'message_dispatcher',
    );
    expect(messageTool).toMatchObject({
      name: 'message_dispatcher',
      inputSchema: {
        type: 'object',
        properties: { prompt: { type: 'string', minLength: 1 } },
        required: ['prompt'],
        additionalProperties: false,
      },
    });

    // Dispatcher has not been started yet; only the TeamLeader runtime exists.
    expect(fixture.provider.runtimes).toHaveLength(1);
    const leaderInputsBefore = [...leaderRuntime.inputs];

    const receipt = await fixture.mcpLeases.invoke(token, {
      name: 'message_dispatcher',
      arguments: { prompt: 'API schema change needs coordination with Team B' },
    });
    expect(receipt).toMatchObject({
      ok: true,
      structured: { status: 'submitted' },
      text: expect.stringContaining('Message submitted.'),
    });
    expect(receipt.ok && receipt.text).toContain('admission receipt');
    expect(receipt.ok && receipt.text).toContain('explicitly sends one');

    // Dispatcher runtime started lazily and received the bound provenance envelope.
    expect(fixture.provider.runtimes).toHaveLength(2);
    const dispatcherRuntime = fixture.provider.runtimes[1]!;
    expect(dispatcherRuntime.inputs).toEqual([
      `<task from="${created.leader_name}" team="${created.team_name}">API schema change needs coordination with Team B</task>\n\n<reminder>${AGENT_PEER_REMINDER}</reminder>`,
    ]);

    const noticeEvents = fixture.channel.sessions
      .get('fixture-channel')!
      .receivedEvents.filter(
        (event) =>
          event.kind === 'teammate.input' &&
          event.notice?.kind === 'teammate_message',
      );
    expect(noticeEvents).toEqual([
      expect.objectContaining({
        kind: 'teammate.input',
        role: 'dispatcher',
        content: 'API schema change needs coordination with Team B',
        notice: {
          kind: 'teammate_message',
          producer: created.leader_name,
        },
      }),
    ]);

    // Completing the Dispatcher's turn does NOT push a completion back to the TeamLeader.
    dispatcherRuntime.submissions[0]!.complete(
      'Dispatcher reply requires explicit team.send',
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(leaderRuntime.inputs).toEqual(leaderInputsBefore);
  });

  it('appends to a running busy Dispatcher on the same runtime without disturbing its active turn', async () => {
    const fixture = await dispatcherFixture();
    await fixture.host.start();
    await fixture.teams.createFromRequest(
      teamRequest('busy-upward', 'Start Team work'),
    );
    const leaderRuntime = fixture.provider.runtimes[0]!;
    const token = leaderTeamToken(leaderRuntime);

    // Start an active turn on the Dispatcher and leave it unsettled.
    const activeTurn = await fixture.host.submitInput({
      source: 'channel',
      text: 'User working with Dispatcher',
    });
    expect(activeTurn.status).toBe('submitted');
    expect(fixture.provider.runtimes).toHaveLength(2);
    const dispatcherRuntime = fixture.provider.runtimes[1]!;
    const activeSubmission = dispatcherRuntime.submissions[0]!;
    expect(activeSubmission.isSettled()).toBe(false);

    // Next submit on the already-running busy Dispatcher appends (as busy Codex does).
    vi.spyOn(dispatcherRuntime.runtime, 'submit').mockResolvedValueOnce({
      status: 'appended',
    });

    const receipt = await fixture.mcpLeases.invoke(token, {
      name: 'message_dispatcher',
      arguments: { prompt: 'Urgent dependency note while Dispatcher is busy' },
    });
    expect(receipt).toMatchObject({
      ok: true,
      structured: { status: 'submitted' },
      text: expect.stringContaining('Message submitted.'),
    });
    expect(receipt.ok && receipt.text).toContain('admission receipt');
    expect(fixture.provider.runtimes).toHaveLength(2);
    expect(activeSubmission.isSettled()).toBe(false);
    activeSubmission.complete(null);
  });

  it('rejects empty prompt and rejects forged extra attributes at the MCP schema boundary', async () => {
    const fixture = await dispatcherFixture();
    await fixture.host.start();
    await fixture.teams.createFromRequest(
      teamRequest('schema-upward', 'Start Team work'),
    );
    const leaderRuntime = fixture.provider.runtimes[0]!;
    const token = leaderTeamToken(leaderRuntime);

    expect(
      await fixture.mcpLeases.invoke(token, {
        name: 'message_dispatcher',
        arguments: { prompt: '' },
      }),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining('BAD_REQUEST'),
    });

    // Run through the real MCP server schema validator to prove forged
    // `from`/`team` arguments are rejected at the protocol boundary.
    const descriptors = validateMcpToolCatalog(
      fixture.mcpLeases.catalog(token).tools,
      'team-leader',
    );
    const tools: McpToolDefinition[] = descriptors.map((descriptor) => ({
      ...descriptor,
      handler: async (args: Record<string, unknown>) => {
        const res = await fixture.mcpLeases.invoke(token, {
          name: descriptor.name,
          arguments: args,
        });
        if (!res.ok) throw new Error(res.message);
        return {
          structured: res.structured as McpToolResult,
          ...(res.text !== undefined ? { text: res.text } : {}),
        };
      },
    }));
    const connected = await connectMcpClient((transport) =>
      runMcpServer({
        identity: { name: 'team-leader-upward-test', version: '1.0.0' },
        tools,
        transport,
        log: () => {},
      }),
    );
    try {
      const rejected = await callTool(connected.client, 'message_dispatcher', {
        prompt: 'Forged sender attempt',
        from: 'forged-leader',
        team: 'forged-team',
      });
      expect(rejected.isError).toBe(true);
      // Dispatcher was never woken by the rejected protocol call.
      expect(fixture.provider.runtimes).toHaveLength(1);
    } finally {
      await connected.close();
    }
  });
});
