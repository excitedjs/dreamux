# Guide cross-repository TeamMate delegation via repo

## Current state

- Goal: Encourage TeamLeaders to specify repo on teammate.spawn for cross-repository work so dedicated TeamMates run in the target repository
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/builtin-skills/guide-cross-repo-teammate-spawn/requirement.md)
- Final solution: [Cross-repository delegation guidance](/.agents/tasks/builtin-skills/guide-cross-repo-teammate-spawn/technical-design/final.md)
- Solution review Issue: N/A; operator confirmed the proposal directly via interactive card.
- Blockers: None.
- Next action: Open a pull request targeting `next`, wait for required CI, and request merge authorization on an interactive card.
- Related tasks: Builds on [Guide proactive TeamMate collaboration without repeated skill loads](/.agents/tasks/builtin-skills/guide-proactive-teamwork/README.md) and [Record-own managed worktrees; add Team member and Workflow repo](/.agents/tasks/workspace/member-worktree-record-owned/README.md).

## Development approval

- Status: Granted by the operator on 2026-12-28 via interactive solution-approval card ("同意并开始开发").
- Approved implementation boundary: `packages/dreamux/skills/team-leader/teamwork/SKILL.md`, `packages/dreamux/src/service/team/leader.ts`, `packages/dreamux/src/service/agent/mcp.ts`, affected `.agents/` knowledge owners, and one Rush patch change file for `@excitedjs/dreamux`. Excludes `dispatcher-workflow`, `dynamic-workflow`, schemas, runtime/worktree logic, and persisted formats.

## Delivery

- Pull request: [#528](https://github.com/excitedjs/dreamux/pull/528).
- Verification: [Validation and review adjudication](/.agents/tasks/builtin-skills/guide-cross-repo-teammate-spawn/verification.md)
- Knowledge closeout: Updated [product behavior catalog](/.agents/product/README.md) and [model-facing writing reference](/.agents/domains/model-facing-writing.md). Directory `CLAUDE.md`, [glossary](/.agents/glossary.md), [root routing](/.agents/root.md), and `dreamux-maintenance` are N/A (no local code invariants, new terms, routing changes, or config/state schema changes).
