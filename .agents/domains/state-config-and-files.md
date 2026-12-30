# State, Config, And Files

What: the current ownership map and stable contract for every Dreamux local
file — operator config, durable server state, volatile run files, rebuildable
cache, logs, dispatcher workspaces, the managed service environment, and the 0.x
upgrade policy that governs changing any of their shapes.

Read this before changing path builders, persisted store schemas, config
loading, logs, worktree placement, or cleanup/uninstall behavior.

## Ownership

Dreamux local files split by volatility and ownership:

```text
~/.dreamux/
  config.json          operator-owned config
  run/                 volatile IPC/control files
  state/               durable server-owned state
  cache/               rebuildable artifacts
  logs/                diagnostics
```

One environment override relocates the whole Dreamux home: `DREAMUX_ROOT`.
Every `config.json`, `state/`, `run/`, `cache/`, and `logs/` path follows it,
though `access.json` and `config.json` reach the root through different
builders (`stateRoot()` for the former, `dreamuxRoot()` directly for the
latter).

Path builders belong in `/packages/dreamux/src/platform/paths.ts`. Volatile
runtime socket allocation belongs in
`/packages/dreamux/src/platform/runtime-sockets.ts`. Runtime packages derive
their own runtime-specific paths from the neutral path context. `~/.codex/`
remains Codex's own global auth/config/memory home: dispatcher app-server
processes follow Codex there and Dreamux creates no dispatcher-private
`CODEX_HOME`. Doctor and the cold activity reader resolve the Codex home from
the same per-agent `extra_env` the runtime actually spawns with, not always
the operator's default `~/.codex`, so an agent-level `CODEX_HOME` override is
honored consistently everywhere Dreamux looks at Codex's home. Dreamux bundled
skills are injected at runtime by role and are never installed into a
dispatcher workspace.

The external Antigravity provider owns rebuildable `.agents` views below the
host-supplied runtime cache directory. Skills-only launches (including ACP)
share `<cacheDir>/antigravity/skills/<key>/.agents/skills/` per `skillSources`
root set through `@excitedjs/dreamux-utils`'s shared `materializeSkillAddDir`
primitive in `'copy'` mode (dereferenced copies with manifest v3 SHA-256 tree
digests, because `agy` rejects symlinks escaping active workspace roots, while
Claude Code keeps `'symlink'` mode with manifest v2 under
`<cacheDir>/claude-code/skills/<key>/.claude/skills/`). Tmux and
structured-output `stream-json` launches that also carry per-runtime
`mcp_config.json` or append-only role rules write a per-runtime
`<cacheDir>/antigravity/native-customizations/dreamux-<runtimeKey>/.agents/`
view using the shared `copySkillDirectories` helper. Either view is passed
through `--add-dir`; no Dreamux custom-agent profile is written and user
skill/global configuration directories are not edited.
Native conversations and full transcripts remain agy-owned under
`~/.gemini/antigravity-cli/`, and Dreamux only reads the bound session's
transcript. Antigravity launch logs live below the host-supplied runtime log
directory, while private tmux sockets use the neutral volatile runtime socket
directories.

The external Pi provider writes no Dreamux state or secret files into the
workspace or Pi's operator state root (`~/.pi/agent` or `PI_CODING_AGENT_DIR`):
Core MCP descriptors, lease tokens, and optional `outputSchema` pass
exclusively through child environment (`DREAMUX_PI_MCP_SERVERS`,
`DREAMUX_PI_OUTPUT_SCHEMA`), Pi owns its persisted v3 session
transcripts under the resolved Pi session directory (`--session-dir`,
`PI_CODING_AGENT_SESSION_DIR`, `<cwd>/.pi/settings.json`,
`<agentDir>/settings.json`, or `<agentDir>/sessions/<encoded-cwd>`), and Pi
subprocess stderr logs live under `logsDir()/pi/`.

The external unAgent provider likewise writes no Dreamux state or secret files into
the workspace or unAgent's operator state root (`~/.unAgent` or
`UNAGENT_HOME`): Core `systemPrompt`, `mcpServers`, and `skillSources`
(`skillDirs`) pass ephemerally over JSON-RPC `session.options` on
`session.create` and `session.resume` without mutating `settings.toml` or
persisting credentials into `events.jsonl`. unAgent owns its persisted session
logs under `<dataDir>/sessions/<sessionId>/events.jsonl`, dedicated daemon
stdout/stderr logs live under `logsDir()/unagent/`, and volatile daemon RPC
sockets live in the neutral `runtimeSocketDirs()` directories (or Windows named
pipes).

Not every file under `state/` is Core's. Each document names its owner below,
and only that owner decides whether a field can be maintained externally.

Source:

- `/packages/dreamux/src/platform/paths.ts`
- `/packages/dreamux/src/platform/runtime-sockets.ts`
- `/packages/dreamux/src/config/config.ts`
- `/packages/dreamux/src/config/service.ts`
- `/packages/dreamux/src/config/commands.ts`
- `/packages/dreamux/src/service/dispatcher-service/agent.ts`
- `/packages/agent-runtime/codex/src/paths.ts`
- `/packages/agent-runtime/codex/src/skill-roots.ts`
- `/packages/dreamux-utils/src/skill-add-dir.ts`
- `/packages/agent-runtime/claude-code/src/args.ts`
- `/packages/agent-runtime/antigravity/src/native-customizations.ts`
- `/packages/agent-runtime/antigravity/src/paths.ts`
- `/packages/agent-runtime/pi/src/paths.ts`

## Contracts

### Operator Config

The path reported by `dreamux config path` is the only Dreamux operator config
source. It is normally `~/.dreamux/config.json`, relocatable with
`DREAMUX_ROOT`. Private writes use mode `0600` on POSIX and a current-user
DACL on Windows because provider configs may contain secrets. Windows does not
interpret Node mode bits as an access-control check; config loading enforces
`0600` only on POSIX.

It declares:

- `plugins[]` (optional): plugin refs (`builtin:<id>` or
  `npm:<package>[#export]`), each a bare string or `{ ref, config }` whose
  `config` the plugin itself validates. The always-loaded Feishu plugin is not
  listed. A config without the key loads unchanged, and onboarding rewrites
  the file with `plugins[]` preserved. Mechanism: [plugins](plugins.md).
- `agents[]`: Agent Runtime provider configs, such as `builtin:codex` or
  `builtin:claude-code`.
- `dispatchers[]`: dispatcher `id`, explicit `cwd`, `enabled`, dispatcher-local
  `workspace.enabled`, configured `channels[]`, and an `agentRuntime` reference
  to an `agents[].id`.
- `dispatchers[].channels[]`: dispatcher-local channel id, Channel provider ref,
  and provider-owned channel config. Core owns no routing or Collaboration Space
  policy here. A leftover `collaborationSpace` block is tolerated and ignored,
  like any other retired key: the Channel that offers the product flow owns
  that policy, in its own state.

A legacy top-level `workspace` key is not read: `dispatchers[].workspace.enabled`
is the only place workspace policy is read from, per-dispatcher. Omitted
dispatcher workspace policy defaults to disabled, including an empty
`workspace` object. Explicit true/false values are preserved; onboarding seeds
new policy as false and preserves existing policy. A dispatcher `runtime`
block is tolerated and ignored, the same as any other retired key.

Every key `config.json` reads is still checked for the right type, and every
required key is still checked for presence, at every level (R21). An
unrecognized key anywhere in the envelope — the top level, `dispatchers[]`,
`dispatchers[].workspace`, `dispatchers[].channels[]`, or `agents[]` — is
tolerated and ignored rather than rejected, with no exception for a named
legacy shape: a leftover top-level `codex` block, a dispatcher `runtime`
block, a dispatcher's leftover `feishu`/`codex` provider block (the pre-v2
config shape), a channel's `collaborationSpace` block, and a leftover
top-level `workspace` key all load the same way — as an ordinary tolerated
unknown key, with no special-cased rejection or rebuild-instruction error.

Read tolerance does not imply rewrite preservation. A non-dry-run
`dreamux onboard` reconstructs known wrapper fields and may discard unknown
ones, including fields on untouched entries. Provider-owned `config` contents
on untouched entries retain their raw-config round trip. This is the accepted
onboard policy; other writers retain their own contracts. Source:
`/packages/dreamux/src/onboard/config-files.ts` and
`/packages/dreamux/src/config/config.ts`.

`dreamux serve` fails loudly and creates no silent defaults when the config file
is missing, when its POSIX mode is not `0600`, when the JSON does not parse, when the
shape is rejected (a wrong type or a missing required field at any level, a
duplicate dispatcher id, a dispatcher entry without a non-empty `cwd` (enabled
or not; the error names the dispatcher id)), or when a providerized entry or a
plugin cannot be loaded (including a duplicate plugin or provider name; a
`config` block for a plugin with no reader is tolerated and ignored, not
rejected). The operator fix path is `dreamux onboard` or a manual rebuild.

While `dreamux serve` runs, the Config Service (`config/service.ts`) holds
`config.json` in memory as this process's single authority over it, on the same
`TransactionalStore` the routing document and `access.json`/`chat-bots.json`
use (see Durable State Layout below). A hand edit made to the file after start
is not read, and the next `config.agents.replace` commits the held value to the
whole file without re-reading it, so it discards the edit: hand-edit
`config.json` with the daemon stopped.
`agents[]` is additionally readable and replaceable live, without a restart,
through the `config.agents.get`/`config.agents.replace` Commands (secrets
returned as `''`, a whole-section replace matched by `id`, a submitted `''`
for a secret-named key keeping the stored value); a replace takes effect for
the next runtime launch, not the one already running. `dispatchers[]` has no
Command and stays hand-edit-with-the-daemon-stopped only.

Source:

- `/packages/dreamux/src/config/config.ts`
- `/packages/dreamux/src/config/load.ts`
- `/packages/dreamux/src/config/service.ts`
- `/packages/dreamux/src/config/commands.ts`
- `/packages/dreamux/src/plugin/loader.ts`
- `/packages/dreamux/src/service/dispatcher-workspace.ts`
- `/packages/dreamux/src/onboard/run.ts`

### Durable State Layout

`~/.dreamux/state/` is durable state, symmetric by agent entity:

```text
state/<dispatcher-id>/
  access.json
  chat-bots.json
  cron-jobs.json
  feishu-routing.<channel-slug>.<digest>.json
  identity.json
  teammate/<name>/
    identity.json
  team/<team-id>/
    identity.json
    record.json
    cron-jobs.json
    teammate/<name>/
      identity.json
    workflow/<run-id>/
      record.json
      journal.jsonl
  workflow/<run-id>/
    record.json
    journal.jsonl
state/plugins/<plugin-name>/  one plugin's own durable state (R50)
```

`teammate/` and `team/` hold only entity directories, because listing a
collection is a blind `readdir`: an owner's own Agent record, its Team record,
and its channel state all sit beside the collection, never inside it.

`state/plugins/<plugin-name>/` is plugin-owned: Core hands the directory path
to the plugin at `server()` time (`ServerHost.stateDir`) and never creates it
or reads inside it. `plugin/loader.ts`'s `constructPlugin` validates a
factory-returned plugin name against a safe single-segment pattern (1-64 ASCII
letters/digits/dot/underscore/dash, starting with a letter or digit) and fails
loading loud otherwise, so `pluginStateDir` uses `<plugin-name>` verbatim: distinct
names map to distinct segments on a case-sensitive filesystem (on a
case-insensitive one `Foo` and `foo` share a directory), and none can resolve
to `.`/`..` and escape `state/plugins/`.

When the optional external Swarm plugin (`@excitedjs/dreamux-plugin-swarm`) is
enabled, it stores per-Team state under
`state/plugins/swarm/<dispatcher-id>/<team-id>/`: `swarm.json` (version 1
active flag, title, roster alias mappings, channels, read cursors),
`board.jsonl` (append-only monotonic board entries; load atomically repairs
only an unterminated trailing EOF line and fails loudly on malformed committed
lines), and `plan.json` (version 1 Overview plan). All three files are
plugin-owned and fail loudly on invalid or corrupted shapes (0.x policy).

Source:

- `/packages/dreamux/src/platform/paths.ts`
- `/packages/plugins/swarm/src/store.ts`
- `/packages/plugins/swarm/src/plan.ts`

### Agent Identity Records

Every Agent — the dispatcher's own, a dispatcher TeamMate, a TeamLeader, a Team
member — persists one `version: 1` `identity.json` of the same shape. The
dispatcher's own record sits at the dispatcher state root, structurally outside
the `teammate/` collection, so the `teammate.*` read chokepoints never enumerate
it. A TeamLeader's record sits at its Team root; Team members live under that
Team's own `teammate/` collection.

A record owns identity (`name`, `dispatcher_id`, `team_id`, `agent_runtime`),
lifecycle (`status`, `created_at`/`updated_at`, `closed_at`, `close_note`,
`last_error`), placement (`source_cwd`, `source_repo`, `cwd`, `runtime_cwd`,
`worktree`), guidance (`intent`, `identity_prompt`), admin-supplied
`skill_sources`, and the provider's own prior session id. It owns no rolling
conversation projection.

`session_id: string | null` is the current persisted session field. It is opaque
to Core, which stores it verbatim, checks it for presence, and hands it back to
the same provider without parsing, indexing, or branching on it. Absent or
`null` reads as `null` (no prior session); a present value that is not a
non-empty string is rejected the same way any other required-field violation is
(below) — the reader does not repair it into something plausible. That type
check is the only gate on the session, because an id the provider can no
longer find already degrades correctly to "start a fresh session".

Only one shape problem propagates as an exception out of a read: a pre-#148
record that still references its runtime through `provider_ref`
(`LegacyStateError`). Every other shape problem — a required field missing or
the wrong type (including a malformed `session_id`), or JSON that does not
parse at all — is rejected the same way a missing file is: the whole record
reads as `null` with a logged warning, so one unreadable entity's directory
never sinks a whole collection scan. Every leftover key that is not itself a
shape problem — including `checkpoint`, `checkpoint_kind`, `session_ref`,
`display_name`, and `close_status`, the curated removed-field list R47 deleted
from this reader — is tolerated and ignored, the same as a leftover `role` or
`transcript_locator`: inert residue that no path reads, validates, or deletes.
Role is deliberately not persisted at all: each of the four owners that can
materialize an Agent already knows which role it is, and a durable copy could
disagree with the directory the record actually lives in.

`skill_sources` must be present and an array; a record without it is invalid.
Entries are canonical absolute skill-root directories, so relative paths and
unreadable or missing directories are rejected, duplicate roots are collapsed,
and direct child skill-name collisions are rejected at the admin boundary. Only
admin-supplied roots are persisted — required bundled role roots stay code-owned
and are recomposed at launch — which is how a runtime relaunch or process
restart preserves authorized extra skill roots. `team_id`, `source_repo`,
`intent`, `identity_prompt`, `last_error`, `closed_at`, and `close_note` are
read leniently: a non-string (or missing) value reads as `null`. For a managed
checkout created from an explicit linked worktree path, `source_repo` records
the stable main repository root (never the deletable linked worktree) while
`source_cwd` retains the requested path, so reopen and cleanup survive removal
of the source linked checkout.

The server owns the entire identity, including `worktree`. Agent identities
and Team records share the same `worktree.cleanup_state` contract.

| State | Meaning |
| --- | --- |
| `not-managed` | A reused directory, including a borrowed Team directory. The record owns no checkout. |
| `deleted` | A managed record owns no checkout, before creation or after removal. Assessment and cleanup leave the path untouched. |
| `preparing` | Creation passed both filesystem and Git registration checks. No runtime has used this checkout. Cleanup removes only a checkout registered at the recorded path, even for `keep` or a detached checkout still being initialized, then records `deleted`. |
| `managed-active` | Git added the checkout and any foreground setup succeeded. |
| `cleanup-pending` | A closed Team owes cleanup of a previously active checkout. |
| `kept`, `retained-dirty`, `retained-unmerged`, `retained-error` | The checkout was left in place by policy, local changes, conflicts or cleanup failure. |

Both loaders also accept `retained-unique-commits`. Existing files remain
readable. A daemon predating `preparing` cannot read a record left in that
state. See [Workspaces](dispatcher-orchestration.md#workspaces) for creation,
rollback and reopen.

Legacy identity records that point at old under-state worktree paths are read
verbatim; ordinary startup neither rewrites nor deletes them.

Dreamux persists no per-Turn archive. A per-entity `turn.jsonl` left by an older
release is inert residue: Dreamux never creates, stats, lists, opens, validates,
repairs, migrates, warns about, or automatically deletes it, and its presence,
contents, permissions, type, or parseability cannot block startup, reads,
lifecycle operations, Workflow, Team dissolve, or shutdown. Detailed history
belongs to the selected provider's native transcript; `last` performs a bounded
cold provider query and stores no copy, index, or cursor in Dreamux state.

Source:

- `/packages/dreamux/src/service/agent/identity.ts`
- `/packages/dreamux/src/service/agent/store.ts`
- `/packages/dreamux/src/service/worktree/manager.ts`
- `/packages/dreamux-types/src/team.ts`
- `/packages/dreamux/src/agent-runtime/skill-sources.ts`
- `/packages/dreamux/src/service/agent/activity.ts`

### Team Records

A Team's `record.json` is fully server-owned: identity, the TeamLeader creation
inputs, the workspace, `status`, `closed_at` / `close_note`, the accepted
`team.create` request identity and payload hash, the Team's own worktree
identity, and `worktree_cleanup_force`. Do not edit or manufacture it by hand.

Its `intent` starts with the creation topic and is replaced when the Team's
leader reports a native session title through the neutral runtime event sink.
Codex provides this notification; ordinary member titles do not change Team
intent. The leader's own identity `intent` remains a separate recovery subject.
This changes the value of an existing field, not the record's shape.
The Team queues accepted titles in its existing record writer. A failed title
write leaves the committed topic intact and is logged without stopping the
leader's runtime.
Host shutdown drains that writer after stopping the Team's producers; releasing
a record acquisition also waits for its queued writes.

The record is also the Team's own name claim. Publishing it is a serialized
load-decide-write inside the one canonical `TransactionalStore` the collection
holds for that Team id, and that create is the whole acceptance
protocol: before it the candidate name is free and a caller that loses the
race against that same in-memory queue simply picks another; after it the
valid record owns the name, including after the Team closes. An unreadable
residue file with no retained owner counts as no Team, so the next create may
replace it. There is no separate claim file.

Construction acquires one initialized record handle and checks its current
value before preparing a workspace. That same handle owns publication and
transfers to the service; an occupied candidate exits without workspace work.
Inventory scans skip directory names outside the existing Team ID shape or
reserved-name contract, without reading or changing those entries. A direct
query for an invalid Team ID still fails validation. Validly named malformed
records continue through the ordinary record loader.

`TeamStore.acquire()` retains and initializes the canonical entry before
returning a bound handle; every handle operation uses that captured store.
Construction transfers its hold to the tracked service. Dissolve retains its
captured owner before the asynchronous worktree precheck: an admitted initial
leader call can outlive failed construction. Refusal or joining a concurrently
accepted task releases that hold; acceptance transfers it to detached cleanup.
An already-published dissolve joins without another hold. Startup cleanup
recovery and cold reads also have independently settling holds. Release waits
for the existing record queue to drain before dropping its hold. It removes
the entry only when no holds remain and the record is absent or closed with
neither `cleanup-pending` nor `preparing`. For open Teams and unfinished
cleanup, the in-memory record remains authoritative even after a failed
attempt, without keeping a live service or retry task.

Fully retired history therefore returns to disk authority: a later read,
accepted-request replay or name probe observes edits, deletion or damage to
that record. A pure read of an existing retained owner joins its initialization and
returns the committed memory snapshot without creating a write-lifetime hold
or waiting for unrelated queued writes. Writer release still waits for its
captured drain: a later writer must stay counted even when an earlier release
has already captured an older queue tail. Reads of active or unfinished
records continue to use their committed memory value. Record maintenance remains server-owned; this is an
observation boundary, not permission to hand-edit state. Retained entries
scale with nonclosed Teams, unfinished cleanup and actual in-flight uses,
rather than all historical Teams. History still requires disk IO and a result
array proportional to the records returned.

Dispatcher startup currently scans Team records separately for worktree
cleanup recovery, service recovery and admissions after channels open. A
fully retired record is read again in each pass: stable history of N records
therefore incurs 3N record reads. These passes do not share a retained history
snapshot; later phases observe the current records after earlier recovery and
channel startup. This is a startup IO cost, not a permanent memory bound or a
measured threefold increase in total startup time.

Team `status` is `starting | running | closed`. A managed Team publishes
`starting` with `worktree.cleanup_state: "deleted"` before creating its
checkout. Rebuilding an interrupted Team leaves checkout creation to the
next input. Team status, list and history project the recorded state directly
as `worktree_cleanup`.

The record carries no dissolve operation. Writing `closed` commits a dissolve
or abandoned creation. Cancellation can already have interrupted checkout
creation if this write fails. The Team remains open in that case. Once the
write lands, a crash leaves any remaining children (such as an open member
identity or a cron store) inert under the closed Team.

Closing a managed Team preserves `deleted` and `preparing`. An active
`delete-on-close` checkout becomes `cleanup-pending` with the caller's
`worktree_cleanup_force`, while an active `keep` checkout settles directly to
`kept` (`worktree_cleanup_force: false`). The same two outstanding states,
`cleanup-pending` and `preparing`, govern post-close cleanup, startup recovery
and record retention. Only `cleanup-pending` uses the stored force
authorization. Settlement clears it, while a failed cleanup leaves the record
available for the next start.
Recovery reads the Team record alone. It never rebuilds a closed Team or
scans its members' identities for remaining checkouts.

Source:

- `/packages/dreamux/src/service/team/store.ts`
- `/packages/dreamux/src/service/team/index.ts`
- `/packages/dreamux/src/service/team/service.ts`
- `/packages/dreamux/src/service/team/team-summary.ts`
- `/packages/dreamux/src/service/team/types.ts`
- `/packages/dreamux/src/service/team/worktree.ts`
- `/packages/dreamux/src/service/team/roster.ts`

### Channel-Owned State

Three files under the dispatcher state root belong to the Feishu Channel, not to
Core. Core supplies the per-dispatcher state root and nothing else. Each is
loaded into memory once — routing at session start, `access.json` and
`chat-bots.json` at first use — and held for the life of the session. Its
`TransactionalStore` commits the held value to the whole file on every write
without re-reading the disk, so a hand edit made while the channel is running
is not read and is discarded by the next write (an access pairing or approval,
a peer-bot observation, a binding change). A hand edit is therefore only safe
with the daemon stopped: the maintenance skill owns that quiesced procedure for
`access.json`, and treats the routing document and `chat-bots.json` as fully
server-owned. Editing first and restarting afterwards can lose the edit to a
write that lands before the restart.

Every persisted Dreamux file, this trio included, follows the shape policy the
code-organization refactor's R21/R22 rulings set: an unknown field is
tolerated and ignored, and a fact no code reads back is not persisted at all —
it goes to a log line instead
(`.agents/tasks/architecture/code-organization-refactor/rulings.md`). Loader
strictness on a missing or wrong-typed field still varies by file and is
unchanged by that policy: the routing document and `access.json` fail loud
(below); `chat-bots.json` degrades the one bad field to its default instead
(`chat-bots-store.ts`'s `normalizeEntry`), because peer-bot discovery is not
security-critical the way access control is.

`feishu-routing.<channel-slug>.<digest>.json` is one Channel session's routing
authority, owned end to end by `@excitedjs/feishu-channel`: the filename (a slug
of the configured channel id plus a 12-hex digest of that id, so two configured
channels can never collide), the schema, and what counts as a valid document are
all the Channel's. It holds `bindings[]`, the target routes actually installed,
each naming its Team and whether it came from an explicit bind or from Space
provisioning, and `spaces[]`, the registered Collaboration Space policies with
their creation facts and a policy `generation`. Work in flight is deliberately
absent: automatic provisioning is process-local, so an unfinished one is lost
with the process and its target simply arrives unmatched afterwards. An
incompatible document fails loud and the operator recreates the rows through the
Channel's own `bind_channel` / `bind_collaboration_space` tools.

`access.json` is the deliberate mixed-ownership exception. Its path is fixed
under the state root. `version` is
Channel/schema-owned; `dm_policy` and `group.*` are operator policy;
`allow_users` is shared between live pairing/Owner approval and a quiesced
operator; `pending` is Channel runtime ledger, not operator-editable. The
former `observed_chats`/`warnings`/`last_gate` top-level fields and each
pending entry's `kind`/`replies` are gone (R22/R45: they were write-only or
warning-dedup-only, and are not persisted). The Channel writes it owner-only
and creates a missing state directory at `0700`. The exact manual-maintenance
procedure — quiesce, post-stop re-read, owner-only atomic patch, restart — is
owned by `/packages/dreamux/skills/dispatcher/dreamux-maintenance/`, not by
this page.

`chat-bots.json` is the Feishu known/trusted peer bot store, `version: 1`,
owner-only and atomically written by the same provider.

`state/plugins/feishu/<dispatcher-id>/feishu-extensions/<extension>/<channel
segment>/` belongs to one Feishu extension (a plugin-registered add-on to the
Feishu channel) for one configured Feishu channel; `<channel segment>` is the
same slug-plus-digest the routing document filename carries. This root is the
Feishu plugin's own state directory (`state/plugins/<plugin-name>/`, above),
not the dispatcher state root the trio above sits under. Feishu hands the
extension the path and does not create it; its contents are the extension's
own. See [channel](channel.md#feishu-extensions).

Source:

- `/packages/channel/feishu-channel/src/routing/store.ts`
- `/packages/channel/feishu-channel/src/routing/document.ts`
- `/packages/channel/feishu-channel/src/chat-bots-store.ts`
- `/packages/channel/feishu-channel/src/access/index.ts`

### Scheduler And Workflow Records

`cron-jobs.json` holds durable scheduled-task definitions owned by the scheduler
service; a Team owns its own file at its Team root.

A Dynamic Workflow run persists a `version: 1` `record.json` plus an append-only
`journal.jsonl`, at dispatcher scope or under the owning Team. A normal terminal
transition writes `completed`, `failed`, or `stopped`; startup first adopts an
already-committed terminal journal fact when present and otherwise converts a
leftover `running` record to `stopped`. Journals are server-written JSONL and
are not replayed by the current runtime. The record carries the script's
`meta.name` and `meta.description` and, per agent, `started_at` (when it began
running, after its queue time `created_at`); all three are nullable, so records
written before they existed load with null.

Source:

- `/packages/dreamux/src/service/scheduler/store.ts`
- `/packages/dreamux/src/service/workflow-service/store.ts`
- `/packages/dreamux/src/service/workflow-service/journal.ts`

### Removed Local Layouts

The current file contract intentionally excludes these historical layouts and
state mechanisms:

- no `runtime_dir`;
- no SQLite-backed dispatcher state;
- no `~/.codex-host/` Dreamux runtime home;
- no dispatcher-private `CODEX_HOME`;
- no persisted inbound message queue;
- no persisted reaction or COT presentation ledger;
- no persisted runtime socket path;
- no workspace-local `.codex/skills` installation;
- no dispatcher-root `status.json` recovery authority (`identity.json` is the
  Dreamux Agent entity recovery state);
- no durable `runtime/<name>/` scratch under the dispatcher state root (runtime
  scratch is volatile and lives under `run/`).

Dreamux 0.x does not migrate old state, but as of R47 it also no longer
actively probes for these removed leaf names: `channel-bindings.json` and
`collaboration-spaces.json` at the dispatcher root (removed Core routing and
Space state — a Channel now owns both, in its own file), `teammate/identities`,
`teammate/records`, `teammate/turns`, `teammate/sessions.jsonl`,
`teammate/history`, `team/records`, `team/channel-bindings.json`, and
`team/ledger`. A leftover under one of these names is now inert residue: no
path creates, reads, validates, or deletes it, `dreamux serve` starts with it
present, and `dreamux doctor` does not report it. The `teammate/` and `team/`
directories themselves stay valid as the current per-entity collection roots;
the reserved-name guard (`assertNotReservedAgentName`,
`service/agent/identity.ts`) still keeps a real entity directory from
taking one of these leaf names, so a live entity can never collide with a
leftover.

Source:

- `/packages/dreamux/src/platform/paths.ts`
- `/packages/dreamux/src/service/agent/identity.ts`

### Transactional Stores

Every persisted Dreamux store — the Feishu routing document, `access.json`,
and `chat-bots.json`, plus each dispatcher/TeamMate/TeamLeader/Team member's
`identity.json`, a Team's `record.json`, `cron-jobs.json`, and a Workflow
run's `record.json` — is one `TransactionalStore<T>`
(`@excitedjs/dreamux-utils`) bound to one file. The primitive owns:

- one committed in-memory value, read once and then served from memory on
  every later call until this store's own write path replaces it;
- one owner-supplied `load()` for the first read, which is also the only
  version/legacy-shape check that file gets — there is no shared generic
  version gate; each owner keeps its own error text;
- `update`/`create`/`remove` sharing one FIFO queue per store, so two callers
  changing the same file never race each other's read-modify-write;
- atomic writes: a sibling temp file is written in full, then renamed (or,
  for `create()`'s no-clobber default, linked) over the target — the file
  changes before the in-memory value does, so a reader never sees a value
  that is not also on disk, and a failed write leaves neither changed. Owner-
  only mode `0600`, pretty JSON with a trailing newline by default, no
  `fsync`.

The primitive owns no paths and no schemas: path builders stay in
`platform/paths.ts`, and each concrete owner keeps its own validation and
domain methods. `config.json` is on this primitive too, owned by
`config/service.ts`'s `ConfigService` — a missing file, wrong mode, bad JSON,
or a rejected shape still exits the `dreamux serve` process exactly as it did
before this primitive backed the file; its _validation_ already tolerated an
unknown field the same way (see Operator Config above).

Per-owner corrupt-file policy is deliberately not unified; several behaviors
survive on top of the one primitive, because unifying them would change
product behavior no one asked for:

- **Cron and Workflow run:** a malformed or wrong-version file fails loud as
  `LegacyStateError`; a missing file is a successful default (`null` for
  Workflow run, `{version: 1, jobs: []}` for cron).
- **Identity:** the one shape problem that fails loud is a pre-#148 record
  still keyed by `provider_ref` (`LegacyStateError`). A missing file, a
  wrong-version file, or any other malformed content instead logs a warning
  and reads as `null` — one unreadable entity's directory never sinks a whole
  collection scan (see Agent Identity Records above).
- **Team record:** malformed, wrong-version, and missing all read as the same
  successful `null` ("no Team"). A malformed record does not throw, because
  that would turn a hand-edited or half-written record into a crash instead
  of "no Team", and would defeat the Team record handle's own replace-invalid-
  residue path (see Team Records above).
- **`chat-bots.json`:** the whole-file version/shape check still fails loud,
  but one malformed entry field degrades to that field's default instead of
  failing the whole read (see Channel-Owned State above); this policy
  predates this stage and is unaffected by it.
- **`config.json`:** fails loud exactly as `dreamux serve` did before this
  file moved onto the primitive — missing file, wrong mode, bad JSON, or a
  rejected shape all stop the process; moving the file onto
  `TransactionalStore<T>` changed how the value is held in memory, not what
  makes it reject (see Operator Config above).

Append-only JSONL stores that remain in the current contract (Workflow
journals) stay concrete-store responsibilities on top of the same exclusive-
create helper (`publishFileExclusive`) rather than `TransactionalStore`
itself, and agent transcript formats and discovery belong to the runtime
provider package.

Source:

- `/packages/dreamux-utils/src/transactional-store.ts`
- `/packages/dreamux-utils/src/fs.ts`
- `/packages/dreamux/src/service/agent/store.ts`
- `/packages/dreamux/src/service/team/store.ts`
- `/packages/dreamux/src/service/scheduler/store.ts`
- `/packages/dreamux/src/service/workflow-service/store.ts`
- `/packages/channel/feishu-channel/src/routing/store.ts`
- `/packages/channel/feishu-channel/src/chat-bots-store.ts`
- `/packages/channel/feishu-channel/src/access/index.ts`

### Run Files And Runtime Sockets

`~/.dreamux/run/` is volatile and safe to clear when no server is running. It
holds `admin.sock` and its lock, `restart-intent.json` (a one-shot marker the
freshly started server reads once and deletes), and a `sockets/` fallback root
for runtime rendezvous sockets.

`admin.sock` is the stable logical cross-process path. On POSIX it is a Unix
socket, mode `0600` inside an owner-only directory, and an over-budget path
fails loudly rather than moving. On Windows it maps deterministically to a
named pipe hashed from the absolute, case-normalized logical path; the sibling
lock remains a filesystem file. Before admitting Commands, startup gives the
pipe a protected current-user DACL. The default Windows pipe ACL is not used
as an owner-only guarantee. Different Dreamux roots have different endpoints.

Codex uses private child `stdio://` pipes on all platforms and allocates no
runtime Unix socket. The Windows host does not sweep Unix socket roots; on
POSIX, providers that still require volatile runtime sockets (such as
Antigravity's tmux mode) allocate fresh random paths per start that live only
in process memory. Allocation prefers `$XDG_RUNTIME_DIR/dreamux/sockets/`, then
`~/.dreamux/run/sockets/`, then a private per-user OS temp directory; shared
`/tmp` and `/var/tmp` are not valid socket roots. Runtime directories use
`0700` on POSIX and a protected current-user DACL on Windows.

Source:

- `/packages/dreamux/src/platform/paths.ts`
- `/packages/dreamux/src/platform/runtime-sockets.ts`
- `/packages/dreamux/src/admin/socket.ts`
- `/packages/dreamux-utils/src/windows-security.ts`
- `/packages/dreamux-utils/src/os.ts`
- `/packages/dreamux-utils/src/fs.ts`
- `/packages/agent-runtime/codex/src/supervisor.ts`

### Cache

`~/.dreamux/cache/<dispatcher-id>/` is rebuildable and safe to clear while no
server is running:

- `spill/`: over-budget TeamMate completion payloads, surfaced to the dispatcher
  model as text and read back by no process;
- `feishu-attachments/`: bounded inbound Feishu attachment downloads.

Cache files are not durable state and are not recovery records.

Source:

- `/packages/dreamux/src/platform/paths.ts`
- `/packages/channel/feishu-channel/src/inbound/attachments.ts`

### Logs

`~/.dreamux/logs/` is diagnostics, not durable state, and is split by component:
the server log `dreamux-server.log`, per-dispatcher Channel diagnostics under
`channel/`, and Dynamic Workflow lifecycle logs under `workflow/`. A runtime
composes its own subpaths under the same root — Codex app-server stderr logs use
`logs/codex-app-server/<dispatcher>.stderr.log`. Host logging is pino JSON through
`platform/logger.ts`; message bodies are not logged and secrets are redacted.

There is deliberately no per-server MCP log. A shim is launched with a socket
path and an opaque lease token and cannot name a dispatcher to open a log for,
and the delegate that decides and fails runs inside the server, so the
authoritative diagnostics are already in the server log. Shim-local transport
failures go to stderr, which the runtime that spawned it captures. MCP stdout is
reserved for stdio protocol frames, so transport, schema, handler, and shutdown
diagnostics go only to those component loggers or stderr and are never persisted
as MCP state.

Source:

- `/packages/dreamux/src/platform/logger.ts`
- `/packages/dreamux/src/platform/paths.ts`
- `/packages/channel/feishu-channel/src/provider.ts`

### Dispatcher Workspace

Each dispatcher has an explicit `cwd`. Dreamux-managed TeamMate and Team work
areas live under that dispatcher workspace, never under `~/.dreamux`:

```text
<dispatcher cwd>/.workspace/work/<name>/              repo omitted, workspace.enabled true
<dispatcher cwd>/                                     repo omitted, workspace.enabled false
<dispatcher cwd>/.workspace/worktree/<repo-slug>/<slug>/   repo: { mode: 'managed' }
```

When the `.workspace/` boundary is used it self-ignores with a `*` `.gitignore`
so generated work areas never become repo content, and a `.gitignore` that does
not safely ignore everything is repaired. Startup also fails loud when the
configured `cwd` is missing, is not a directory, or is not read/write/exec
accessible.

With the built-in bootstrap plugin enabled, `.workspace/` also holds
`identity.md` and `user.md`, which are user-owned profile files the plugin only
reads, and `bootstrap.md`, which the plugin owns: written while either profile
file is missing and removed once both exist. The plugin creates `.workspace/`
when needed but does not write its `.gitignore`, so before the first managed
worktree the profile files can show as untracked in a git-backed cwd.

Source:

- `/packages/dreamux/src/service/dispatcher-workspace.ts`
- `/packages/plugins/bootstrap/src/index.ts`
- `/packages/dreamux/src/service/worktree/paths.ts`
- `/packages/dreamux/src/service/worktree/manager.ts`
- `/packages/dreamux/src/service/worktree/setup.ts`
- `/packages/dreamux/src/service/worktree/workspaces.ts`

### Native Private Files And Log Preparation

Shared filesystem utilities enforce owner-only Unix modes or a protected
current-user Windows ACL. Atomic publication secures the temporary file before
writing private content. The Windows ACL owner converts filesystem paths with
Node's `toNamespacedPath` before passing them to native named-security APIs;
this preserves long-path support across Node file creation and ACL preparation.
On Windows the prepared handle stays open through
publication and temporary-link cleanup; closing before hardlink publication can
leave the resulting file refusing later replacement. The native regression
creates and immediately replaces fresh files concurrently. Windows retries a
temporarily blocked atomic rename for at most one second; it never unlinks the
committed destination first.

`runServe()` awaits `prepareLogDirectory()` and privately prepares the server,
channel, and workflow log destinations for its configured dispatcher IDs before
constructing file loggers. `prepareLogFile()` verifies and tightens an existing
file directly; only a missing file needs exclusive empty-file publication. It
verifies the resulting file even when another publisher wins, preserving existing
content and confirming current-user ownership. This is needed
for elevated Windows tokens, whose newly created files otherwise default to
Administrators ownership despite inheriting a private DACL. Log subdirectories
are also explicitly owned by the current user, so a later limited service can
reopen them. Linked log entries are rejected without changing their targets;
synchronous Pino writes retain immediate-exit logs.

Existing Administrators-owned private paths may be adopted through the same
native setter when the caller has the required Windows owner/DACL write rights.
This does not require an enabled administrator group. Other owners are refused
with the affected path, and native access denial still propagates.

Codex and Claude Code prepare their provider-owned log directories and append
files before passing descriptors to their children. They enforce current-user
ownership even when the foreground server is elevated; this keeps later limited
startup's recursive log check compatible with newly created provider logs.
Preparation preserves existing contents and closes opened handles on failure.

Attachment cache publication likewise sets temporary-file ownership before
writing bytes and verifies existing files before returning a cache hit.

`WorkflowJournal` prepares access at its owning create/load boundary: new files
are privately published, and an existing file is tightened before loading its
facts. Later rows append to the existing file without starting another ACL
process or implicitly recreating a deleted journal. JSONL privacy belongs to
this owner rather than a generic append helper.

Source:

- `/packages/dreamux-utils/src/fs.ts`
- `/packages/dreamux-utils/src/os.ts`
- `/packages/dreamux/src/platform/logger.ts`
- `/packages/dreamux/src/service/workflow-service/journal.ts`
- `/packages/dreamux/src/cli/server.ts`
- `/packages/agent-runtime/codex/src/supervisor.ts`
- `/packages/agent-runtime/claude-code/src/supervisor.ts`

### Managed Service PATH And Working Directory

`dreamux onboard` and `dreamux daemon install` render a systemd user service,
launchd plist, or Windows user Scheduled Task with an explicit `PATH`, and
resolve bare provider/agent binaries
under that same effective PATH. `buildServicePath()` in `platform/paths.ts` is
the single source of its order: stable Dreamux-owned dirs (selected Node bin,
resolved provider bin dirs, dreamux bin dir), then the operator's captured
interactive-session `PATH` in its original order, then fresh-install fallbacks
(`$XDG_BIN_HOME`, `$HOME/.local/bin`, portable platform system dirs, and the
Homebrew candidate only when an async presence probe finds it). Entries
de-duplicate on first occurrence, so re-running `daemon install` after switching
nvm/pyenv/Homebrew regenerates the unit. These builders read no ambient
environment: `env`, `homeDir`, and `platform` are resolved once by the caller,
persisted into the install answers, and used for both the resolve-time and the
service-unit PATH.

All service kinds use `stateRoot()` as their working directory, and
`installUserService()` creates that directory before the service manager
registers or starts the service, so `dreamux daemon install --start` works even
when onboarding never created server state. A dry run records the planned
creation in the transparent file ledger without touching the filesystem.

Windows installs one `Dreamux-<current-user-SID>` Scheduled Task per account,
independent of `DREAMUX_ROOT`. A new task has a Password, limited principal
and a user-logon trigger. Registration asks for the current Windows account
password in a native Windows credential dialog. The current account is fixed
and cannot be edited; no Microsoft-account alias needs to be entered. A Windows
Hello PIN is not the account password. The registering PowerShell process passes
the credential
directly to Task Scheduler, which stores it. The password never enters
JavaScript, Dreamux configuration, Task Data, arguments, environment
or logs. The dialog does not depend on a TTY branch. Cancellation or a native
error aborts registration. Dry runs never open the dialog.
An existing Password task receives an action-only update without a prompt only
when Task Data is ordinal-equal to the new installation snapshot. A new task,
changed Data or another login mode uses the native credential dialog and one
credentialed XML registration from the same PowerShell process. Existing
triggers, settings, description and run level are preserved; new tasks use
`IgnoreNew`. An update failure propagates without an Interactive or S4U fallback.
New-task XML sets `RegistrationInfo.SecurityDescriptor` to grant the current SID,
SYSTEM and Administrators full access for the Limited self-controller; updates
do not explicitly reset an existing task's custom descriptor.
Before writing service installation files, the installer reads registered Task
Data and its Action.WorkingDirectory. A running or queued task at a different
root must first be stopped from a terminal outside that service.
Before registering or updating the task, installation assigns the current user's
ownership and private ACL to the log directory and existing log files, including
the daemon output logs, so an elevated installation can start a limited task.
Dry runs leave those permissions unchanged.
The Task Action invokes the selected Node executable and published
`dist/daemon/windows-entry.js` with the task name. Its absolute WorkingDirectory
is `<DREAMUX_ROOT>/state`; the parent is authoritative for startup, control and
status even when the CLI uses another root. TaskDefinition.Data is task-owned
JSON with exactly the launch snapshots
`{ environment: Record<string, string>; execStart: string[] }`. The environment
retains the installation PATH and selected Node, and `execStart` retains the
business command, including a custom Dreamux executable. `DREAMUX_ROOT` is
excluded from Data's environment and derived from WorkingDirectory. Logs, admin
endpoint and restart-intent paths use the existing root path builders. Refresh
the snapshot through `dreamux daemon install`; do not hand-edit Data. Doctor
receives that business command and captured environment rather than the bootstrap
Action. Data is an override map: the entry inherits the Scheduler environment,
then applies captured values and the registered root with case-insensitive key
matching. Unrelated inherited values remain; aliases cannot defeat a captured
override. Doctor validates the captured launch requirements, not equivalence
with the complete inherited runtime environment.
Windows `unitPath` is the native RegisteredTask.Path string, not a filesystem
path or file-ledger entry. `serviceUnitPath` addresses only Unix unit files.

The published entry creates and joins the root-hash native Job before querying
Data or starting business children, and appends to the existing daemon logs.
The Job's `Global` namespace and current-user-only DACL let the CLI and service
address the same object. Stop disables the task and holds/reserves the Job. A
registered-root `server.status` query has a one-second timeout; a responding PID
is retained as an exact member of that Job before receiving
`server.shutdown { expectedPid }`. The command checks its own PID before
accepting the request and returns without awaiting the lifecycle it will drain.
The request and retained-process exit wait share a single 15-second deadline.
An unavailable endpoint or an older server without this command proceeds to
forced cleanup; a lost request response still allows the remaining exit wait.
An unrelated responding process is refused. After that opportunity, Job
termination removes remaining members and awaits their held process handles.
Task.Stop must then leave neither Running nor Queued state and report zero
instances before the reservation is released. The previous enabled state is
restored. Restart completes stop before a single Run; a failure prevents Run.
Start/restart enable the task and wait for Running, then a registered-root
`server.status` response whose PID belongs to the opened service Job within the
startup deadline.
Membership observations open the existing Job with QUERY access only; stop's
control handle and retained-process wait remain separate.
Scheduler state, command completion or Job-name availability alone proves
neither tree exit nor server readiness.

Control checks current-process Job membership before mutation. A member hands
stop/restart to a same-user WMI-created Node process using the published entry,
registered task name and WorkingDirectory. Its control branch stays outside the
service Job and reports completion only after the same checks. The original
caller reports `handedOff`, not completion; controller failures go to the
registered root's daemon stderr. The new server's existing restart-intent
consumer consumes the one-shot notice at that registered root. No additional
task or persisted control state is created. Signals and accepted admin shutdown
requests use the same serving-process exit owner: it bounds startup and shutdown
by 15 seconds, exits 0 on success and 1 on failure or deadline. The controller's
deadline starts before its request, so these are not additive grace periods.
Normal shutdown stops runtime producers and closes Channels; this gives open CoT
cards their bounded interrupted-terminal cleanup opportunity, not a guarantee
of remote delivery during network failure or process termination.
`daemon uninstall` removes the task, preserving config, state and logs;
`dreamux uninstall` additionally removes the Dreamux root under its provider-home
exclusion rules.

Source:

- `/packages/dreamux/src/platform/paths.ts`
- `/packages/dreamux/src/daemon/unit.ts`
- `/packages/dreamux/src/daemon/windows.ts`
- `/packages/dreamux/src/daemon/windows-entry.ts`
- `/packages/dreamux/src/daemon/windows-task.ts`
- `/packages/dreamux/src/server/shutdown.ts`
- `/packages/dreamux/src/server-commands.ts`
- `/packages/dreamux-utils/src/windows-job.ts`
- `/packages/dreamux/src/daemon/environment.ts`
- `/packages/dreamux/src/daemon/host.ts`
- `/packages/dreamux/src/daemon/control.ts`
- `/packages/dreamux/src/daemon/status.ts`
- `/packages/dreamux/src/daemon/install.ts`
- `/packages/dreamux/src/platform/file-ledger.ts`

### Uninstall And Preview

`dreamux uninstall` removes the managed service unit, then the state, run,
cache, log and Dreamux root paths in order. Existing paths are removed
recursively with force. The root includes its configuration files and any
other files the operator placed inside it, including under a non-default
DREAMUX_ROOT. The pre-service safety check refuses normalized removal paths
inside or containing a normalized provider-derived operator-state location.
Directly nested provider homes prevent service mutation or deletion. The check
does not resolve physical provider-home aliases: a home reached by an external
symlink can have its real contents inside the recursively removed root. R76
explicitly leaves that layout uncorrected; no special symlink branch is added.

Dry-run performs no deletion and reports planned removal after checking path
existence. It does not enumerate root contents or predict foreign-content
retention. A successful preview is not a guarantee that later filesystem
removal succeeds; actual removal errors propagate. Preview adds no permission
oracle, removal ledger or unknown-result policy.

Source:

- `/packages/dreamux/src/onboard/uninstall.ts`
- `/packages/dreamux/tests/uninstall.test.ts`

### 0.x Upgrade Policy

Dreamux 0.x does not carry silent migrations for incompatible config, state,
cache, or workspace-local file shapes. A reader should either accept the current
schema or fail loudly with exact rebuild/delete/onboard guidance.

Rules:

- authorization/access state fails loud on incompatible shape;
- TeamMate/Team recovery records fail loud rather than infer user-meaningful
  facts;
- explicitly rebuildable server state may warn and rebuild only when documented;
- a removed layout, path, or field is ignored, not detected — no reader or
  doctor check flags it, reads it as source data, rewrites it, or deletes it;
- an incompatible shape, version, or path change that leaves the upgraded
  reader unable to start needs a Rush change file with `BREAKING:` and concrete
  `Rebuild:` guidance — that upgrade-blocking migration is the only thing
  `BREAKING:` marks;
- every other change — including API, MCP, and CLI contract changes and behavior
  changes that leave persisted files readable as they are — is an ordinary
  change note that must never use `BREAKING:`, `Rebuild:`, or `Review:`.

#### Why there is no migration code, and the limit on leaning on it

The policy is not "the operator will cope". It exists because the upgrade is
attended: at startup the Dispatcher reads the changelog and performs the
configuration migration itself. Migration lives in an agent reading change
notes rather than in code paths every reader must carry forever.

That mechanism is not reliable enough to design against, and its failures are
not self-announcing. The operator, on 2026-09-15: "这个也不是每次都好使的，历史上
也出过几次，doctor 跑过了，但是起不来的问题。这个时候就只能人去修了。" So
`dreamux doctor` reporting ok is not evidence that an upgrade landed: it has
passed on installs that then would not start, and a human repaired them by
hand. Do not treat a green doctor run as the migration's acceptance test, and
do not write a change note that leans on one.

So the absence of migration code is **not** a licence to turn every change into
an upgrade task. In his words: "原则是原则，但是我们不能基于这个原则，加码把所有的
兼容都丢给负责升级的 dispatcher。" A change author owes the upgrade the cheapest
correct outcome, in this order:

1. **Leave existing files readable and behaving as they did.** Then there is no
   migration and no Dispatcher action, and the change note says so plainly. A
   new rule that only refuses future writes belongs here: the write is an act
   an operator is present for, while an upgrade is not. The 2026-09-15
   binding/space exclusion is the worked example — `bind` and `bindSpace` refuse
   a new conflict, every document already on disk keeps loading and routing
   exactly as before, and the operator ruled: "这种程度的变更，我判断是不需要
   Dispatcher 升级时需做迁移".
2. **Make the new reader accept the old shape** when the fact is still there to
   read, rather than asking anyone to convert it.
3. **`BREAKING:` + `Rebuild:` only when the upgraded daemon genuinely cannot
   start.** That is the one case where handing work to the operator is
   unavoidable, and it is why `BREAKING:` marks nothing else.

Adding a validation that rejects a document a previous build wrote moves a
change from (1) to (3) — check that the rejection is earning its cost before
writing it: it is earned only when accepting would silently discard a fact the
reader cannot otherwise see, because each rejection costs the operator a
rebuild. R47 removed the one example of this pattern that used to live here (a
curated removed-field list on the agent identity record, rejecting `checkpoint`
and `session_ref` while tolerating other leftover keys) for exactly that
reason: none of its rejected fields were reachable through a real upgrade path
any more, so the check had stopped earning its cost. What still fails loud —
because accepting it would run the wrong thing, not just carry an inert key —
is a persisted document whose `version` its owning `TransactionalStore`'s
`load()` does not recognize (cron and Workflow run; identity and Team record
are deliberate exceptions with their own policy, see Transactional Stores
above), and an agent identity still keyed by the pre-#148 `provider_ref`
format; both raise `LegacyStateError`.

Any change to the shape, validation, default, ownership, or meaning of a config
or persisted state file also updates
`/packages/dreamux/skills/dispatcher/dreamux-maintenance/` in the same change.

Source:

- `/packages/dreamux/src/platform/errors.ts`
- `/packages/dreamux-utils/src/transactional-store.ts`
- `/packages/dreamux/src/service/agent/store.ts`

## Invariants

- One owner per path shape: host-owned builders in `platform/paths.ts`, volatile
  socket allocation in `platform/runtime-sockets.ts`, runtime-specific
  derivation inside the runtime package that uses it.
- The volatility split is load-bearing. Nothing under `run/` or `cache/` may be
  a recovery input, and a runtime socket path is never written into identity,
  history, status, or any public surface.
- A removed field earns rejection only when a released build wrote it AND
  accepting the record would silently discard a fact this reader cannot see.
  Every other leftover is inert residue, because each rejection costs the
  operator a rebuild.
- Core never owns a Channel's state. Core supplies the per-dispatcher state
  root; the Channel owns the filename, the schema, and the policy inside it —
  and `access.json` keeps mixed ownership only because every field's owner is
  named.
- The managed-worktree placement guard canonicalizes with `realpath`, so a
  workspace that symlinks into `~/.dreamux` is rejected too.
- Dreamux stores no conversation history of its own, which is why no state file
  here holds a transcript, an index, or a cursor into one.

History: [/.agents/tasks/architecture/README.md](/.agents/tasks/architecture/README.md)
