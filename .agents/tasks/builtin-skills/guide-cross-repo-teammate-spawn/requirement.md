# Requirement

## Initial request

Operator (2026-12-28, verbatim):

> 看下现在是不是要在哪里强调一下，如果要跨仓库协作，teammate.spawn 应该积极指定 repo，以分配专门在对应仓库工作的 teammate

## Current alignment

- Status: Clarified and ready for final solution approval.
- Confirmed current behavior and evidence:
  - `packages/dreamux/skills/team-leader/teamwork/SKILL.md` frames `repo` almost
    exclusively around avoiding same-repository parallel write collisions;
    `path` and `reuse-cwd` appear only as mechanical parameter details with no
    cross-repository delegation guidance.
  - `packages/dreamux/src/service/team/leader.ts` describes TeamMates in the
    TeamLeader append prompt only as "sharing the Team workspace by default (or
    use optional isolated worktrees)", omitting cross-repository targeting.
  - `packages/dreamux/src/service/agent/mcp.ts` states the TeamLeader `spawn`
    and `repo` contract as "another directory or create an isolated managed git
    worktree" without explicitly naming another repository, and the Dispatcher
    `repo` property description omits the explicit `{ mode, path, ... }` option
    already described in the Dispatcher `spawn` tool description.
  - `packages/dreamux/skills/dispatcher/dispatcher-workflow/SKILL.md` does not
    discuss `repo` or cross-repository TeamMate allocation.
  - `packages/dreamux/skills/shared/dynamic-workflow/SKILL.md` already mentions
    explicit repository targeting via `repo.path` for scripted workflows.
- Desired outcome: Encourage TeamLeaders to proactively specify `repo` on
  `teammate.spawn` when collaborating across repositories so that a dedicated
  TeamMate runs directly in the target repository.
- Desired behavior:
  - `teamwork` explicitly teaches cross-repository delegation as a first-class
    use of `repo` alongside same-repository parallel isolation: when work spans
    another repository (reading source, cross-repo integration/debugging, or
    editing a sibling/dependency repository), proactively spawn a dedicated
    TeamMate with `repo: { mode: "managed", path }` (for isolated edits and
    branches) or `repo: { mode: "reuse-cwd", path }` (for read-only work or
    working directly in an existing checkout), rather than reaching across
    directories from the Team workspace.
  - `teamwork` states the practical reasons concisely: the TeamMate runs with
    the target repository as its working directory (picking up that
    repository's own project instructions, skills, and Git context), keeps
    managed edits isolated on their own worktree/branch with tracked lifecycle,
    and retains dedicated repository context across follow-up `send` turns.
  - The TeamLeader launch prompt (`leader.ts`) signals cross-repository
    targeting in its existing capability clauses without moving methodology into
    the prompt.
  - `teammate.spawn` MCP descriptions (`agent/mcp.ts`) keep short operational
    calling contracts, clarifying "another repository or directory" for the
    TeamLeader surface and completing the Dispatcher `repo` property
    description.
- Scope:
  - `packages/dreamux/skills/team-leader/teamwork/SKILL.md`
  - `packages/dreamux/src/service/team/leader.ts`
  - `packages/dreamux/src/service/agent/mcp.ts`
  - Owning documentation updates (`.agents/product/README.md` if capability
    summary changes, `.agents/domains/model-facing-writing.md` if needed) and
    one patch Rush change file for `@excitedjs/dreamux`.
- Non-goals:
  - Do not modify `packages/dreamux/skills/dispatcher/dispatcher-workflow/SKILL.md`.
  - Do not modify `packages/dreamux/skills/shared/dynamic-workflow/SKILL.md`.
  - Do not change MCP input/output schemas, `repo` validation, worktree
    materialization/cleanup behavior, or persisted record formats.
- Constraints and invariants:
  - Follow `.agents/domains/model-facing-writing.md`: single owner per rule
    (`teamwork` owns methodology, launch prompt carries compact capability
    direction and route, MCP descriptions carry calling contracts only).
  - Keep provider neutrality (no Feishu-specific text or examples) and
    current-contract prose (no history/migration wording).
  - Do not add per-turn or per-handoff skill reload mandates.

## Acceptance criteria

- `packages/dreamux/skills/team-leader/teamwork/SKILL.md` clearly guides
  TeamLeaders to proactively spawn dedicated TeamMates with `repo` (`managed`
  or `reuse-cwd` with `path`) for cross-repository work and explains the
  practical benefits (target-repo `cwd` context, isolated worktree/branch
  lifecycle for edits, persistent repo-focused follow-ups).
- `packages/dreamux/src/service/team/leader.ts` launch prompt mentions targeting
  another repository alongside shared workspace and isolated worktrees while
  remaining concise and keeping all existing launch-prompt contracts intact.
- `packages/dreamux/src/service/agent/mcp.ts` clarifies "another repository or
  directory" on TeamLeader `spawn` / `repo` descriptions and completes the
  Dispatcher `repo` property description, preserving all schema and hand-off
  contract tests.
- `packages/dreamux/skills/dispatcher/dispatcher-workflow/SKILL.md` is untouched.
- Repository build, lint, test, `typecheck:tests`, `.agents/scripts/check.mjs`,
  and `git diff --check` all pass.

## Decisions and unknowns

- Confirmed operator decisions:
  - 2026-12-28 (verbatim): "看下现在是不是要在哪里强调一下，如果要跨仓库协作，teammate.spawn 应该积极指定 repo，以分配专门在对应仓库工作的 teammate"
  - 2026-12-28 (verbatim): "可以，dispatcher-workflow暂时不动"
- Assumptions: None.
- Blocking unknowns: Pending final solution confirmation and development
  authorization card.
