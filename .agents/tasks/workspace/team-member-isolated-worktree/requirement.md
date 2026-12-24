# Requirement

## Initial request

- Operator asked to implement Phase 2 of the swarm-adaptation plan first: optional isolated Git worktrees for Team members spawned under a Team, with integrated Team dissolve assessment and cleanup.

## Current alignment

- Status: Approved and implemented (including Workflow worktree extension and Option 1 rollback simplification).
- Confirmed current behavior and evidence:
  - Team-scoped `teammate.spawn` MCP tool (`packages/dreamux/src/service/agent/mcp.ts`) does not advertise `repo` (only Dispatcher-root `spawn` advertises `REPO_REQUEST_SCHEMA`) and omits `repo: { path, branch }` from its return value.
  - `TeammateCollection.createFreshEntity()` (`packages/dreamux/src/service/agent/index.ts`) forces Team-scoped members onto `reuseCwdWorktree(scope.workspace.runtimeCwd)` and skips `resolveSpawnWorkspace()` and `assertManagedWorktreeAvailable()`.
  - `AgentService.transitionToClosed()` (`packages/dreamux/src/service/agent/service.ts`) already runs `WorktreeManager.cleanup(identity)` without `force` for `managed` + `delete-on-close` worktrees, and `reprepareDeletedManagedWorktree()` (`packages/dreamux/src/service/worktree/workspaces.ts`) already re-prepares deleted managed checkouts on reopen.
  - `UnbuiltAgent.close()` (`packages/dreamux/src/service/agent/factory.ts`) used by `TeammateCollection.destroy()` for never-materialized Team members currently writes `status: 'closed'` without running `WorktreeManager.cleanup()`.
  - `TeamService.dissolve()` (`packages/dreamux/src/service/team/service.ts`) assesses and cleans only the Team's own `record.worktree`; it does not assess member worktrees before accepting a non-forced dissolve and does not pass `force` through member teardown.
- Desired outcome: Allow TeamLeaders to opt into an isolated managed Git worktree (or explicit directory) via the same `repo` contract used by Dispatcher `teammate.spawn`, with coherent Team dissolve precheck/cleanup across all residual member `delete-on-close` worktrees and clear TeamLeader guidance that `teammate.close` removes a member's managed worktree.
- Desired behavior:
  - Team-scoped `teammate.spawn` reuses the canonical `repo` parameter (`REPO_REQUEST_SCHEMA`, symmetric with Dispatcher-root `teammate.spawn`).
  - Omitting `repo` preserves the current default: the spawned Team member shares the Team workspace (`reuse-cwd`, `cleanup: "keep"`), and the spawn receipt stays compact without echoing `repo`.
  - Passing `repo: { mode: "managed", base_ref?, branch?, cleanup? }` without `path` creates an isolated managed Git worktree registered against the Team's real source repository, defaulting `base_ref` to the Team workspace's current `HEAD`, running `.dreamux-worktree.json` setup (with rollback on setup failure), and returning `repo: { path, branch }` (and location text) in the spawn receipt.
  - Explicit `repo.path` and `repo.mode: "reuse-cwd"` work symmetrically with Dispatcher-root `teammate.spawn` (and also return `repo: { path, branch }` in the spawn receipt); requesting `mode: "managed"` without `path` in a non-git Team workspace fails loudly.
  - Non-forced `team.dissolve` jointly prechecks the Team's own managed `delete-on-close` worktree AND every Team member's non-terminal managed `delete-on-close` worktree — covering live held members, cold/never-materialized open members, and previously closed members whose worktree was not yet deleted (`cleanup_state !== "deleted"`, e.g. `retained-dirty` / `retained-unmerged` / `retained-error`). Any dirty or unmerged checkout blocks dissolve with `TEAM_DISSOLVE_BLOCKED` naming the blocked target(s) and reason(s), leaving the Team open and untouched.
  - Forced `team.dissolve({ force: true })` overrides blocked removal for both the Team's and all such members' managed `delete-on-close` worktrees, while never deleting `cleanup: "keep"` checkouts, reused directories, source repositories, or Git branches/commits.
  - Non-forced `team.dissolve` cleans up all clean `delete-on-close` member checkouts during teardown (live, cold, and previously retained-but-now-clean closed members); already-closed members whose worktree is cleaned update only their `worktree` record fields (preserving `closed_at` and `close_note`), and already-closed members with `reuse-cwd`, `keep`, or `deleted` worktrees remain untouched.
  - Model-facing surfaces (`teammate.close` description, TeamLeader `teammate.spawn` description, `team.dissolve` descriptions, bundled `teamwork` skill, and bundled `dynamic-workflow` skill + `ultracode` reference) accurately document isolated worktree options, dissolve checks, and that `teammate.close` cleans up a member's managed `delete-on-close` worktree so it should only be called once sure that TeamMate is no longer needed.
  - Workflow script `agent(prompt, opts?)` supports per-agent `repo` (reusing the canonical `REPO_REQUEST_SCHEMA` contract) and shorthand `isolation: 'worktree'` (equivalent to `repo: { mode: 'managed' }`, mutually exclusive with `repo`), across both Team-scoped and Dispatcher-scoped workflows (omitting `path` defaults to the Team workspace in Team scope or the Dispatcher workspace in Dispatcher scope; explicit `path` targets another repository).
  - Workflow finalization and `workflow_stop` close workflow agents normally (clean `delete-on-close` worktrees removed; dirty/unmerged retained; `keep` and `reuse-cwd` preserved); once a Team dissolve commits `closed` on its Team record, member and workflow agent closes defer physical worktree deletion until after all member and TeamLeader runtimes stop so active and residual worktrees follow the unified post-stop Team dissolve cleanup (while cancelled creation rollbacks and already-started ordinary closes complete inline per Option 1).
  - Managed `delete-on-close` worktree removal treats gitignored local files (such as `.env` or build artifacts) as disposable/regenerable: non-forced precheck and `git worktree remove` inspect tracked edits, non-ignored untracked files, and unmerged paths only, so removing a tracked-clean worktree deletes ignored files with the checkout (documented across product, domain, maintenance, skill, and MCP surfaces).
- Scope:
  - `packages/dreamux/src/service/worktree/` (`manager.ts`, `workspaces.ts`)
  - `packages/dreamux/src/service/agent/` (`index.ts`, `service.ts`, `service-types.ts`, `factory.ts`, `mcp.ts`, `worktree-cleanup.ts`)
  - `packages/dreamux/src/service/team/` (`service.ts`, `errors.ts`, `leader.ts`, `leader-mcp.ts`, `mcp.ts`, `worktree-cleanup.ts`)
  - `packages/dreamux/src/service/workflow-service/` (`protocol.ts`, `run.ts`, `index.ts`)
  - `packages/dreamux/skills/team-leader/teamwork/SKILL.md` and `packages/dreamux/skills/shared/dynamic-workflow/` (`SKILL.md`, `references/ultracode.md`)
  - Unit/integration tests under `packages/dreamux/tests/`, Rush change file, and KB closeout (`.agents/product/README.md`, `.agents/domains/dispatcher-orchestration.md`).
- Non-goals:
  - Shared message board (`board.jsonl` / `@mention`) — separate Phase 1 track.
  - Workflow-run-level shared worktrees on `workflow_run` (per-agent `agent(prompt, opts)` only).
  - Adding `force` to individual `teammate.close` MCP or Command.
  - Deleting Git branches or commits on member close or Team dissolve (existing Dreamux invariant).
  - Adding new persisted files, `identity.json` schema changes, or provider ABI changes.
- Constraints and invariants:
  - Omitting `repo` on Team-scoped `teammate.spawn` keeps inheriting the Team's shared workspace (`reuse-cwd`).
  - Automatic cleanup removes only managed `delete-on-close` worktrees and never deletes branches, commits, reused directories, or source repositories.
  - Closed entities are never materialized into live `AgentService` instances during precheck or cleanup.
  - Package/layer boundaries and lint gates remain intact (no sync IO in package source, max 700 code lines per file).

## Acceptance criteria

1. Team-scoped `teammate.spawn` exposes `repo` (`REPO_REQUEST_SCHEMA`); omitting `repo` inherits the Team's shared workspace as `reuse-cwd` (`keep`) with the unchanged compact receipt.
2. Team-scoped `teammate.spawn` with `repo: { mode: "managed" }` (omitting `path` and `base_ref`) creates an isolated managed worktree registered against the Team's real `source_repo`, branched from the Team workspace's current `HEAD`, runs `.dreamux-worktree.json` setup, enforces sibling occupancy, and returns `repo: { path, branch }` + location text in the receipt.
3. Explicit `repo.path`, `repo.base_ref`, `repo.branch`, `repo.cleanup`, and `repo.mode: "reuse-cwd"` work symmetrically on Team-scoped `teammate.spawn`; `mode: "managed"` without `path` in a non-git Team fails loudly.
4. Individual `teammate.close` cleans clean `delete-on-close` member worktrees, retains dirty/unmerged ones without losing work, preserves `keep` checkouts and branches, and `teammate.send` reopens a closed isolated member by re-checking out its branch.
5. Non-forced `team.dissolve` rejects with `TEAM_DISSOLVE_BLOCKED` naming the blocked member(s) when any live, cold/never-materialized, or previously-closed residual `delete-on-close` member worktree is dirty or unmerged, leaving the Team open and untouched; `cleanup: "keep"` and `reuse-cwd` never block.
6. Clean non-forced `team.dissolve` and forced `team.dissolve({ force: true })` remove eligible/forced `delete-on-close` worktrees across Team, live members, cold open members, and previously-closed residual members without materializing closed/cold `AgentService` instances, preserving `closed_at`/`close_note` on already-closed members and never removing `keep` checkouts, reused dirs, source repos, or Git branches/commits.
7. `teammate.close` description, TeamLeader `teammate.spawn` description, `team.dissolve` descriptions, bundled `teamwork` skill, and bundled `dynamic-workflow` skill accurately state the isolated worktree capability (including workflow `isolation: 'worktree'` and `repo`), dissolve checks, and that `teammate.close` cleans up a member's managed worktree so it should only be called when sure the TeamMate is no longer needed.
8. Workflow script `agent(prompt, opts?)` validates and supports both `isolation: 'worktree'` shorthand and full `repo` options (rejecting setting both, invalid `isolation`, unknown `repo` keys, and managed-only keys under `reuse-cwd`) across Team and Dispatcher scopes, cleans clean `delete-on-close` worktrees and retains dirty/unmerged ones on run completion, joins Team dissolve precheck/cleanup, and defers physical deletion during Team dissolve until after TeamLeader stops.
9. `rush build`, `rush lint`, `rush test`, `rush typecheck:tests`, `node .agents/scripts/check.mjs`, and `git diff --check` all pass.

## Decisions and unknowns

- Confirmed operator decisions:
  - Decision 1 (2026-12-21, interactive card): "复用 repo 参数 (Recommended)" — Team-scoped `teammate.spawn` reuses `REPO_REQUEST_SCHEMA` symmetrically with Dispatcher-root `teammate.spawn`.
  - Decision 2 (2026-12-22, chat reply to Decision 2 card): "联合检查并清理全部残留" — `team.dissolve` jointly assesses and cleans all non-terminal managed `delete-on-close` member worktrees (live, cold, and previously-closed residual).
  - Additional operator requirement (2026-12-22): "不过这里需要告知 teamleader，teammate 的 close 会清理他的 worktree，仅在确保不再需要该 teammate 时才调用 close 清理 teammate" — explicitly inform TeamLeaders that `teammate.close` cleans up a member's managed worktree and should only be called once sure the TeamMate is no longer needed.
  - Workflow worktree extension (2026-12-22): Operator requested "对了，workflow 也可以一起支持指定 worktree" and selected Option 2 ("选方案 2 吧" — "增加 isolation 简写") on interactive card — per-agent `agent(prompt, { repo })` reusing the canonical `repo` contract plus `isolation: 'worktree'` shorthand (equivalent to `repo: { mode: 'managed' }`, mutually exclusive with `repo`).
  - Ignored-file cleanup semantics (2026-12-23, Devbox review item 1): Operator ruled **"treat ignored files as disposable + document it"** — keep current Git behavior where removing a tracked-clean managed `delete-on-close` worktree deletes gitignored local files (e.g. `.env`, build artifacts) with the checkout as disposable/regenerable; do not add an ignored-file safety check, confirmation gate, or backup mechanism; document unambiguously across product, maintenance, skill, and MCP tool surfaces.
- Assumptions:
  - Isolated worktrees created from the Team workspace start from the Team's committed `HEAD` (standard `git worktree add` semantics; uncommitted changes in the Team directory are not copied).
- Blocking unknowns: None.
