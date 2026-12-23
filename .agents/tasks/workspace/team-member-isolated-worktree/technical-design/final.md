# Final Technical Solution

## Summary

Team-scoped `teammate.spawn` and Workflow `agent()` calls now opt into isolated
managed Git worktrees (or explicit target directories) using the canonical
`REPO_REQUEST_SCHEMA` contract, integrated with Team dissolve joint precheck and
post-stop reclamation, cancellable foreground setup / `git worktree add`, and
native Git preparing-lock creation ownership.

## Architecture and module boundaries

### 1. Repository request validation and workspace resolution

- `packages/dreamux/src/service/worktree/types.ts`: neutral `service-primitives`
  home for `TeamMateWorktreeRequest`, `WorktreeCleanupBlockedReason`,
  `BlockedMemberWorktree`, and the shared `hasPendingManagedCleanup()` predicate
  consumed by `AgentService`, `agent/worktree-cleanup.ts`, and `team/errors.ts`
  (eliminating cross-tier DTO imports from `agent/worktree-cleanup.ts` and
  `worktree/manager.ts`).
- `packages/dreamux/src/service/worktree/repo-request.ts`: rejects explicit
  whitespace-only `path`, `base_ref`, and `branch` uniformly across Dispatcher
  `teammate.spawn`, Team `teammate.spawn`, `team.create`, and Workflow `agent()`.
- `packages/dreamux/src/service/worktree/git.ts`: pure C-locale (`LC_ALL=C`,
  `LANG=C`) Git worktree commands, porcelain stanza parsing (including `locked`
  reasons and first-stanza-only main-entry reads), and `assertRegisteredWorktree`
  (refusing checkouts that still carry an unfinished `dreamux-preparing:` lock).
- `packages/dreamux/src/service/worktree/rollback-claim.ts`: native Git creation
  ownership via `git worktree add --lock --reason "dreamux-preparing:<uuid>"`.
  - `createPreparedWorktreeClaim()` binds a stateful `commit()` / `rollback()`
    handle to the attempt.
  - Callers passing `holdCreationLock: true` invoke `commit()` (verifying the
    exact lock token and calling `git worktree unlock`) **before** persisting
    durable identity, so a lost/replaced lock or unlock error never writes a
    `managed-active` identity against a foreign or still-locked checkout.
  - `rollbackPreparedWorktreeLock()` verifies both the exact lock token and that
    `<adminDir>/gitdir` still points to `<targetPath>/.git` (preserving
    `git worktree move`d checkouts), unlocks only its own verified `<adminDir>`,
    re-checks `<path>/.git === adminDir` immediately before invoking
    single-`--force` `git worktree remove --force` (never `--force --force`),
    and restores the preparing lock with atomic `flag: 'wx'` only if `adminDir`
    survives a failed removal.
- `packages/dreamux/src/service/worktree/manager.ts`:
  - `resolveGitRepo(cwd)` resolves normal, linked, bare-backed, and
    `--separate-git-dir` repositories using the main worktree entry; linked
    checkouts resolve omitted and relative `base_ref` (such as `HEAD` / `HEAD~1`)
    in the selected linked checkout while persisting the durable repository root
    as `source_repo`.
  - `probeGitRoot(cwd)` uses C-locale diagnostics plus direct `.git` readability
    checks so non-repo directories return `null` across all locales while
    corrupt/unreadable `.git` metadata propagates loudly.
  - `.dreamux-worktree.json` is read strictly from the trusted source checkout
    before `git worktree add`, never from an agent's own checked-out branch.
  - Forced cleanup on a dirty/unmerged worktree that fails removal (for example,
    a user-locked worktree) returns `retained-error` rather than masking the
    failure as `retained-dirty`.
- `packages/dreamux/src/service/worktree/workspaces.ts`:
  - `resolveSpawnWorkspace()` defaults Team-scoped `teammate.spawn` with omitted
    `repo` to `reuseCwdWorktree(teamWorkspace.runtimeCwd)` (`keep`), and handles
    Team-scoped `mode: "managed"` (defaulting `cwd` to `teamWorkspace.runtimeCwd`)
    and explicit `path` (including sibling/external repositories) symmetrically
    with Dispatcher scope.
  - `reprepareDeletedManagedWorktree()` validates surviving `source_cwd` against
    canonical `source_repo` via `probeGitRoot()`, holds the preparation lock
    through sibling occupancy verification, and commits the lock before
    returning the identity update patch.
  - Per confirmed operator ruling (Option 1, 2026-12-23), there is no deferred
    rollback queue or cross-layer rollback scheduler: cancelled creation
    rollbacks and already-started ordinary `teammate.close` cleanups complete
    inline.

### 2. Cancellable foreground setup and process-tree supervision

- `packages/dreamux-utils/src/windows-job.ts` & `supervised-child.ts`: added
  `WindowsJob.release()` (checking `SetInformationJobObject` return value before
  closing the handle) and `SupervisedChild.detach()` so clean foreground exits
  release supervision without terminating detached background descendants.
- `packages/dreamux/src/service/worktree/setup.ts`: unified foreground
  `.dreamux-worktree.json` setup and cancellable `git worktree add` (protecting
  against hanging `post-checkout` hooks) onto one `runSupervisedForeground()`
  executor using `SupervisedChild`: `detach()` on clean exit, `stop()` on abort
  (including aborts arriving during the 50ms non-zero-exit pipe-flush window),
  and `WorktreeTerminationError` propagation skipping unsafe rollback when
  process-tree termination cannot be proven.

### 3. Team member lifecycle and joint Team dissolve

- `packages/dreamux/src/service/agent/worktree-cleanup.ts` (classified under
  `service-agent-collection` in `packages/dreamux/.dependency-cruiser.cjs` and
  its R7 `namedEdgeRules`): cohesive owner for
  member worktree dissolve assessment (`assessMemberWorktrees`), cold member
  closing (`closeColdMembersForDissolve`), post-stop per-member best-effort
  cleanup (`cleanupClosedMemberWorktrees` with explicit `retained-error`
  logging), and `createMemberWithPreparedWorkspace` (prepare with
  `holdCreationLock`, verify occupancy, commit lock, create durable identity,
  inline rollback on failure).
- `packages/dreamux/src/service/agent/index.ts`, `service.ts`, `service-types.ts`,
  `runtime-generation.ts`, `factory.ts`:
  - `TeammateCollection` owns one `preparationAbort: AbortController` aborted on
    `stop()` / `destroy()` / `abortPendingPreparations()`, and receives
    `deferWorktreeCleanup: () => this.deps.record.current?.status === 'closed'`
    in Team scope (reading the committed `TeamRecordHandle` directly with no
    duplicate boolean mirror).
  - `RuntimeGeneration` holds per-attempt `startAbort` aborted in `stopRuntime()`
    so a hanging reopen setup cannot block dissolve or host stop.
  - `AgentService.transitionToClosed()` checks `shouldDeferWorktreeCleanup()`
    after `convergeRuntimeWork()`, shares `hasPendingManagedCleanup()`, and
    preserves original `closed_at` and `close_note` if a cancelled reopen left
    the durable identity `closed`.
  - `UnbuiltAgent.cleanupWorktree()` updates `{ worktree }` only without
    materializing closed entities or altering close history.
- `packages/dreamux/src/service/team/worktree-cleanup.ts`, `service.ts`,
  `errors.ts`, `leader.ts`, `leader-mcp.ts`, `mcp.ts`:
  - Non-forced `team.dissolve` jointly prechecks both the Team checkout and all
    non-terminal managed `delete-on-close` member worktrees (live, cold, and
    previously closed residual `cleanup_state !== 'deleted'`), throwing
    `TEAM_DISSOLVE_BLOCKED` naming every blocked target and reason.
  - Once `updateRecord(...)` commits `status: 'closed'` on the Team record,
    `deferWorktreeCleanup` immediately reads `true`, `destroyChildren()` aborts
    pending preparations and stops Workflows, scheduler, members, and TeamLeader
    in order; only afterward does `reclaimDissolvedTeamWorktrees()` clean closed
    member worktrees (honoring `force`) and then the Team's own checkout.
    `abandonCreated()` performs the same non-forced member cleanup after closing
    children. Startup recovery continues to settle only the closed Team's own
    `cleanup-pending` checkout from `record.json`; member `retained-error` or
    interrupted member cleanup under a closed Team is logged rather than retried
    on restart.

### 4. Workflow `agent()` worktree options and model-facing surfaces

- `packages/dreamux/src/service/workflow-service/protocol.ts` & `run.ts`:
  `agent(prompt, opts?)` accepts `isolation: 'worktree'` (shorthand for
  `repo: { mode: 'managed' }`, mutually exclusive with `repo`) or full `repo`
  validated against `REPO_REQUEST_SCHEMA` + `repoRequest()`. `WorkflowRun`
  aborts `stopAbort` in `closeOnTerminalIntent()` for all terminal intents
  (including runner-reported `failed`), and delegates closed-agent cleanup to
  ordinary `handle.close()` (deferring to Team dissolve once the Team's
  committed record status is `closed`).
- `packages/dreamux/src/service/agent/mcp.ts`, `team/leader-mcp.ts`,
  `team/mcp.ts`, `team/leader.ts`, `worktree/repo-request.ts`,
  `skills/team-leader/teamwork/SKILL.md`, and
  `skills/shared/dynamic-workflow/{SKILL.md,references/ultracode.md}`: expose
  `repo` on TeamLeader `teammate.spawn`, echo `repo: { path, branch }` only when
  explicit, document per-worktree cleanup policies on dissolve (including that
  removing a tracked-clean `delete-on-close` worktree deletes gitignored local
  files such as `.env` or build outputs as disposable), document Workflow
  `isolation: 'worktree'` / `repo`, and explicitly warn TeamLeaders that
  `teammate.close` removes a member's managed `delete-on-close` worktree and
  should only be called once sure the TeamMate is no longer needed.

## Verification plan

- Real-Git integration tests in `packages/dreamux/tests/team-member-worktree.test.ts`
  and `packages/dreamux/tests/workflow-worktree.test.ts`, plus MCP schema and
  projection assertions in `mcp-tool-descriptions.test.ts` and
  `mcp-result-projections.test.ts`.
- Full monorepo Rush gates: `build`, `lint`, `typecheck:tests`, `test`, plus
  `node .agents/scripts/check.mjs` and `git diff --check`.
