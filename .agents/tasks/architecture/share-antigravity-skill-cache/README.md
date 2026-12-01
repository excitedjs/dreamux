# Share Antigravity skills cache across runtimes

## Current state

- Goal: Reuse one shared skill-view cache directory per skillSources set for Antigravity skills-only launches (including ACP), unifying the manifest-validated cache primitive with Claude Code in @excitedjs/dreamux-utils
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/architecture/share-antigravity-skill-cache/requirement.md)
- Final solution: [Shared skill add-dir cache design](/.agents/tasks/architecture/share-antigravity-skill-cache/technical-design/final.md)
- Verification: [Local gates and deterministic coverage](/.agents/tasks/architecture/share-antigravity-skill-cache/verification.md)
- Solution review Issue: Not created.
- Blockers: None.
- Next action: Open PR to `next`, request Devbox external review and GitHub approval, wait for required CI, and obtain merge authorization through an interactive card.
- Related tasks: Builds on [Integrate Antigravity runtime](/.agents/tasks/architecture/integrate-antigravity-runtime/README.md) and [Support Antigravity structured output](/.agents/tasks/architecture/support-antigravity-structured-output/README.md).

## Stage decisions

- 2026-12-01 intake: After confirming PR #501 merge into `next`, initialized
  this follow-up task per the operator's request ("先给501合入吧，然后再开一个
  pr 修复这个问题") to share Antigravity skills-only cache directories across
  runtimes like Claude Code.
- 2026-12-01 solution: After clarifying how the shared `dreamux-utils`
  primitive parameterizes `providerDir` and `skillsSubdir`, the operator
  selected "确认方案并授权开发" on the solution-confirmation and
  development-authorization card, approving the shared primitive, removal of
  Claude Code's private copy, and Antigravity skills-only cache reuse, and
  authorizing `implementation`.

## Development approval

- Status: Granted on 2026-12-01 through the solution-confirmation and
  development-authorization card ("确认方案并授权开发").
- Approved implementation boundary: `@excitedjs/dreamux-utils`
  (`src/skill-add-dir.ts`, `src/index.ts`, tests, README),
  `@excitedjs/agent-runtime-claude-code` (`src/runtime.ts`, removal of
  `src/skill-adapter.ts` and `src/skill-materializer.ts`, tests, README),
  `@excitedjs/agent-runtime-antigravity` (`src/native-customizations.ts`,
  tests, README), Rush change files, and `.agents/` domain/product docs. No
  changes to Dreamux Core, `dreamux-types`, or `AntigravityConfig`.

## Delivery

- Pull request: [PR #502](https://github.com/excitedjs/dreamux/pull/502).
- Knowledge closeout: Complete.
  - `.agents/domains/state-config-and-files.md`: Updated Antigravity shared skill cache layout and source pointers.
  - `.agents/domains/provider-runtime.md`: Updated Antigravity provider summary.
  - `.agents/product/README.md`: Updated Antigravity runtime provider section.
  - `packages/dreamux-utils/README.md`: Documented `skill-add-dir` export.
  - `packages/agent-runtime/claude-code/README.md`: Updated skill cache owner pointer to `@excitedjs/dreamux-utils`.
  - `packages/agent-runtime/antigravity/README.md`: Documented shared skill cache for skills-only launches.
  - `packages/dreamux/skills/dispatcher/dreamux-maintenance/`: N/A (rebuildable cache only; no config or persisted state shape changes).
  - `.agents/glossary.md`, `.agents/root.md`, directory `CLAUDE.md`: N/A (no new domain terms, routing paths, or directory invariants).
