import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { DreamuxPlugin } from '@excitedjs/dreamux-types';

import { TeamSwarm } from './coordinator.js';
import {
  DEFAULT_SWARM_CONFIG,
  SwarmDomainError,
  type SwarmEvent,
  type SwarmPluginApi,
  type SwarmPluginConfig,
} from './types.js';

export { SwarmDomainError };
export type {
  SwarmBoardEntry,
  SwarmBoardPostedEvent,
  SwarmChannelRecord,
  SwarmEvent,
  SwarmEventSubscription,
  SwarmMemberRecord,
  SwarmMemberUpdatedEvent,
  SwarmPlanFile,
  SwarmPlanGoal,
  SwarmPlanThread,
  SwarmPlanUpdatedEvent,
  SwarmPluginApi,
  SwarmPluginConfig,
  SwarmStateFile,
  SwarmWorkspaceMode,
} from './types.js';

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BUNDLED_SKILLS_DIR = join(PACKAGE_ROOT, 'skills');

function readSwarmConfig(raw: unknown): SwarmPluginConfig {
  if (raw === undefined) return DEFAULT_SWARM_CONFIG;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('swarm plugin config must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const allowed = new Set([
    'stallCheckIntervalMs',
    'stallIdleThresholdMs',
    'stallCooldownMs',
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`unknown swarm plugin config key '${key}'`);
    }
  }
  return Object.freeze({
    stallCheckIntervalMs: readPositiveMs(
      obj['stallCheckIntervalMs'],
      DEFAULT_SWARM_CONFIG.stallCheckIntervalMs,
      'stallCheckIntervalMs',
    ),
    stallIdleThresholdMs: readPositiveMs(
      obj['stallIdleThresholdMs'],
      DEFAULT_SWARM_CONFIG.stallIdleThresholdMs,
      'stallIdleThresholdMs',
    ),
    stallCooldownMs: readPositiveMs(
      obj['stallCooldownMs'],
      DEFAULT_SWARM_CONFIG.stallCooldownMs,
      'stallCooldownMs',
    ),
  });
}

function readPositiveMs(value: unknown, fallback: number, key: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`swarm plugin config '${key}' must be a positive number`);
  }
  return value;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const prop of Object.values(value as Record<string, unknown>)) {
    deepFreeze(prop);
  }
  return value;
}

/**
 * Factory for the external Dreamux Swarm plugin (`@excitedjs/dreamux-plugin-swarm`).
 *
 * Registers per-Dispatcher `teammateLaunch` (split isolation + tools), `team`,
 * and `stop` taps, holds per-Team Swarm coordinators in a map evicted on
 * `team.closed`, and stops all timers synchronously on `dispatcher.hooks.stop`.
 */
export default function createSwarmPlugin(): DreamuxPlugin {
  const listeners = new Set<(event: SwarmEvent) => void>();
  const api: SwarmPluginApi = Object.freeze({
    subscribe(listener: (event: SwarmEvent) => void) {
      listeners.add(listener);
      return {
        unsubscribe() {
          listeners.delete(listener);
        },
      };
    },
  });

  const emit = (event: SwarmEvent): void => {
    if (listeners.size === 0) return;
    const snapshot = deepFreeze(structuredClone(event));
    for (const listener of [...listeners]) {
      try {
        const result: unknown = listener(snapshot);
        if (
          result !== null &&
          typeof result === 'object' &&
          typeof (result as { then?: unknown }).then === 'function'
        ) {
          Promise.resolve(result).catch(() => undefined);
        }
      } catch {
        // Isolate external API subscriber errors from Swarm operations.
      }
    }
  };

  return {
    name: 'swarm',
    api,
    config: { read: readSwarmConfig },
    server(host) {
      const config =
        (host.config as SwarmPluginConfig | undefined) ?? DEFAULT_SWARM_CONFIG;
      host.hooks.dispatcher.tap('swarm', (dispatcher) => {
        const swarmsByTeam = new Map<string, TeamSwarm>();
        let dispatcherStopped = false;

        // Two independent taps: isolation cannot fail on MCP/skill collision.
        dispatcher.hooks.teammateLaunch.tapPromise(
          'swarm-isolation',
          async (draft, ctx) => {
            if (ctx.teamId === null) return;
            const swarm = swarmsByTeam.get(ctx.teamId);
            if (swarm === undefined) return;
            await swarm.handleTeammateIsolation(draft, ctx.name);
          },
        );
        dispatcher.hooks.teammateLaunch.tapPromise(
          'swarm-tools',
          async (draft, ctx) => {
            if (ctx.teamId === null) return;
            const swarm = swarmsByTeam.get(ctx.teamId);
            if (swarm === undefined) return;
            await swarm.handleTeammateTools(draft, ctx.name);
          },
        );

        dispatcher.hooks.team.tap('swarm', (team) => {
          if (dispatcherStopped) return;
          const previous = swarmsByTeam.get(team.id);
          if (previous !== undefined) previous.stop();

          const swarm = new TeamSwarm({
            dispatcherId: dispatcher.id,
            team,
            stateDir: join(host.stateDir, dispatcher.id, team.id),
            skillsDir: BUNDLED_SKILLS_DIR,
            config,
            logger: host.logger,
            emit,
          });
          swarmsByTeam.set(team.id, swarm);

          team.hooks.leaderInput.tapPromise('swarm', (inputCtx) =>
            swarm.handleLeaderInput(inputCtx),
          );
          team.hooks.leaderLaunch.tapPromise('swarm', (draft) =>
            swarm.handleLeaderLaunch(draft),
          );

          void team.closed.then(() => {
            if (swarmsByTeam.get(team.id) === swarm) {
              swarmsByTeam.delete(team.id);
            }
            swarm.stop();
          });
        });

        dispatcher.hooks.stop.tap('swarm', () => {
          dispatcherStopped = true;
          for (const swarm of swarmsByTeam.values()) {
            swarm.stop();
          }
          swarmsByTeam.clear();
        });
      });
    },
  };
}
