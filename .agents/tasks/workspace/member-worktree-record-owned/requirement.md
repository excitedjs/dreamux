# Requirement

## Behavior

1. Team-scoped `teammate.spawn` accepts the same `repo` request (`REPO_REQUEST_SCHEMA`) as Dispatcher-scoped spawn.
   - Omitting `repo` keeps today's default: the member runs in the Team directory as `reuse-cwd`, cleanup `keep`, and the receipt does not echo `repo`.
   - `repo: { mode: "managed" }` without `path` creates an isolated worktree from the Team record's source repository (for a managed Team directory, the main repository it was created from). `base_ref`, omitted or explicit, is resolved in the Team directory and defaults to its `HEAD`. Setup runs. The receipt returns `repo: { path, branch }`.
   - Explicit `path` and `reuse-cwd` behave as under the Dispatcher.
   - A managed request whose source directory is not a Git repository fails with an explicit error.
2. Dispatcher-scoped members keep supporting the same request.
3. Workflow `agent(prompt, { repo })` accepts the same request; `isolation: "worktree"` is shorthand for `repo: { mode: "managed" }` and is mutually exclusive with `repo`. Both Team and Dispatcher Workflow scopes.
4. Non-forced `team.dissolve` assesses the Team's own managed `delete-on-close` checkout plus every member's (live, cold, or closed with a non-terminal or retained checkout). Any dirty or unmerged checkout refuses with `TEAM_DISSOLVE_BLOCKED`, naming each target and reason. `force: true` overrides; it never removes `keep` checkouts, reused directories, source repositories, branches, or commits.
5. The TeamLeader is told that `teammate.close` deletes a member's managed `delete-on-close` worktree and should be called only once the member is no longer needed.
6. Checkout creation (`git worktree add` and the setup script) is cancellable: dissolve, close, `workflow_stop`, and shutdown terminate its process tree and then reclaim through the ordinary path.
7. A failed or cancelled creation never removes anything it did not create, and never leaves behind what it did create. A host crash during creation leaves a `preparing` record that the next ordinary access (send/reopen, Team turn, close, dissolve, closed-Team recovery) reclaims; Team records and Agent identities behave identically.
8. Docs: `teamwork`, `dynamic-workflow` (including `references/ultracode.md`), and `dreamux-maintenance` skills; product catalog; service docs.

## Ownership requirement

The entity record (Team record or Agent identity) is the only owner of a managed checkout. It is written before any checkout exists. Creating and reopening a checkout share one materialize path; closing, dissolving, failed creation, and startup recovery share one reclaim implementation. No ledger, lock, claim, occupancy query, or startup disk scan.
