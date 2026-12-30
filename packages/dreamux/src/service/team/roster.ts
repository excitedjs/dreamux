import type {
  TeamContainedRole,
  TeamStateTeammateSummary,
  TeammateStatus,
} from '@excitedjs/dreamux-types';

import type { AgentEntityIdentity } from '../agent/identity.js';
import type { TeammateCollection } from '../agent/index.js';
import type { AgentService } from '../agent/service.js';
import type { DispatcherCoreEventPublisher } from '../dispatcher-core-events/index.js';
import type { TeamRecordHandle } from './store.js';

export interface TeamRosterDeps {
  readonly teamId: string;
  readonly record: TeamRecordHandle;
  readonly coreEvents: DispatcherCoreEventPublisher;
  readonly teammates: Pick<TeammateCollection, 'memberStatuses' | 'events'>;
}

/**
 * Runtime projection of one Team's contained Agents (leader + members) and
 * sole publisher of its aggregate `team.state` event.
 *
 * Seeded when the Team materializes and kept current by observing committed
 * identity transitions from the Team's member collection and leader Agent.
 * Nothing reads this projection back into a lifecycle decision, and it is
 * never persisted.
 */
export class TeamRoster {
  private readonly members = new Map<string, TeamStateTeammateSummary>();

  constructor(private readonly deps: TeamRosterDeps) {
    deps.teammates.events.on('state', (identity) =>
      this.publish(identity, 'teammate'),
    );
  }

  observeLeader(leader: Pick<AgentService, 'events'>): void {
    leader.events.on('state', (identity) =>
      this.publish(identity, 'team_leader'),
    );
  }

  /**
   * Take this Team's existing TeamMates into the roster once, at
   * materialization, before a fresh leader is created or adopted.
   */
  async seedMembers(): Promise<void> {
    for (const member of await this.deps.teammates.memberStatuses()) {
      this.remember(member.name, 'teammate', member.status);
    }
  }

  remember(
    name: string,
    role: TeamContainedRole,
    status: TeammateStatus,
  ): void {
    this.members.set(name, { teammateName: name, role, status });
  }

  publish(identity: AgentEntityIdentity, role: TeamContainedRole): void {
    this.remember(identity.name, role, identity.status);
    this.publishTeamState(identity.updated_at);
  }

  publishTeamState(occurredAt: number): void {
    if (!this.deps.coreEvents.hasSources()) return;
    const team = this.deps.record.current;
    if (team === null) {
      throw new Error(`Team ${JSON.stringify(this.deps.teamId)} is not booted`);
    }
    this.deps.coreEvents.publish({
      schemaVersion: 1,
      kind: 'team.state',
      occurredAt,
      teamName: team.team_id,
      leaderName: team.leader_name,
      status: team.status,
      teammates: [...this.members.values()],
    });
  }
}
