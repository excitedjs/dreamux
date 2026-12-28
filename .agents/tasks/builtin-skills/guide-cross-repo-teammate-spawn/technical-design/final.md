# Technical Solution

## Owning components and intended behavior

This change touches three model-facing owners, strictly keeping each rule in its
single owning layer per `.agents/domains/model-facing-writing.md`:

1. **Methodology owner — `packages/dreamux/skills/team-leader/teamwork/SKILL.md`**
   - Opening paragraph: note that Team members share the Team workspace by
     default, can each get an isolated git worktree, or can be assigned to
     another repository.
   - `Delegate a Question or Outcome: Context, Not Control`:
     - Keep the existing shared-workspace parallel reading/editing and
       same-repository conflict isolation (`repo: { mode: "managed" }`) guidance.
     - Add explicit cross-repository collaboration guidance right alongside it:
       when work spans another repository (inspecting source, cross-repo
       debugging or integration, or editing a dependency/sibling repository),
       proactively spawn a dedicated TeamMate in that repository using `repo`
       rather than reaching across directories from the Team workspace.
     - Contrast the two modes concretely: use `repo: { mode: "managed", path }`
       when that member will edit files or run Git/build operations so it gets
       an isolated worktree and branch without dirtying the source checkout; use
       `repo: { mode: "reuse-cwd", path }` for read-only investigation or when
       working directly in an existing checkout.
     - State the practical payoff: running in the target repository's own
       working directory gives the member that repository's instructions,
       skills, and Git context, and keeps follow-up `send` turns focused on that
       repository.
     - Preserve the pathless Team-directory resolution details (`base_ref`
       default `HEAD`, existing branch ignores `base_ref`, explicit `path` when
       outside Git).
   - `TeamMate Tools` intro: mention selecting another repository or directory
     or creating a managed worktree.

2. **Launch capability signal — `packages/dreamux/src/service/team/leader.ts`**
   - In `teamLeaderSystemPrompt`, update the two existing workspace capability
     phrases so a TeamLeader knows cross-repository targeting exists even before
     loading `teamwork`:
     - MCP map entry for `teammate`:
       `` `teammate` (this Team's members, sharing the Team workspace by default, using isolated worktrees, or targeting another repository, and scripted workflows) ``
     - Collaboration guidance sentence:
       `'Dreamux TeamMates are better suited to team collaboration than native subagents: they share a workspace by default (or use isolated worktrees or target another repository), retain context across turns, and can use different models for complementary perspectives. ...'`
   - Do not add methodology, rules owned elsewhere, or extra sentences.

3. **Tool calling contracts — `packages/dreamux/src/service/agent/mcp.ts`**
   - TeamLeader `spawn` description and `repo` property description: change
     `another directory` / `a directory` to `another repository or directory`
     while keeping the exact calling contract and trailing pushed-completion
     sentence untouched.
   - Dispatcher `repo` property description: add the `{ mode: reuse-cwd | managed, path?, base_ref?, branch?, cleanup? }` clause to match the Dispatcher
     `spawn` tool description (which already mentions it).

## Implementation boundary and non-goals

- In scope:
  - `packages/dreamux/skills/team-leader/teamwork/SKILL.md`
  - `packages/dreamux/src/service/team/leader.ts`
  - `packages/dreamux/src/service/agent/mcp.ts`
  - Knowledge closeout in `.agents/product/README.md` (TeamLeader capability
    summary) and `.agents/domains/model-facing-writing.md` if needed.
  - One Rush `patch` change file for `@excitedjs/dreamux` (plain note).
- Out of scope:
  - `packages/dreamux/skills/dispatcher/dispatcher-workflow/SKILL.md` (explicit
    operator exclusion).
  - `packages/dreamux/skills/shared/dynamic-workflow/SKILL.md`.
  - Any schema, parser, runtime, worktree, or persistence code changes.
  - No prose-mirroring unit tests (per `.agents/domains/model-facing-writing.md`
    and `engineering-whitepaper` §7).

## Affected contracts, state, and compatibility

- No MCP schema changes, no config/state changes, no upgrade impact.
- All existing contract tests in `packages/dreamux/tests/team-leader-prompt.test.ts`,
  `packages/dreamux/tests/mcp-tool-descriptions.test.ts`, and
  `packages/dreamux/tests/bundled-skill-sources.test.ts` remain green without
  weakening any assertion.

## Verification plan

- Inspect full `git diff` against requirement and model-facing writing rules.
- Run focused tests (`team-leader-prompt.test.ts`, `mcp-tool-descriptions.test.ts`,
  `bundled-skill-sources.test.ts`).
- Run full monorepo gates:
  - `node common/scripts/install-run-rush.js build`
  - `node common/scripts/install-run-rush.js lint`
  - `node common/scripts/install-run-rush.js test`
  - `node common/scripts/install-run-rush.js typecheck:tests`
- Obtain independent review via a separate TeamMate runtime against requirement,
  approved solution, and `engineering-whitepaper`.
- Run `node .agents/scripts/check.mjs` and `git diff --check` at knowledge
  closeout.

## Unresolved decisions and known limitations

- None. Like all prompt and skill guidance, model adherence is behavioral
  guidance rather than runtime enforcement.
