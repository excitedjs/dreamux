import { describe, expect, it, vi } from 'vitest';

import { RuntimeGeneration } from '../src/service/agent/runtime-generation.js';
import { deferred } from './helpers/controlled-runtime-provider.js';
import { dispatcherFixture } from './helpers/real-dispatcher.js';

describe('Core unified degraded runtime recovery', () => {
  it('replaces a degraded runtime on the next submission with exact session continuity and current config, without async persistence lag', async () => {
    const f = await dispatcherFixture();
    await f.host.start();
    f.provider.planNext({
      sessionId: 'sess-1',
      continuity: 'fresh',
      publishReady: true,
    });
    const first = await f.host.submitInput({
      source: 'channel',
      text: 'before-crash',
    });
    if (first.status !== 'submitted') throw new Error('expected submitted');
    f.provider.runtimes[0]!.submissions[0]!.complete('ok');
    await first.turn.settled;

    // Publish degraded WITHOUT awaiting the durable write to verify that
    // synchronous degraded tracking eliminates the persistence-lag window.
    const degradedPublish = f.provider.runtimes[0]!.context.state.publish({
      kind: 'status',
      status: 'degraded',
      lastError: 'transport lost',
    });
    void degradedPublish.catch(() => undefined);

    // Mutate live config before recovery to confirm the replacement generation reads fresh config.
    f.config.agents['controlled']!.config = { refreshed: true };
    f.provider.planNext({
      sessionId: 'sess-1',
      continuity: 'resumed',
      publishReady: true,
    });

    const second = await f.host.submitInput({
      source: 'channel',
      text: 'after-crash',
    });
    if (second.status !== 'submitted') throw new Error('expected submitted');
    expect(f.provider.runtimes).toHaveLength(2);
    expect(f.provider.runtimes[0]!.stopCount).toBe(1);
    expect(f.provider.runtimes[1]!.context.identity.sessionId).toBe('sess-1');
    expect(f.provider.runtimes[1]!.context.config).toEqual({ refreshed: true });
    expect(f.provider.runtimes[1]!.inputs).toEqual([
      '<channel>after-crash</channel>',
    ]);
    f.provider.runtimes[1]!.submissions[0]!.complete('recovered');
    await second.turn.settled;
  });

  it('single-flights concurrent submissions racing a degraded recovery', async () => {
    const f = await dispatcherFixture();
    await f.host.start();
    const stopGate = deferred<void>();
    f.releases.push(() => stopGate.resolve());
    f.provider.planNext({
      sessionId: 'sess-singleflight',
      publishReady: true,
      stopBarrier: stopGate.promise,
    });
    const first = await f.host.submitInput({
      source: 'channel',
      text: 'initial',
    });
    if (first.status !== 'submitted') throw new Error('expected submitted');
    f.provider.runtimes[0]!.submissions[0]!.complete(null);
    await first.turn.settled;

    await f.provider.runtimes[0]!.context.state.publish({
      kind: 'status',
      status: 'degraded',
      lastError: 'exited',
    });
    f.provider.planNext({
      sessionId: 'sess-singleflight',
      continuity: 'resumed',
      publishReady: true,
    });

    const a = f.host.submitInput({ source: 'channel', text: 'concurrent-A' });
    const b = f.host.submitInput({ source: 'channel', text: 'concurrent-B' });
    await f.provider.runtimes[0]!.stopStarted.promise;
    stopGate.resolve();

    const [resA, resB] = await Promise.all([a, b]);
    expect(resA.status).toBe('submitted');
    expect(resB.status).toBe('submitted');
    expect(f.provider.runtimes).toHaveLength(2);
    expect(f.provider.runtimes[1]!.inputs).toEqual([
      '<channel>concurrent-A</channel>',
      '<channel>concurrent-B</channel>',
    ]);
  });

  it('recovers an already-live-but-degraded entity on wake:false completion delivery without waking dormant entities', async () => {
    const f = await dispatcherFixture();
    await f.host.start();
    f.provider.planNext({ sessionId: 'sess-leader', publishReady: true });
    const first = await f.host.submitInput({
      source: 'channel',
      text: 'start-leader',
    });
    if (first.status !== 'submitted') throw new Error('expected submitted');
    f.provider.runtimes[0]!.submissions[0]!.complete(null);
    await first.turn.settled;

    await f.provider.runtimes[0]!.context.state.publish({
      kind: 'status',
      status: 'degraded',
      lastError: 'leader crashed while waiting on teammate',
    });
    f.provider.planNext({
      sessionId: 'sess-leader',
      continuity: 'resumed',
      publishReady: true,
    });

    const owner = f.host.dispatcherAgent.current;
    if (owner === null) throw new Error('missing dispatcher agent');
    const prepared = await owner.prepareCompletion({
      kind: 'teammate',
      role: 'teammate',
      source: 'worker-1',
      status: 'completed',
      result: 'review finished',
    });
    // prepareCompletion itself must not launch the replacement runtime.
    expect(f.provider.runtimes).toHaveLength(1);

    await expect(prepared.submit()).resolves.toEqual({ status: 'accepted' });
    expect(f.provider.runtimes).toHaveLength(2);
    expect(f.provider.runtimes[1]!.context.identity.sessionId).toBe(
      'sess-leader',
    );
    expect(f.provider.runtimes[1]!.inputs[0]).toContain('review finished');
  });

  it('aborts degraded recovery without deadlocking or spawning a replacement when host shutdown races retirement', async () => {
    const f = await dispatcherFixture();
    await f.host.start();
    const stopGate = deferred<void>();
    const hangingStart = deferred<void>();
    f.releases.push(() => {
      stopGate.resolve();
      hangingStart.resolve();
    });
    f.provider.planNext({
      sessionId: 'sess-shutdown-race',
      publishReady: true,
      stopBarrier: stopGate.promise,
    });
    const first = await f.host.submitInput({
      source: 'channel',
      text: 'boot',
    });
    if (first.status !== 'submitted') throw new Error('expected submitted');
    f.provider.runtimes[0]!.submissions[0]!.complete(null);
    await first.turn.settled;

    await f.provider.runtimes[0]!.context.state.publish({
      kind: 'status',
      status: 'degraded',
      lastError: 'crash',
    });
    // If recovery mistakenly constructed Runtime 1 after shutdown began, this
    // unresolvable startBarrier would deadlock host.close().
    f.provider.planNext({
      sessionId: 'sess-shutdown-race',
      startBarrier: hangingStart.promise,
    });

    const recovering = f.host.submitInput({
      source: 'channel',
      text: 'trigger-recovery',
    });
    await f.provider.runtimes[0]!.stopStarted.promise;

    const stopRuntimeSpy = vi.spyOn(RuntimeGeneration.prototype, 'stopRuntime');
    try {
      const closing = f.host.close();
      await vi.waitFor(() => expect(stopRuntimeSpy).toHaveBeenCalledTimes(1));
      stopGate.resolve();

      await closing;
      const outcome = await recovering;
      expect(outcome.status).toBe('stopped');
      expect(f.provider.runtimes).toHaveLength(1);
      expect(f.provider.runtimes[0]!.stopCount).toBe(1);
    } finally {
      stopRuntimeSpy.mockRestore();
    }
  });

  it('stops the replacement runtime without deadlocking when host shutdown arrives during replacement start', async () => {
    const f = await dispatcherFixture();
    await f.host.start();
    const startGate = deferred<void>();
    f.releases.push(() => startGate.resolve());
    f.provider.planNext({
      sessionId: 'sess-start-race',
      publishReady: true,
    });
    const first = await f.host.submitInput({
      source: 'channel',
      text: 'boot',
    });
    if (first.status !== 'submitted') throw new Error('expected submitted');
    f.provider.runtimes[0]!.submissions[0]!.complete(null);
    await first.turn.settled;

    await f.provider.runtimes[0]!.context.state.publish({
      kind: 'status',
      status: 'degraded',
      lastError: 'crash',
    });
    f.provider.planNext({
      sessionId: 'sess-start-race',
      continuity: 'resumed',
      publishReady: true,
      startBarrier: startGate.promise,
      stopAbortsStart: true,
    });

    const recovering = f.host.submitInput({
      source: 'channel',
      text: 'trigger-recovery',
    });
    await new Promise<void>((resolve) => {
      const check = (): void => {
        if (f.provider.runtimes.length >= 2) resolve();
        else setTimeout(check, 5);
      };
      check();
    });
    await f.provider.runtimes[1]!.startStarted.promise;

    await f.host.close();
    await expect(recovering).rejects.toThrow(/runtime stopped during start/);
    expect(f.provider.runtimes).toHaveLength(2);
    expect(f.provider.runtimes[1]!.stopCount).toBeGreaterThanOrEqual(1);
  });

  it('prevents double-spawning on unproven degraded stop and lets host shutdown retry termination', async () => {
    const f = await dispatcherFixture();
    await f.host.start();
    f.provider.planNext({
      sessionId: 'sess-unproven',
      publishReady: true,
      stopFailures: [new Error('process refused SIGTERM')],
    });
    const first = await f.host.submitInput({
      source: 'channel',
      text: 'boot',
    });
    if (first.status !== 'submitted') throw new Error('expected submitted');
    f.provider.runtimes[0]!.submissions[0]!.complete(null);
    await first.turn.settled;

    await f.provider.runtimes[0]!.context.state.publish({
      kind: 'status',
      status: 'degraded',
      lastError: 'crash',
    });

    await expect(
      f.host.submitInput({ source: 'channel', text: 'recover-fail' }),
    ).rejects.toThrow(/termination could not be proved/);
    // Must not spawn a second concurrent runtime against the unproven process.
    expect(f.provider.runtimes).toHaveLength(1);
    expect(f.provider.runtimes[0]!.stopCount).toBe(1);

    // Host shutdown must still retry stopping the retained unproven handle
    // instead of skipping it because phase became 'closing'.
    await f.host.close();
    expect(f.provider.runtimes[0]!.stopCount).toBe(2);
  });

  it('keeps a degraded lease degraded even when an earlier ready persistence callback resolves afterwards', async () => {
    const f = await dispatcherFixture();
    await f.host.start();
    f.provider.planNext({
      sessionId: 'sess-out-of-order-ready',
      publishReady: true,
    });
    const first = await f.host.submitInput({
      source: 'channel',
      text: 'boot',
    });
    if (first.status !== 'submitted') throw new Error('expected submitted');
    f.provider.runtimes[0]!.submissions[0]!.complete(null);
    await first.turn.settled;

    // Queue a ready publish followed immediately by degraded without awaiting
    // ready first, so ready's durable write callback settles after degraded was
    // synchronously observed.
    const readyPublish = f.provider.runtimes[0]!.context.state.publish({
      kind: 'status',
      status: 'ready',
    });
    const degradedPublish = f.provider.runtimes[0]!.context.state.publish({
      kind: 'status',
      status: 'degraded',
      lastError: 'transport dropped immediately after ready',
    });
    void degradedPublish.catch(() => undefined);
    await readyPublish;

    f.provider.planNext({
      sessionId: 'sess-out-of-order-ready',
      continuity: 'resumed',
      publishReady: true,
    });
    const second = await f.host.submitInput({
      source: 'channel',
      text: 'must-recover',
    });
    expect(second.status).toBe('submitted');
    expect(f.provider.runtimes).toHaveLength(2);
    expect(f.provider.runtimes[1]!.context.identity.sessionId).toBe(
      'sess-out-of-order-ready',
    );
  });
});
