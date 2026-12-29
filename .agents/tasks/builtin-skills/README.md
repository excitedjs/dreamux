# Builtin Skills Tasks

## Scope

- Bundled Dreamux skills shipped in the npm package: their routing, references, and model-facing contracts.

## Code signals

| Area | Current code signal |
| --- | --- |
| Bundled skill sources | `packages/dreamux/skills` |
| Bundled skill root resolution | `packages/dreamux/src/platform/paths.ts` |
| Runtime injection | `packages/dreamux/src/service/dispatcher-service/agent.ts` |

## Child Scopes

## Tasks
- [Adopt the lean managed-daemon self-upgrade SOP](/.agents/tasks/builtin-skills/adopt-lean-self-upgrade-sop/README.md) — Replace the unrunnable staged/independent-operator self-upgrade SOP with the lean four-step procedure, and realign every knowledge owner that documents the old contract
- [Teach the TeamLeader that a TeamMate is not a subagent](/.agents/tasks/builtin-skills/teamwork-teammates-are-not-subagents/README.md) — Make the bundled teamwork skill tell a TeamLeader to hand members the question and its own framing as evidence, and to reopen the premise when review rounds keep adding mechanism, instead of using members as subagents of a frozen design
- [Guide proactive TeamMate collaboration without repeated skill loads](/.agents/tasks/builtin-skills/guide-proactive-teamwork/README.md) — Encourage useful TeamMate delegation, consult teamwork only for missing guidance, and explain standing identity consequences
- [Guide cross-repository TeamMate delegation via repo](/.agents/tasks/builtin-skills/guide-cross-repo-teammate-spawn/README.md) — Encourage TeamLeaders to specify repo on teammate.spawn for cross-repository work so dedicated TeamMates run in the target repository
