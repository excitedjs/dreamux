# Extend plugin platform and add external Swarm plugin

## Current state

- Goal: Extend Dreamux's runtime-neutral plugin platform (`@excitedjs/dreamux-types` and Core) so external plugins can inject MCP tools, observe launch identity, orchestrate Team members, and dynamically activate on inbound keywords via session-preserving launch refresh — and deliver the external `@excitedjs/dreamux-plugin-swarm` plugin package implementing shared-board Swarm collaboration triggered on `swarm it`.
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/architecture/external-swarm-plugin/requirement.md)
- Initial draft: [Initial draft](/.agents/tasks/architecture/external-swarm-plugin/technical-design/draft.md) (superseded by Final design after architecture review)
- Final solution: [Final design](/.agents/tasks/architecture/external-swarm-plugin/technical-design/final.md) (incorporating all Blocking and Important findings from independent architecture review `tm-arch-swarm-nae0`)
- Verification: [Verification record](/.agents/tasks/architecture/external-swarm-plugin/verification.md)
- Classification: Complex (crosses `@excitedjs/dreamux-types`, `@excitedjs/dreamux` plugin/MCP/agent/team seams, and new external plugin package `packages/plugins/swarm/`).
- Related tasks:
  - `builds-on`: [Record-owned managed worktrees](/.agents/tasks/workspace/member-worktree-record-owned/README.md) (PR #524, merged into `next`) — Team member isolated managed worktrees and joint dissolve reclamation.
  - `builds-on`: [Enable proactive ordinary-member messaging](/.agents/tasks/mcp/enable-team-member-messaging/README.md) — existing ordinary-member `teammate.send` / #471 owner reporting baseline.

## Operator authorization

- On 2026-12-29, after closing PR #523 (superseded by #524) and aligning on the external-plugin + dynamic `swarm it` architecture across all five runtimes, the operator explicitly confirmed:
  - Build Swarm as an external plugin (`@excitedjs/dreamux-plugin-swarm`, compiling strictly against `@excitedjs/dreamux-types`).
  - Trigger dynamic MCP tool and skill injection on inbound keyword `swarm it` (matching AGY's on-demand activation model, via session-preserving launch refresh across runtimes).
  - Deliver Core plugin platform extensions and the Swarm plugin in one PR, and granted full authority to drive design, independent review, implementation, verification, knowledge closeout, and PR creation targeting `next` (merge, publish, and Team dissolution remain excluded and require separate explicit operator confirmation).
