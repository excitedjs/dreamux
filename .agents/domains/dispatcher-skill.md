# Reference: bundled Dreamux skills

`/packages/dreamux/skills/` contains Dreamux-owned skills shipped in the npm
package. Role-specific skill directories stay separate so runtimes that scan
parent directories do not expose another role's skills; a shared root is
deliberately composed into both Dispatcher and TeamLeader runtimes:

- `skills/dispatcher/dispatcher-workflow` is injected only into Dispatcher
  runtimes. It loads when the Dispatcher is about to spawn or send to a
  TeamMate, or create or send to a Team — not as a standing condition of the
  turn — and covers collaborating with TeamMates and Teams: choosing between
  doing the work directly, an engine-native subagent, a TeamMate, or a Team;
  writing the prompt that hands work down; asking a delegate why before
  overriding a surprising action; and continuing one collaboration instead of
  starting another.
- `skills/dispatcher/dreamux-maintenance` is injected only into Dispatcher
  runtimes. Its concise root owns authorization, common diagnosis, reporting,
  and a seven-row routing table. One-level references separately own service
  lifecycle, the host envelope, each built-in provider schema, current V3
  Feishu access, and the managed-daemon self-upgrade SOP. The root and every
  non-upgrade reference remain current-state-only. The self-upgrade reference
  is the narrow generic transition exception: install the target, read its
  changelog and apply config migrations through routed owners, repair until
  doctor passes, then perform notification restart. It carries no
  release-specific schema or migration body.
- `skills/team-leader/teamwork` is injected only into TeamLeader runtimes. It
  is consulted when needed collaboration guidance is missing from the current
  context, rather than reloaded for each turn or handoff. It covers collaboration from the
  TeamLeader's vantage: a TeamMate against an engine-native subagent;
  writing a hand-down prompt for members who share one Team workspace; asking
  a TeamMate why before overriding a surprising action; and continuing one
  collaboration instead of starting another. It encourages useful independent
  work by default, coordinates shared-workspace writes,
  and keeps evidence-based integration with the TeamLeader. It frames TeamMates
  as a more capable, durable subagent system: independent judgment and parallel
  work with resumable conversations, standing roles, and runtime choice. The
  source investigation behind this
  distinction is recorded in [Codex Ultra delegation](../research/codex-ultra-delegation.md).
  The TeamLeader launch prompt encourages useful delegation and routes missing
  guidance to the skill. The skill owns collaboration methods and a concise
  TeamMate tool guide. Briefs supply context and necessary, reasoned task
  constraints without prescribing the approach. Identity primarily enhances
  lasting judgment; the skill cautions about persistent restrictions and explains
  their lifecycle consequences. MCP descriptions retain calling contracts.
- The shared `dynamic-workflow` skill at `skills/shared/dynamic-workflow` is
  injected into both Dispatcher and TeamLeader runtimes. It loads when about
  to write or run a `workflow_run` script — not needed for any other tool —
  and owns the Dynamic Workflow tool and deterministic runner contract.

Ordinary TeamMate and team-member runtimes receive no bundled Dreamux skill by
default.

The workflow skills intentionally avoid fixed recipes. Maintenance adds one
low-freedom exception for an explicitly requested, restart-safe managed-daemon
self-upgrade; ordinary diagnosis loads only the relevant routed reference.

When changing bundled skills, prompts, MCP descriptions, or tests that lock
model-visible wording, also follow
[Model-facing writing](model-facing-writing.md).

## Injection Strategy

Bundled skills are injected at runtime by role; the full mechanism (Codex
`skills/extraRoots/set`, Claude Code materialized `--add-dir` roots, custom
root normalization) is owned by
[Provider runtime](provider-runtime.md#bundled-skills). Two facts locked here:
Dispatcher and TeamLeader launch sites pass their role-specific root plus the
shared root, so both roles receive the shared `dynamic-workflow` skill. For
TeamLeader creation, required-source normalization includes both the
role-specific and shared roots; it therefore reserves the bundled `teamwork`
and `dynamic-workflow` names so custom roots cannot shadow either required
skill.

## Dispatcher-Visible MCP

Every input property of the Dispatcher's `teammate`, `team`, and `cron` tools
carries a description.

Dispatcher `teammate` MCP tools are `spawn`, `send`, `close`, `list`, `status`,
`history`, `last`, and `get_capabilities`. `spawn.name_prefix` is only a
requested label; the returned concrete `name` is the address for every
later call. `send` is also the reattach path for a closed TeamMate when the
runtime can resume it from the recorded session.

`get_capabilities` lists configured runtime `id` with optional `description`
and `tags`, not provider internals or a diagnostic availability verdict.
Detailed `status` retains identity, session, workspace, and lifecycle facts;
its `created_at` and `updated_at` are identity timestamps, not recent activity.
Use `last` for recent activity.

Dispatcher `team` MCP tools are `create`, `send`, `list`, `status`, `last`,
`history`, and `dissolve`. `last` reads a TeamLeader's recent output and
activity by `team_name`, a turn in progress included, with the same `limit`,
`cursor`, and `include_tools` as `teammate` `last`; it shows what a leader said
and did without waking or interrupting it. `send` returns a receipt at once;
when a busy runtime appends the input to an active turn (`status: "appended"`),
no separate completion push-back follows. `create.name_prefix` is only a
requested label; use the returned concrete `team_name` for every later Team
call. A valid Team record occupies
that name. Fully retired history is read from disk, so deleting or invalidating
its record can release that occupation; active and pending owners retain their
record authority. See [Team Records](state-config-and-files.md#team-records) for
the ownership and retirement boundary. Routing a conversation to a Team is not
here: it is a channel operation, and the connected channel's own MCP server owns
those tools and their schemas.

`dissolve({ team_name, note, force? })` is submitted, not awaited. It answers
`{ status: "submitted" }` as soon as the Team owns the
background work and never reports how the dissolve went; read the Team's status
afterwards. Uncommitted, untracked, or unmerged work in a managed
`delete-on-close` worktree leaves the Team open and running instead of closing
it, and `force: true` discards exactly that local work so the removal can
proceed — never the branch, its commits, a reused directory, or the source
repository. A `cleanup: keep` checkout is retained with its changes whether or
not `force` is set.

Dispatcher `cron` MCP tools are `cron_create`, `cron_list`, `cron_update`, and
`cron_delete`. Cron prompts are injected back into the
Dispatcher; they are not a TeamMate spawn target or channel delivery mechanism by
themselves.

Collaboration Space policy is a channel surface, not a Dreamux one. For the
built-in Feishu channel the Dispatcher additionally sees `bind_channel`,
`unbind_channel`, and `list_bindings` for one conversation, plus
`bind_collaboration_space`, `unbind_collaboration_space`,
`get_collaboration_space`, and `list_collaboration_spaces` for provisioning
policy. A rebind reports the previous Team; there is no separate transfer tool.
Those names and schemas belong to the channel package — read the active tool
schema rather than assuming a shape.

## TeamLeader-Visible MCP

Every input property of the TeamLeader's `teammate`, `team`, and `cron` tools
carries a description.

TeamLeader `teammate` MCP tools are `spawn`, `send`, `close`, `list`, `status`,
`history`, `last`, and `get_capabilities`, scoped to the Team's members.
TeamLeader `spawn` does not accept a `repo` input because the Team workspace is
already selected when the Team is created. Team-scoped TeamMates share that
workspace, so concurrent editing needs an explicit non-conflict boundary;
the `teamwork` skill owns that coordination guidance.

TeamLeader `team` MCP exposes `status({})`, `message_dispatcher({ prompt })`,
and `dissolve({ note, force? })`. All three target the descriptor-bound Team
and accept no Team selector. `status` returns the same full summary as
Dispatcher Team status, including `leader_session_id`, intent, workspace, and
lifecycle/cleanup facts. Use `teammate.list` for the member roster.
`message_dispatcher` sends a peer message to this Team's owning Dispatcher with
Core-bound `from`/`team` provenance and peer authority (`AGENT_PEER_REMINDER`),
returning an admission receipt with no automatic reply loop. `dissolve` returns
the same compact submitted receipt; its own runtime is being stopped, so the
leader should expect to lose that response. This catalog grants no cross-Team
create, send, list, history, or selection capability.

The TeamLeader `dissolve` description tells a TeamLeader to check uncommitted,
untracked, and unmerged work before dissolving, and to ask the user through the
visible reply path when the workspace is not clean. That description check is
guidance, not authority: the non-destructive assessment inside the worktree
manager is what actually refuses an unsafe close. Keep the two layers distinct
when editing either.

A TeamLeader's channel routing tools come from the channel, and its copies carry
no team field at all: the built-in Feishu channel lets it claim a free
conversation for its own Team with `bind_channel` and release one with
`unbind_channel`, and a conversation another Team answers in cannot be taken
over — that is a Dispatcher move.

TeamLeader `cron` MCP tools are `cron_create`, `cron_list`, `cron_update`, and
`cron_delete`. Cron prompts are injected back into that
TeamLeader.

## Regression Trap: using identity for task restrictions

A temporary assignment placed in `spawn.identity` survives later turns and
close/reopen; `send` cannot revise it. Recommending a prohibitive reviewer identity
as the ordinary example encouraged this mistake. Use lasting behavioral guidance
there and put necessary, reasoned task constraints in `prompt`, preserving the
member's independent judgment.

History: [/.agents/tasks/architecture/README.md](/.agents/tasks/architecture/README.md).
