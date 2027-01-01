# Refactor plugin platform and external Swarm plugin architecture

## Current state

- Goal: Eliminate architectural degradation, concurrency/lifecycle defects, and 700-line gate ducking introduced in PR #529 across `@excitedjs/dreamux-types`, `@excitedjs/dreamux`, and `@excitedjs/dreamux-plugin-swarm` while preserving all user-visible product behavior.
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/architecture/refactor-plugin-platform-and-swarm/requirement.md)
- Final solution: [Final design](/.agents/tasks/architecture/refactor-plugin-platform-and-swarm/technical-design/final.md)
- Verification: [Verification](/.agents/tasks/architecture/refactor-plugin-platform-and-swarm/verification.md)
- Related tasks:
  - `builds-on`: [Extend plugin platform and add external Swarm plugin](/.agents/tasks/architecture/external-swarm-plugin/README.md) (PR #529, merged into `next`).
  - `builds-on`: [Code organization refactor](/.agents/tasks/architecture/code-organization-refactor/README.md) (R48, R57, R62, R71 layering and module ownership discipline).

## Development approval

- Status: Granted on 2026-12-30.
- Approved implementation boundary: Full behavior-preserving architectural redesign and defect-fix refactor across `@excitedjs/dreamux-types`, `@excitedjs/eslint-config`, `@excitedjs/dreamux` (plugin hooks/launch drafts, MCP delegates, Agent launch refresh & stream self-consistency, completion reporting, Team worktree/roster/lifecycle, scheduler/member-mcp origin cleanup, `.dependency-cruiser.cjs`), `@excitedjs/feishu-channel` (`TeammateActivityEvent.continues` COT handling under 2026-12-30 ruling #8 Option B1 and single-timeline `teammate.input` anchor/card opening under 2026-12-31 operator ruling), `@excitedjs/agent-runtime-{pi,unagent,antigravity}` (per-instance process-local live display IDs), `@excitedjs/agent-runtime-claude-code` (empty-pipeline idle interrupt ACK mapping), `@excitedjs/dreamux-plugin-swarm`, tests, KB/governance sync, and Rush change files, delivered as PR #530 targeting `next`.

## Delivery

- Pull request: PR #530 targeting `next`.
- Knowledge closeout: Complete — updated [current-architecture](/.agents/domains/current-architecture.md), [channel](/.agents/domains/channel.md), [dispatcher-orchestration](/.agents/domains/dispatcher-orchestration.md), [provider-runtime](/.agents/domains/provider-runtime.md), [service-topology](/.agents/domains/service-topology.md), [plugins](/.agents/domains/plugins.md), [state-config-and-files](/.agents/domains/state-config-and-files.md), [repository-operations-and-release](/.agents/domains/repository-operations-and-release.md), [glossary](/.agents/glossary.md), [product catalog](/.agents/product/README.md), package `CLAUDE.md` / `README.md`, and `dreamux-maintenance` (`references/service-lifecycle.md`).
