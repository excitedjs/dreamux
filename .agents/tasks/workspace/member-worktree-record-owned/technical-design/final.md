# Final technical solution

## Summary

The entity record is the only owner of a managed checkout. A record is written
first with a worktree fact that says "managed, no checkout yet"; one
`WorktreeManager.materialize` call creates the checkout behind that record; one
`WorktreeManager.cleanup` call reclaims it. Creation, reopen, close, dissolve,
failed creation, and recovery all go through those two calls, so the
claim/lock/occupancy machinery #523 added, and the sibling occupancy query that
predates it, are not needed.

## Worktree state

`AgentEntityWorktreeIdentity` keeps its shape and its value set. One existing
value widens:

- `deleted` now means "managed, and no checkout exists for this record". A new
  managed record is written with it, a reclaimed checkout settles to it, and a
  failed or cancelled materialize leaves it. No new state is added: "no
  checkout" is one fact however it came about, and the action it calls for
  (materialize before the runtime starts) is the same.
- `managed-active` is written only after `materialize` returned.
- `retained-unique-commits` stays readable: an earlier release wrote it, so
  removing it would make existing records fail to load.

`createdCheckout` disappears from `TeamMateSharedWorkspace`: whether this attempt
made a checkout is the record's own state now, not a side channel.

## Materialize

`WorktreeManager.prepare` computes and validates the managed spec (Dreamux-home
guard, repository root, slug, branch, base ref, path, `.workspace` boundary) and
returns it with `cleanup_state: 'deleted'`. It no longer runs `git worktree add`.

`WorktreeManager.materialize({ source_repo, worktree }, signal)`:

1. Fails loudly when `worktree.path` already exists. The path derives from a
   dispatcher-global entity name, so in normal operation nothing is there. An
   existing path is a crash leftover or another owner's checkout, and this
   record may neither adopt nor delete it.
2. Reads `.dreamux-worktree.json` from `source_repo`.
3. Runs `git worktree add [-b branch] path (branch|base_ref)` as a cancellable
   process tree (no `-b` when the branch exists, as on reopen).
4. Runs the foreground setup script as a cancellable process tree.
5. On cancellation of step 3, or failure or cancellation of step 4, removes what
   this call created (`rm -rf path`, then `git worktree remove --force --force`
   when Git still lists the path, which also clears Git's `initializing` lock)
   and rethrows. A `git worktree add` that fails on its own is not rolled back:
   Git cleans up its own failed add, and that failure can be a collision with a
   checkout another owner created between step 1 and step 3.
6. Returns the worktree with `cleanup_state: 'managed-active'`.

Rollback never deletes the branch (unchanged).

### Agent side

`RuntimeGeneration.startFromRecord` materializes when the identity is `managed`
and `deleted`, before the reopen transition and before the runtime lease. That
covers a new member's first start and the reopen of a member whose checkout was
reclaimed, replacing `reprepareDeletedManagedWorktree`. It runs outside
`state.update` and writes `{ worktree }` after it returns. `stopRuntime` aborts
the in-flight materialize right after bumping `stopGeneration`, so `close`,
Team dissolve (closes members), `workflow_stop` (closes its locked handles), and
shutdown cancel it through the paths they already take.

A creation that fails in materialize surfaces as a failed first submission; the
existing `closeAfterFailedCreation` leaves a closed record whose checkout state
is `deleted`. That is the operator decision that failed creation keeps its
record.

### Team side

`TeamCollection.prepareWorkspace` only prepares the spec; the Team record is
created with `cleanup_state: 'deleted'`. `TeamService.startCreated`
materializes first, before the initial prompt starts the leader runtime, then
writes the record's `worktree`. The Team sits in the collection's `starting` map
for that whole step, so `stopForHost` reaches it and aborts the materialize. A
failure takes the existing `abandonCreated` path, which now builds its closed
patch with the same function dissolve uses (`cleanup-pending` exactly when a
checkout is still there). `createdCheckout` and `discardUnclaimedCheckout` are
deleted.

A Team still inside `team.create` is not reachable by `team.dissolve`: dissolve
joins the construction (unchanged) and the creating caller is the one waiting
on it. Shutdown is what cancels a Team's own checkout creation.

## Process-tree cancellation

`worktree/process-tree.ts` owns one primitive used by `git worktree add` and the
foreground setup script:

- POSIX: spawn with `detached: true` (own process group); on abort
  `process.kill(-pid, 'SIGKILL')`. Normal exit kills nothing, so a setup
  script's daemonized descendants keep running (existing test).
- Windows: spawn normally; on abort `taskkill /pid <pid> /T /F`, which walks the
  live tree from the still-running root. A Job Object is not used: at normal
  exit it would have to be leaked or closed, and closing a kill-on-close job
  terminates descendants a successful setup intentionally left running.
- A kill that finds the tree already gone is ignored; any other kill failure is
  rethrown so rollback never races a live tree.

Background setup (`background: true`) is not part of checkout creation: once
spawned it is neither tracked nor cancelled, as today. No crash hardening: a
setup tree orphaned by a daemon crash is not tracked (operator decision).

## Reclaim

`WorktreeManager.cleanup(owner, { force })` stays the one reclaim
implementation.

- Member close (`AgentService.transitionToClosed`) keeps calling it inline.
- Team dissolve: the non-forced precheck assesses the Team's own checkout and
  every member whose checkout is non-terminal (live, cold, or closed and
  retained). Any blocked target refuses with `TEAM_DISSOLVE_BLOCKED`, naming the
  Team checkout and each member with its reason. After the closed write,
  `TeammateCollection.destroy(note, { force })` closes every member and then
  reclaims every member's remaining managed checkout with the dissolve's
  `force`. That covers a member that dirtied its checkout after the precheck and
  a member closed earlier with a retained checkout. The Team's own pending
  cleanup then settles as today.
- Startup recovery of `cleanup-pending` Team records is unchanged. Members cut
  off by a crash mid-dissolve stay as inert residue under a closed Team, the
  existing dissolve stance. No member recovery is added.

## Occupancy and naming

`AgentEntityCollectionStore.findManagedWorktreeOwner`,
`assertManagedWorktreeAvailable`, and the `siblings` dependency are deleted.
Managed paths derive from dispatcher-global names. The one remaining overlap is
a Team's `team-<id>` slug against a dispatcher member literally named
`team-<id>`. Materialize's "path must not exist" check plus Git's own refusal to
add over an existing path make that a loud creation failure; a checkout is never
shared or deleted by the wrong owner.

## Team-scoped spawn

Team members accept `repo`. Omitted: the unchanged reuse-cwd loan of the Team
directory. `managed` without `path`: the source is the Team record's
`source_repo` (the main repository even when the Team directory is a linked
managed worktree), and `base_ref` defaults to the Team directory's `HEAD` commit
resolved at spawn time. A Team whose directory is not in a Git repository
refuses with an explicit error. Explicit `path` and `reuse-cwd` behave as for
Dispatcher members.

## Workflow

`agent(prompt, { repo })` and `isolation: "worktree"` (shorthand for
`repo: { mode: "managed" }`, mutually exclusive with `repo`) are parsed in the
runner protocol and passed to `createLocked`. Locked creation returns before the
first submission starts the runtime, and the run holds the handle before it
submits, so `workflow_stop` reaches an in-flight materialize through the handle
close it already performs. No journal change.

## Removed

- `reprepareDeletedManagedWorktree`, `assertManagedWorktreeAvailable`,
  `findManagedWorktreeOwner`, the `siblings` dependency, `createdCheckout`,
  `discardUnclaimedCheckout`, the second worktree assessment inside the dissolve
  closed-record patch.
- The two known limitations in
  `add-worktree-setup-script/technical-design/final.md` (setup cannot be
  cancelled; setup is tied to prepare).

## Docs

`service/CLAUDE.md` (team/ and worktree/ entries, dissolve invariant, "A Team
lends its directory" invariant), `.agents/domains` (dispatcher-orchestration,
state-config-and-files, service-topology), `.agents/product/README.md`, skills
`teamwork`, `dynamic-workflow` (with `references/ultracode.md`),
`dreamux-maintenance` (with `references/service-lifecycle.md`), and one minor
change file.