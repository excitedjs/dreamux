# Service Lifecycle And Reply Diagnosis

This reference owns current serve/daemon lifecycle, missing-reply, stuck-turn,
Workflow run-state, and cron job-store diagnosis, plugin doctor lines,
bundled-skill injection,
runtime app-server readiness, uninstall, and same-version restart cautions.

## Server And Service

- `dreamux serve` is the foreground server entry point. The public
  `dreamux daemon install|uninstall|start|stop|restart|status` command group manages
  the user service; `serve` is not self-daemonizing.
- `dreamux uninstall` removes the managed user service and recursively removes
  `DREAMUX_ROOT`, including other files and directories inside it. Its
  `--dry-run` checks existence and reports planned removal without enumerating
  root contents, deleting files, or unregistering the service. It does not
  guarantee that actual removal will succeed; permission and other filesystem
  errors still propagate. Paths are normalized before comparison: a removal
  path inside or containing a provider-derived operator runtime home is refused
  before any service mutation. Physical symlink aliases are not resolved.
  `dreamux daemon uninstall` removes only the service.
- Check the native manager only for service-lifecycle questions: launchd on
  macOS, systemd user services on Linux, and Task Scheduler on Windows. Explain
  before changing units, task registration, linger, environment, or shell startup.
- Windows installs one `Dreamux-<current-user-SID>` Password, limited task per
  account, with a user-logon trigger for a new task. A new task, conversion to
  Password or changed Task Data asks for the Windows account password in a
  native Windows credential dialog; the Windows Hello PIN is not that password.
  The dialog fixes the current account name; enter only its password, without
  replacing the name with a Microsoft-account email or alias.
  Never request or send the password through chat. Task Scheduler stores the credential;
  the registering PowerShell process passes it directly without sending it to
  JavaScript or putting it in configuration, Task Data, arguments, environment
  or logs. The dialog does not depend on a TTY branch. Cancellation or a native
  error aborts registration; dry runs do not open the dialog. Only an existing
  Password task with ordinal-equal Data receives an action-only update without
  another password prompt. Otherwise Action and Data are registered together
  from one COM definition through credentialed XML in that same PowerShell
  process, preserving existing triggers, settings, description and run level.
  An update error propagates without falling back to Interactive or S4U.
  New-task XML sets `RegistrationInfo.SecurityDescriptor` to grant the current
  SID, SYSTEM and Administrators full access for the Limited self-controller;
  updates do not explicitly reset an existing task's custom descriptor.
  A different `DREAMUX_ROOT` does not create a second managed task.
  Use `dreamux daemon status` to inspect it.
  Installation reads the registered Task Data and absolute WorkingDirectory;
  stop a running or queued task from outside the service before changing its root.
  Before registration, installation prepares current-user ownership and private
  ACLs for the log directory and existing logs, including daemon stdout/stderr,
  so logs created by an elevated installer remain usable by the limited task.
  Dry runs leave permissions unchanged.
  `serve` also prepares current-user ownership for the server log and each
  configured dispatcher's channel/workflow log before logging starts, preserving
  existing content. Private ACL inheritance alone does not set a new file's owner
  under an elevated token. These log files and directories are server-owned.
  Codex and Claude Code similarly prepare their own log directories and append
  files before child output begins, including during elevated foreground runs.
  Existing contents are preserved; provider logs remain private and owned by
  the current user for later limited service startup.
  Existing Administrators-owned logs may be adopted when the installing token
  has Windows owner/DACL write permissions; other owners remain refused with
  the affected path. Do not bypass a native access denial.
  The Task Action invokes the selected Node and published
  `dist/daemon/windows-entry.js` with the task name. TaskDefinition.Data owns
  `{ environment: Record<string, string>; execStart: string[] }`, including the
  installation PATH and business command. Its environment excludes
  `DREAMUX_ROOT`: the parent of the registered `<root>/state` WorkingDirectory
  supplies the root for startup, status, control, logs and restart notices.
  Refresh these snapshots through `daemon install`, not manual Data edits.
  The entry inherits the Scheduler environment and applies the captured map
  and registered root as case-insensitive overrides. Unrelated inherited values
  remain. Doctor validates the captured command and launch requirements, not
  equality with every inherited runtime variable.
  The reported `unitPath` is the native Task.Path, not a file or a file-ledger
  entry. `daemon uninstall` preserves config, state and logs.
  Password tasks run noninteractively without leaving the service console on
  the desktop. Login mode is separate from the trigger: a logon trigger does
  not become a boot trigger. Task Scheduler's `Hidden` setting only hides the
  task entry and is not the mechanism used for the service window.
- Use `dreamux doctor` to inspect configuration, provider loading, service
  state, and runtime app-server readiness. Use `dreamux status` for current
  Dispatcher and process facts; neither command proves Channel delivery.
- `dreamux doctor` prints one `plugin <name>` line per loaded plugin (its
  source, contributed providers, and top-level hook taps). A plugin load
  failure shows as one failed `plugin <name>` line in place of the per-plugin
  lines, so a missing line for another plugin does not mean it failed. A plugin that fails to
  load stops `dreamux serve`. A plugin hook that fails while an agent launches
  is logged with the plugin name and skipped; the launch continues without
  that plugin's additions.
- Current durable state is under `~/.dreamux/state/`, volatile runtime files are
  under `~/.dreamux/run/`, and logs are under `~/.dreamux/logs/`. Use the path
  authorities reported by Dreamux instead of guessing alternate roots.
- `~/.dreamux/state/plugins/<plugin-name>/` is each loaded plugin's own state
  subtree. It is that plugin's concern, not something this skill's generic
  inspection/repair procedures cover.

Graceful Dispatcher shutdown refuses new work before stopping children, waits for
already-admitted operations, and releases Channels after runtime cleanup.
A shutdown refusal means no new operation was accepted; it does not establish
the outcome of work accepted earlier. Inspect that work's state separately.

Windows managed `stop` and `restart` first give the serving process a cooperative
shutdown opportunity. Stop disables the task and reserves its root-hash Job. A
registered-root `server.status` query has a one-second timeout; the controller
retains the responding process as a member of the same Job before requesting
`server.shutdown` with that `expectedPid`. Acceptance is not process exit. The
request and retained-process exit wait share 15 seconds, not separate budgets.
An unavailable endpoint or an older server without the command proceeds to
forced cleanup; a lost response still grants the remaining wait. A hung server
cannot prevent forced cleanup after the deadline. Remaining owned processes,
including native runtime descendants, are terminated and awaited through held
handles. Task.Stop must report neither Running nor Queued state and zero
instances before the reservation is released; the prior Enabled state is
restored. The Job's `Global` name and current-user-only DACL let both processes
address the same object. An unrelated foreground server is not a shutdown
target. New tasks use `IgnoreNew`; restart completes stop before one Run, with
no Run after a failed stop. Start/restart require Running and a registered-root
`server.status` PID belonging to the service Job. This checks the admin endpoint,
not every provider or Dispatcher. Application cleanup gives open CoT cards a
bounded interrupted-terminal drain, without guaranteeing remote delivery during
network failure or process termination. Inspect persisted state after restart;
normal startup determines recovery. The logon trigger does not start the task at
boot before a user signs in.

A Windows restart issued from inside the service hands control to a short-lived
WMI-created Node process outside the service Job before stopping it. It invokes
the published entry with the registered task name, control verb and
WorkingDirectory. The caller reports `handedOff`, not restart completion; the
controller performs the same stop/start and readiness checks. A service-owned
installation preserves this result as `started: false, handedOff: true`; daemon
install and onboard output explicitly leave completion unconfirmed. For self-upgrade,
wait for the new server's existing one-shot resumed Dispatcher notice at the
registered root. Controller errors are written to that root's
`logs/daemon.stderr.log`. Scheduler state queries and registration shadows do
not prove native credential reuse or cross-session acceptance.

Delivered SIGTERM/SIGINT and accepted admin shutdown requests use the same
`dreamux serve` process-exit owner. It waits for startup before closing resources,
then exits 0 once shutdown completes, or logs and exits 1 on failure or its
15-second deadline. The Windows controller starts its own shared request/wait
deadline before sending the request, so the two bounds do not add grace time.
Under systemd a non-zero exit that was not requested through
`systemctl stop` restarts the service (`Restart=on-failure`). A runtime child
process can outlive a daemon that was cut off at the 15-second deadline, so
check for leftover runtime processes after such an exit.

## Native Runtime And Local IPC

- The logical admin endpoint remains `<DREAMUX_ROOT>/run/admin.sock`, with its
  sibling lock. On Windows it resolves to a named pipe with a protected
  current-user DACL before Commands are admitted; there is no filesystem socket
  to remove. POSIX keeps the private Unix socket. Use Dreamux commands to reach
  the endpoint rather than substituting a TCP listener.
- Codex app-server uses private child `stdio://` pipes on all platforms.
  Readiness is the `initialize` handshake, not appearance of a socket file.
  Stdout carries protocol frames; stderr is the diagnostic stream
  (`logs/codex-app-server/<runtime-id>.stderr.log`). An explicit `CODEX_HOME`
  overrides Codex's native home; `HOME` alone does not relocate native Windows
  Codex.
- Native Windows executables and npm Node command shims are supported. The npm
  Node target launches directly so multiline system prompts remain intact.
  Arbitrary batch commands cannot carry multiline arguments; configure the
  executable directly if startup reports that limitation.
- Claude skill directories use Windows junctions. Its activity reader follows
  `CLAUDE_CONFIG_DIR`, then `HOME`, then Node's home-directory fallback.

## Missing Replies And Stuck Turns

- For missing replies, distinguish Channel ingress, Dispatcher acceptance,
  runtime execution, TeamMate completion delivery, and Channel egress.
- For stuck turns, inspect the relevant runtime and Dreamux state before a
  restart. A restart does not prove that a turn completed or a reply was sent.
- Treat a successful submit as acceptance only. Confirm completion and then the
  provider-visible reply separately.
- Runtime admission `failed` means the provider proved that native admission
  did not occur and the same immutable prepared completion may be retried.
  `ambiguous` means the native boundary may have been crossed; do not retry it.
  An untyped provider rejection is ambiguous. Runtime stop fences new admission
  synchronously and waits for already-started admission calls to settle before
  it reports completion.
- A settled turn is reported to the Agent that was waiting for it, including
  one that failed or was stopped without a native provider result, unless that
  Agent's own close, a Workflow stop, a Team dissolve, or the service's own
  stop ended it: those produce no push, and a service that is stopping delivers
  nothing that settles behind its fence. A plugin that sets
  `teammateLaunch.suppressDefaultMemberChannel` also disables automatic
  member-to-owner completion reporting for that TeamMate. For a turn with
  an eligible recipient, investigate a missing completion as a delivery
  problem.
- Completion preparation and each prepared submission attempt have an internal
  deadline. Deadline expiry is admission-ambiguous and terminal: Dreamux logs
  and drops that delivery instead of retrying or blocking entity, Workflow,
  Team, or server teardown indefinitely.

## Agent Identity And Recent Activity

- A Team's server-owned `team/<team>/record.json` holds its display `intent`.
  Its own Codex leader's native session title replaces that intent after a
  nonblank `thread/name/updated` observation is accepted and its queued write
  commits. Events received before runtime revocation retain their place in the
  Team write queue; late events from revoked runtimes are ignored. A failed
  write is logged, preserves the prior committed intent, and leaves the runtime
  running. Host shutdown stops runtime producers and drains the existing Team
  record writer before returning. Member and Dispatcher titles do not change
  Team intent; title events leave the existing
  leader identity's `intent` unchanged. If that identity is missing, ordinary
  reconstruction uses the current Team record's intent. `/teams` reads the
  current value on the next invocation; previously sent cards remain snapshots.
  There is no title generation or polling, and Claude titles are not integrated. Do not edit these records
  directly; inspect Team list/status and the owning runtime's notifications.

- Every dispatcher root agent, TeamMate, TeamLeader, and Team member has a
  server-owned `identity.json` in its role-scoped entity directory. It owns
  identity/lifecycle/worktree facts and one nullable `session_id` string: the
  provider's own prior session id, persisted verbatim and handed back only to
  that provider. Dreamux treats it as opaque — stored, checked for presence, and
  returned, never parsed or interpreted. `identity.json` owns no conversation
  preview and no Dreamux Turn archive.
- Use `history`, list, and status for identity/lifecycle recovery. Use `last`
  for what a TeamMate is doing or has just done: it reads the provider's recent
  Activity Records without starting or resuming the Runtime, so it also shows a
  turn that is still running. `last` accepts `limit` (default 20, range 1
  through 200), an opaque `cursor`, and `include_tools`. MCP `last` defaults
  `include_tools` to false and returns assistant messages oldest first; set it
  to true to include tool records. Keep the same choice while paging with
  `next_cursor`; `truncated` remains distinct. This default belongs to MCP;
  Command/provider defaults and live COT tool display are unchanged.
- Activity Records carry assistant message text and tool name plus lifecycle
  status. Tool arguments and tool output are never exposed, and a provider's
  raw native lines are never surfaced.
- Activity reads are bounded. Follow `next_cursor` for older pages; that bound
  is not permission to perform an unbounded scan or to build a cache or index.
- Agent and Team state events report committed identity/lifecycle facts, not
  proof of native execution. Check runtime activity and delivery separately.
- `identity.json` is fully server-owned. Do not edit, copy over, synthesize, or
  delete it as an operational repair.

## Managed Worktree Creation

The Team's `record.json` owns its checkout. Each member's `identity.json`
owns that member's checkout, including Workflow agents. Both files and all
their worktree fields are fully server-owned. Never edit them to fix a path
or change a cleanup decision.

| `worktree.cleanup_state` | What to expect |
| --- | --- |
| `deleted` | This managed record owns no checkout. This is normal before creation and after removal. Dreamux leaves anything at the path alone. |
| `preparing` | The path was free and creation may have begun. No runtime has used this checkout. After interruption Dreamux removes the Git registration and checkout at that path, even if Git was still initializing it and had not set the branch. It then records `deleted`. This also applies to unfinished `keep` requests. |
| `managed-active` | Git added the checkout and any foreground setup succeeded. The record's `worktree.cleanup` controls removal. |

If `repo.path` points to a linked checkout, Dreamux uses the main repository
root for the managed worktree's `source_repo` and the setup script's
`DREAMUX_SOURCE_REPO`. Dreamux validates `<source_repo>/.dreamux-worktree.json`
before adding the checkout. For a new branch it resolves `base_ref` (default
`HEAD`) in the linked checkout.

An existing path, even a dangling symlink, or an existing Git
registration at a missing path blocks creation. Inspect the named path and
`git -C "<source_repo>" worktree list --porcelain` to identify the owner.
Leave conflicting directories and registrations intact.

A new Team creates its checkout during `team.create`. A member creates its
own on first start. After a host interruption the next Team input or member
`send` finishes any `preparing` cleanup and creates the checkout if needed.
Member reopen uses the current Dispatcher workspace. Closing an open member
or dissolving its Team can also reclaim an interrupted checkout. Closing an
already closed member only reads its record. If a reopen was interrupted,
the next `send` or Team dissolve reclaims the unfinished checkout.

Member close, Team dissolve, `workflow_stop` and host shutdown cancel a
running `git worktree add` or foreground setup. Dreamux waits for the process
tree to stop before cleanup. A failed or cancelled creation keeps its closed
record and never deletes the branch. An empty `dreamux/<name>` branch with
no new commits can remain as expected residue. If termination cannot be
confirmed, creation itself skips removal and leaves `preparing`; the next
cleanup, which can be the failure close that immediately follows, then
removes the checkout even if a stuck process is still alive. If that process
later writes into the path, the next creation of that name refuses the
occupied path; inspect and remove that directory by hand. Background setup
runs independently. Dreamux does not track setup processes orphaned by a
daemon crash.

## Workflow Run State

- Dispatcher-scoped Workflow state lives under
  `~/.dreamux/state/<dispatcher-id>/workflow/<run-id>/`; TeamLeader-scoped
  Workflow state lives under
  `~/.dreamux/state/<dispatcher-id>/team/<team-id>/workflow/<run-id>/`. Each
  run's `record.json` and append-only `journal.jsonl` are fully server-owned. Do
  not edit, truncate, copy over, synthesize, or delete either file as a repair
  action.
- `record.json` holds the run's `name` and `description` from the script's
  `meta` (null when the record carries none; the terminal notification then
  names the run id), its terminal `result`, and per agent `status`, `result`,
  `error`, `created_at` (queued), `started_at` (began running; null until then
  and for an agent stopped before it ran), and `settled_at`.
- Use `workflow_status` and `workflow_list` in the original caller scope for
  public run inspection. A terminal run's result is read from its
  `record.json`: the terminal notification names that file as its output file
  and `workflow_status` returns it as `output_file`, and the notification and
  `workflow_status` name `journal.jsonl` as the phase/log timeline with one
  result line per settled agent. Reading either file is supported; writing
  either is not. When reporting from them, sanitize scripts, arguments,
  results, prompts, paths, ids, and errors.
- `workflow_run.max_concurrency` defaults to 16 and accepts only 1 through 16.
  Do not change durable state to override that bound. A run can start at most
  1000 agents across its complete lifecycle; `parallel()` accepts at most 4096
  functions and `pipeline()` accepts at most 4096 items per call.
- `workflow_run` refuses a script whose `meta` is missing or invalid as a
  caller mistake; no run or record exists for it. A returned `{ run_id, description }` is a
  durable acceptance receipt, not proof that script compilation, runtime
  execution, completion delivery, or visible Channel delivery succeeded.
  Inspect the run's terminal state and then the delivery boundary separately.
- A run stopped by `workflow_stop`, Team dissolve, or host stop converges its
  record and journal to `stopped` and pushes no terminal completion to the
  Agent that started it; a run whose completed or failed terminal was selected
  first keeps its one push.
- Startup completes a `running` Workflow record from its already-committed
  terminal journal fact when present; otherwise it marks the interrupted run
  `stopped`. Workflow execution and completion delivery do not resume; journal
  replay and run resume are not supported. A restart is therefore not a way to
  continue a Workflow and must not be presented as one.

## Cron Jobs

- Dispatcher cron jobs live in
  `~/.dreamux/state/<dispatcher-id>/cron-jobs.json`; a TeamLeader's live in
  `~/.dreamux/state/<dispatcher-id>/team/<team-id>/cron-jobs.json`. Both are
  fully server-owned. Do not edit, copy over, synthesize, or delete a job by
  hand as an operational repair; use `cron_create`, `cron_update`, and
  `cron_delete` in the owning scope.
- Sparse updates preserve omitted fields from the current stored job. Completion
  of a submitted fire records `last_fired_at` while preserving a pause or
  replacement occurrence made during admission. Do not rewrite timestamps or
  enabled state to repair an in-flight fire; use the owning cron tools.
- A job's only action is `{ kind: "prompt-agent", prompt }`: it injects its
  prompt into the Dispatcher or TeamLeader that owns the schedule. Cron spawns
  no agent and addresses no Channel, and a job carries no delivery target and
  no `dispatcher_id` (the store path already scopes it). A store file
  containing a `spawn-teammate` action is not current state: it fails loud
  when read, and `dreamux doctor` names the file. A leftover `deliver` or
  `dispatcher_id` field on an old job is tolerated as an ordinary unknown
  field: it loads, is ignored, and is dropped the next time that job is
  rewritten.
- A due job is submitted through ordinary admission, so it may fold into a turn
  that is already running. Firing proves submission, not a visible reply.

## Team Dissolve And Cleanup State

- Team state lives at
  `~/.dreamux/state/<dispatcher-id>/team/<team-id>/record.json` and is fully
  server-owned. Do not edit, clear, copy, or synthesize it manually.
- Active, constructing, writing, and cleanup-owning Teams share an in-memory
  record owner. An admitted leader dissolve holds that owner through its
  asynchronous worktree precheck and hands the hold to accepted cleanup; a
  refused precheck or a call joining an accepted dissolve releases its hold.
  A fully retired closed Team with no pending cleanup or holders
  is read from disk on its next history, replay, or name lookup. Edits, deletion,
  or damage then affect that lookup; a missing or invalid record reserves no
  name. This visibility is not permission to edit server-owned records.
- Collection inventory ignores non-Team directory names under the existing ID
  and reserved-name rules. Such entries are not read as Team records or removed
  by startup, history, or replay; direct requests using an invalid Team ID fail.
- Dissolve is a submission. A `submitted` receipt confirms acceptance only.
  Read the Team's status afterward to see whether it closed and inspect
  `worktree_cleanup` for the Team checkout's current state.
- A dissolve cancels any in-progress Team checkout creation before it writes
  `status: closed`. If that write fails the Team remains open and the next
  input can create the checkout again. Once closed, a Team stays closed.
  A crash can leave an open member identity or a cron file under the closed
  Team. Those records are inert because the Team is never rebuilt.
- Dispatcher startup finishes only the closed Team's own outstanding checkout
  cleanup, directly from its record. `cleanup-pending` pairs with
  `worktree_cleanup_force` for a previously active checkout. `preparing`
  requires only a Git registration at the recorded path. A cleanup failure
  leaves the record available for the next start. Do not delete the Team
  record or its worktree to clear the visible state.
- A non-forced dissolve checks the Team's and all members' managed
  `delete-on-close` checkouts, including those retained after member close.
  `TEAM_DISSOLVE_BLOCKED` identifies each dirty or unmerged target and leaves
  the Team open. If a concurrent dissolve already succeeded in submitting,
  the caller receives that receipt. Local changes made after the check can
  cause cleanup to retain a checkout without reopening the Team.
- Dreamux stops Workflows, the scheduler, members and the TeamLeader in order.
  An ordinary member close can already remove its clean checkout. The
  remaining member checkouts are reclaimed after the leader stops, followed
  by the Team checkout. `force: true` on the dissolve authorizes
  `git worktree remove --force` for managed `delete-on-close` checkouts
  and discards the uncommitted, untracked, or unmerged work in them,
  whenever cleanup runs. Even ordinary `git worktree remove <path>` discards
  ignored files such as `.env` or build output. Neither form deletes the
  branch or its commits. Active `cleanup: keep` checkouts and reused
  directories stay intact. A managed request defaults to `delete-on-close`.
- A Team's cron store file is deleted while its resources close, _after_ the
  closed record is committed — not before — alongside every other child
  resource (Workflows, members, the leader). Once the closed record lands the
  dissolve itself cannot fail: a cron-store deletion failure there is logged
  and the file may be left in place, but nothing will ever arm the jobs in it
  regardless, because the Team is already closed and a closed Team's scheduler
  is never rebuilt — the same as any other child resource that would not close
  cleanly.
- Branch or ref deletion is a separate destructive capability that requires its
  own explicit design and authorization; Team dissolve never performs it.
- Where a Team is reachable from the outside is Channel state, not Team state.
  A dissolved Team's routes are invalidated by the Channel that owns them.

### Member Checkouts Left Under a Closed Team

Startup never scans a closed Team's members. If a crash or error interrupted
cleanup, inspect the logs and
`~/.dreamux/state/<dispatcher-id>/team/<team-id>/teammate/<name>/identity.json`.
After confirming that cleanup has stopped and no runtime or setup process is
using the checkout, match its managed `worktree.path` against
`git -C "<source_repo>" worktree list --porcelain`. For an activated checkout
also verify `worktree.branch`. A `preparing` checkout may still be detached
and locked for initialization. Leave reused directories, `deleted` records,
active `keep` checkouts and unknown owners alone.

For a confirmed residual member checkout, inspect
`git -C "<path>" status --short --ignored` and preserve needed files, including
ignored files. With explicit authorization for that path, remove a clean
checkout using `git -C "<source_repo>" worktree remove "<path>"`. If Git
refuses, report the reason. Leave the branch, commits and server records intact.

## Bundled-Skill Injection

Bundled skills are injected by role. Inspect the runtime skill-source config
and logs instead of copying bundled skills into a workspace. A missing skill is
an injection/source-readiness problem, not evidence that workspace installation
is required. Plugin launch hooks can add instructions, skill sources, and
MCP servers for the Dispatcher (`launch`), TeamLeaders (`leaderLaunch`), and
ordinary TeamMates (`teammateLaunch`; locked Workflow TeamMates still receive
instructions and skill sources while staying MCP-free). Skill sources follow
the required roots and cannot shadow them. Each `mcpServers` contribution is
validated against built-in and previously accepted server names (and must not
use top-level `anyOf`/`oneOf`/`allOf` combinators on `inputSchema`) before it
is registered for the runtime launch.

## Same-Version Restart Cautions

1. Confirm the operator's intent, restart scope, and current Dispatcher id.
   Tell the operator before restarting that a managed-service restart stops
   every Dispatcher and Team on the host. Foreground `dreamux serve` needs an
   operator-coordinated stop/start and an external recovery path.
2. Warn before renaming or disabling the current Dispatcher, removing its
   Channel, changing its Agent Runtime provider, or changing Channel
   credentials. Each can break the active recovery path.
3. For the managed service, run:

   ```text
   dreamux daemon restart --notify-resumed --dispatcher <id>
   ```

   Use the current Dispatcher id for `<id>`.

4. The caller may be reaped during a restart. Do not depend on the pre-restart
   turn to observe success; continue only from the injected restart notice
   (default `Restart completed.`, overridable with `--announce`) or an
   independent operator's verification.
5. After recovery, run `dreamux status` and `dreamux doctor`, then report the
   restart and verification results.
