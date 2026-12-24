# Final technical solution

## Summary

The entity record is the only owner of a managed checkout. A record is written
first with a worktree fact that says "managed, no checkout yet" (`deleted`); one
`WorktreeManager.materialize` call creates the checkout behind that record and
activates it; one `WorktreeManager.cleanup` call reclaims it. Creation, reopen,
close, dissolve, failed creation, and recovery all go through those two calls,
so the claim/lock/occupancy machinery #523 added, and the sibling occupancy
query that predates it, are not needed.

This revision restarts from the first record-owned commit of PR #524 and fixes
the defects independent review found in it. It does not carry the later
hardening commit: that commit widened rollback to every failed add on a
directory-only ownership proof (deleting a foreign Git registration), added a
porcelain-first source-root lookup that broke bare-backed and
separate-git-dir repositories, and threaded a `cleanupWorktree` flag through
three layers.

## Worktree state

`AgentEntityWorktreeIdentity` keeps its shape. Team records and Agent identities
share this type, and both use the states below identically. One existing value
widens and one value is added (operator decision, 2026-12-24: "采用 preparing，团队和成员同构"):

- `deleted` means "managed, and this record owns no checkout". A new managed
  record is written with it, a reclaimed checkout settles to it, and a failed or
  cancelled materialize leaves it. Because it owns nothing, `deleted` is
  terminal for `assessCleanup` and `cleanup`: whatever is on the path then is
  not this record's and is never touched. (Without that rule a failed fresh
  spawn that collided with an existing checkout would reclaim that checkout on
  its failure close.)
- `preparing` (new) means "this record may have created the checkout at
  `path`, and it was never activated". `materialize` writes it
  after proving nothing is at the path and before `git worktree add`, so any
  worktree Git lists at that path can only be this record's (even one a killed
  add left detached and `locked initializing`, before it set HEAD),
  and no runtime ever worked in it. `WorktreeManager.cleanup` is the only
  reader: it removes that registration with
  `git worktree remove --force --force` regardless of `force` (there is no
  user work to protect) and settles `deleted`. A host crash between the add
  and activation therefore leaves a record that the next ordinary access
  cleans up, instead of an occupied path no record owns.
- `managed-active` is written only by the activation step inside
  `materialize`.
- `retained-unique-commits` stays readable: an earlier release wrote it.

`createdCheckout` disappears from `TeamMateSharedWorkspace`.

## Materialize

`WorktreeManager.prepare` computes and validates the managed spec (Dreamux-home
guard, repository root via `rev-parse --show-toplevel` on the selected source,
slug, branch, base ref, path, `.workspace` boundary) and returns it with
`cleanup_state: 'deleted'`. It runs no `git worktree add`.

`WorktreeManager.materialize(owner, signal, persist)` (`persist` is the
caller's own record write for `{ worktree }`):

1. Reads and validates `.dreamux-worktree.json` from `source_repo`.
2. Refuses, loudly, when anything is at `worktree.path` (checked with `lstat`,
   so a dangling symlink counts) or when Git already lists a worktree at that
   path (`git worktree list --porcelain`, canonical path comparison). The
   error names the path and says it is not this record's checkout; it does not
   suggest `prune` or forced removal of something whose owner is unknown.
3. Returns early with the abort reason if `signal` is already aborted, then
   persists `preparing`.
4. Runs `git worktree add [-b branch] path (branch|base_ref)` as a supervised
   process tree (no `-b` when the branch exists).
5. Runs the foreground setup script as a supervised process tree.
6. Persists `managed-active`.
7. On failure or cancellation of steps 4–6, once the process tree is proven
   ended, runs the `preparing` reclaim (below) and persists `deleted`. If
   termination could not be proven, nothing is removed, the record stays
   `preparing`, and the next access reclaims it.

The `preparing` reclaim: if Git lists a worktree at `worktree.path`,
`git worktree remove --force --force <path>` removes
checkout and registration (double force also clears the `initializing` lock a
killed add leaves). Nothing else is removed: no recursive `rm`, no other
registration, never the branch. Steps 4–6 are one rollback scope, so a failing
`post-checkout` hook (Git exits non-zero after registering a populated
checkout) and a failed activation write are reclaimed the same way as a
cancelled add. Team and Agent pass their existing record update as `persist`,
so neither has its own discard path. A reclaim whose final `deleted` write
fails leaves `preparing`, and the next reclaim finds nothing registered and
converges.

### Agent side

`RuntimeGeneration.startFromRecord` materializes when the identity is `managed`
and `deleted` or `preparing`, before the reopen transition and before the
runtime lease. A `preparing` record is reclaimed through `cleanup` first. It
then re-derives the managed spec through `WorktreeManager.prepare` from the
current dispatcher configuration (source, branch, recorded `base_ref`,
cleanup), as `origin/next` did on reopen. That keeps three `next` behaviors the
first #524 commit lost: a reopen after the operator moved the dispatcher
workspace lands under the new workspace, a legacy record pointing under
Dreamux home is refused by the home guard, and the `.workspace` boundary is
repaired. `stopRuntime` aborts the in-flight materialize, so `close`, Team
dissolve, `workflow_stop` (closes its locked handles), and shutdown cancel it
through the paths they already take.

A creation that fails in materialize surfaces as a failed first submission; the
existing `closeAfterFailedCreation` leaves a closed record whose checkout state
is `deleted` (operator decision: failed creation keeps its record).

### Team side

`TeamCollection.prepareWorkspace` only prepares the spec; the Team record is
created with `cleanup_state: 'deleted'`.

`TeamService.materializeWorktree()` is the one Team entry, idempotent (returns
when the record is not `managed` + `deleted`/`preparing`; reclaims `preparing`
through `cleanup` first) and joined while in flight. It is
called by `startCreated` before the initial prompt and by `submitInput` before
the leader starts, so a Team rebuilt from a `starting` record whose creation
was interrupted gets its checkout on its next turn (operator ruling,
2026-12-24, Item 2). Rebuild itself runs no Git command. A shutdown that
arrives after the record is published and before `startCreated` takes the
existing `abandonCreated` path instead of leaving a `starting` record behind.

`runDissolve` aborts and awaits an in-flight `materializeWorktree` before it
writes `closed`; the cancelled creation rolls back through materialize, so the
closed patch sees `deleted` (or `preparing` when termination was unproven). If the closed write then fails
the Team stays open, and the next turn materializes again. `stopForHost` aborts
it the same way.

## Process-tree supervision

`worktree/process-tree.ts` is deleted. `git worktree add` and the foreground
setup script run through one helper over `@excitedjs/dreamux-utils`
`SupervisedChild` (operator ruling, 2026-12-23, Item 1: reuse
`SupervisedChild` + `WindowsJob`):

- Clean exit (code 0): `await detach()` releases supervision without
  terminating descendants, so a setup script's daemonized children keep running
  across platforms (existing test). `SupervisedChild` keeps all OS differences
  internal: on Windows the Job keeps kill-on-close active while the command
  runs, and `WindowsJob.detach()` clears `LimitFlags` (`0`) before closing its
  handles, with no platform-specific option on `SupervisedChildOptions`.
- Non-zero exit, signal, or abort: `stop()` ends the whole tree, then the error
  propagates and materialize rolls back.
- A `stop()` that cannot prove termination raises a termination error;
  materialize skips rollback for it.

Background setup (`background: true`) keeps its `origin/next` behavior: spawned,
never tracked or cancelled. No crash hardening for setup trees orphaned by a
daemon crash (operator decision).

## Reclaim

`WorktreeManager.cleanup(owner, { force })` stays the one reclaim
implementation.

- Member close (`AgentService.transitionToClosed`) keeps its non-forced inline
  cleanup: a checkout with no uncommitted or unmerged changes is removed
  whenever a member closes (preserving its branch and commits), which is the
  documented `teammate.close` behavior. That
  includes a close racing a dissolve or a `workflow_stop`; a non-forced removal
  never discards work, so its timing relative to other runtimes does not need
  coordination.
- Team dissolve: the non-forced precheck assesses the Team's own checkout and
  every member whose checkout is non-terminal (live, cold, or closed and
  retained). Any blocked target refuses with `TEAM_DISSOLVE_BLOCKED`, naming
  the Team checkout and each member with its reason. A precheck that loses to a
  concurrently accepted dissolve returns that dissolve's receipt instead of a
  stale refusal.
- After the closed write, `destroyChildren` stops Workflows, the scheduler,
  every member (`TeammateCollection.closeAll`), and the leader. Only then does
  the post-destroy step reclaim, with the dissolve's `force`, every closed
  member's remaining managed checkout (`TeammateCollection.reclaimWorktrees`),
  followed by the Team's own pending cleanup. Forced removal therefore never
  races a live runtime of the Team. Members are enumerated by name and each is
  opened and reclaimed inside its own failure boundary (skipping inert
  directories without a valid identity), so one unreadable identity does not
  strand the rest.
- Abandoned creation uses the same order.
- On the Team side, "this closed record still owes a reclaim" is one
  predicate, `cleanup-pending` or `preparing`, read by the closed-record patch
  (which leaves `preparing` as it is, maps active `keep` checkouts directly to
  `kept`, and marks active `delete-on-close` checkouts `cleanup-pending`), the
  post-close settle, startup recovery, and record eviction.
  `worktree_cleanup_force` keeps its meaning: it applies to `cleanup-pending`;
  `preparing` needs no authorization.
- A `destroyChildren` failure is logged and the post-destroy step still runs,
  as `origin/next` already does for the Team checkout.

## Team-scoped spawn

Team members accept `repo`. Omitted: the unchanged reuse-cwd loan of the Team
directory. `managed` without `path`: the source is the Team record's
`source_repo`, or the Team directory when the record has none (a directory that
is in no Git repository then fails in `prepare` with an explicit error). Both an
omitted `base_ref` (defaults to `HEAD`) and an explicit one are resolved to a
commit in the Team directory, so `HEAD` / `HEAD~1` mean the Team's checkout, not
the main repository's. An existing branch ignores `base_ref`, as today. Explicit
`path` and `reuse-cwd` behave as for Dispatcher members.

## Workflow

`agent(prompt, { repo })` and `isolation: "worktree"` (shorthand for
`repo: { mode: "managed" }`, mutually exclusive with `repo`) are parsed in the
runner protocol and passed to `createLocked`, in both Team and Dispatcher
Workflow scopes. `workflow_stop` reaches an in-flight materialize through the
handle close it already performs. No journal change.

## Crash window

- Crash between `preparing` and activation: the record stays `preparing`. A
  member's next send/reopen, a live member's close, a Team's next turn, a
  dissolve, a Team's post-close settle, and startup recovery of a closed Team
  all reclaim it through `cleanup`, then creation proceeds as from `deleted`.
  Closing an already-closed member stays a pure record read, so it never
  races a concurrent send's reopen; that member's next send or its Team's
  dissolve reclaims instead.
- Termination that cannot be proven: `materialize` itself does not roll back
  and leaves `preparing`; the next access reclaims it, which can be the
  failure close that immediately follows (operator decision, 2026-12-24:
  "接受现状，只改文档").
- Crash after a dissolve commits `closed` and before member reclaim: member
  checkouts stay as inert residue under the closed Team, the existing
  `origin/next` dissolve stance; no startup member scan is added (operator
  decision, 2026-12-24). `dreamux-maintenance` says how to find and remove them.

## State and upgrade

`preparing` is a new accepted value of `worktree.cleanup_state` in both the
Agent identity and Team record loaders. Existing files stay readable as they
are; no migration and no `BREAKING:` note. A record left `preparing` is not
readable by an older daemon after a downgrade. The `dreamux-maintenance`
reference that owns the worktree state is updated in the same change.
`team.status` and history rows project `cleanup_state` as-is, so the public
`TeamWorktreeCleanupState` union in `@excitedjs/dreamux-types` gains
`preparing` (plain `minor` change note for that package).

## Removed

- `reprepareDeletedManagedWorktree`'s sibling occupancy check,
  `assertManagedWorktreeAvailable`, `findManagedWorktreeOwner`, the `siblings`
  dependency, `createdCheckout`, `discardUnclaimedCheckout`, the second worktree
  assessment inside the dissolve closed-record patch.
- `worktree/process-tree.ts` (first #524 commit) in favor of `SupervisedChild`.
- The two known limitations in
  `add-worktree-setup-script/technical-design/final.md` (setup cannot be
  cancelled; setup is tied to prepare).

## Review findings not taken

| Finding | Disposition | Reason |
| --- | --- | --- |
| Close during a cancelled reopen overwrites the earlier `closed_at` / note | Rejected | The newer close is a real close request; recording its time and note is truthful. |
| A checkout replaced on the same path and branch during setup | Rejected | No caller does this; guarding it needs filesystem identity tracking for a fabricated scenario (whitepaper §1). |
| Clean replacement checkout removed by path on ordinary close | Rejected | Inherited from `origin/next`; same fabricated replacement premise. |
| Retry `send` racing an unpublished reopen's close | Deferred | Inherited race on `origin/next`; not widened here. |
| Forced removal of a Git-locked dirty checkout reported as `retained-dirty` | Deferred | Inherited classification in `cleanup`; unchanged here. |
| Host shutdown does not join a closed Team's in-flight reclaim | Deferred | Inherited on `origin/next`; the Windows test is fixed to wait for the Team checkout. |
| Malformed setup config leaves an empty `.workspace` boundary | Rejected | Cosmetic; the boundary is Dreamux-owned and self-ignoring. |
| Another checkout registered at the target path in the window between materialize's free-path check and its own `git worktree add` | Rejected | Needs an actor creating a worktree at Dreamux's private `.workspace/worktree/<repo>/<slug>` path within that window; no caller does this (whitepaper §1). A sequential collision is refused by the precheck before `preparing` is written. |
| A forced dissolve's member reclaim that ends `retained-error` is not logged | Rejected | The outcome is persisted on the member identity (`cleanup_state` and `cleanup_error`) and visible through status and history; dissolve teardown is best-effort by contract. |
| Enumerate `store.names()` and throw on `null` in `TeammateCollection.assessWorktrees()` | Rejected | `AgentIdentityStore.read()` already throws real I/O errors and `LegacyStateError` (failing precheck closed), and `TransactionalStore` writes atomically to disk before updating memory; `null` represents an inert directory without a valid `identity.json` (such as legacy `turn.jsonl` residue, which `state-config-and-files.md` forbids from blocking `team.dissolve`). `closeAll` and `reclaimWorktrees` are aligned to skip `null` directories as well (operator ruling: "保持 assessWorktrees，仅对齐空目录跳过"). |
| Thread Team worktree materialization inside `AgentService` input admission so a recovered `starting` Team bound to Feishu closes its receipt card if lazy setup fails | Rejected | Compound 3-fault scenario (host crash mid-creation + Feishu bind to a `starting` Team + failing setup on the recovery turn, whitepaper §1), and threading a Team-checkout hook into `AgentService` adds a reverse callback across the Team/Agent boundary (whitepaper §6). |
| Member B passing `repo.path` pointing inside Member A's disposable managed checkout fails cleanup after A closes | Rejected | Explicit `repo.path` inherits Dispatcher-scope behavior (`requirement.md` #1); pointing a source repository path at another disposable checkout is an unsupported caller topology on `next` (whitepaper §1). |

## Verification

Rush `build`, `lint`, `test`, `typecheck:tests`; `.agents/scripts/check.mjs`;
`git diff --check`. Real-Git regression tests for: refusal of an existing path,
dangling symlink, and registered-but-missing path (foreign registration left
intact); rollback after a failing `post-checkout` hook, a cancelled add, a
cancelled setup, and a failed activation write; a `preparing` record left by a
simulated crash being reclaimed on the next member send, Team turn, close,
and closed-Team recovery; failed fresh spawn never
removing a colliding checkout; failed foreground setup ending its descendants
before rollback; dissolve reclaiming member checkouts only after the leader
stopped; one unreadable member identity not stranding the rest; stale-refusal
race; pathless Team member with explicit `HEAD~1` on a Team branch ahead of
main; reopen after a dispatcher workspace move; rebuilt `starting`/`deleted`
Team materializing on its next turn; dissolve cancelling a lazy Team
materialize; Dispatcher-scope Workflow `isolation: 'worktree'`.

## Docs

`service/CLAUDE.md`, `.agents/domains` (dispatcher-orchestration,
state-config-and-files, service-topology), `.agents/product/README.md`, skills
`teamwork`, `dynamic-workflow` (with `references/ultracode.md`),
`dreamux-maintenance` (with `references/service-lifecycle.md`), and minor
change files for `@excitedjs/dreamux` and `@excitedjs/dreamux-utils`.
