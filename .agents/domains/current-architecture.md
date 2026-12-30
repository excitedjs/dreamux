# Current architecture

The map: one page that says how Dreamux is shaped and where each area's owner
page is. Summaries here are deliberately short — the owner page is
authoritative, and source wins over both.

## Process Model

`dreamux serve` runs one local Node process. The server owns admin IPC,
configuration loading, provider registries, durable state, and one
`DispatcherService` per enabled dispatcher. Each `DispatcherService` *has an*
agent: a contained `AgentService` that owns the agent runtime lifecycle.
Dispatcher-only concerns — channel sessions, restart-notice injection, role MCP
assembly, completion routing, the neutral conversation projection — stay on
`DispatcherService`.

The serving process's signal and accepted admin shutdown requests share one
bounded process-exit owner in `server/shutdown.ts`.

Key source:

- `/packages/dreamux/src/server.ts`
- `/packages/dreamux/src/server/shutdown.ts`
- `/packages/dreamux/src/service/dispatchers/index.ts`
- `/packages/dreamux/src/service/dispatcher-service/index.ts`

## Packages

Rush + pnpm monorepo; packages wire through pnpm `workspace:*` and install via
the rush path only.

| Package | Folder | Role |
|---|---|---|
| `@excitedjs/dreamux` | `/packages/dreamux/` | the host server |
| `@excitedjs/dreamux-types` | `/packages/dreamux-types/` | declaration-only provider- and plugin-authoring contracts |
| `@excitedjs/dreamux-utils` | `/packages/dreamux-utils/` | shared utility helpers with **no Dreamux dependency of any kind** (transcript bounds, digest validation, positional reads, deterministic rendering, path containment) plus the one redaction capability — secret key names, text rules, and the JSON walk — that core, the logger, and config display all call, and the one `RuleViolation` class (a validator's refusal of a value) that the shared config validators, every provider's config reader, and core's request readers share |
| `@excitedjs/agent-runtime-codex` | `/packages/agent-runtime/codex/` | always-loaded built-in Codex plugin: contributes the Agent Runtime provider behind `builtin:codex` |
| `@excitedjs/agent-runtime-claude-code` | `/packages/agent-runtime/claude-code/` | always-loaded built-in Claude Code plugin: contributes the Agent Runtime provider behind `builtin:claude-code` |
| `@excitedjs/agent-runtime-antigravity` | `/packages/agent-runtime/antigravity/` | external Antigravity CLI provider: config-selected native tmux or resident ACP v1 behind `npm:@excitedjs/agent-runtime-antigravity` |
| `@excitedjs/agent-runtime-pi` | `/packages/agent-runtime/pi/` | external Pi CLI provider: resident `pi --mode rpc` subprocess behind `npm:@excitedjs/agent-runtime-pi` |
| `@excitedjs/agent-runtime-unagent` | `/packages/agent-runtime/unagent/` | always-loaded built-in unAgent plugin: contributes the Agent Runtime provider behind `builtin:unagent`; drives a dedicated `unagent-daemon` JSON-RPC 2.0 subprocess and supports session resume, steer delivery, and `outputSchema` (unAgent daemon >= 0.2.2) |
| `@excitedjs/feishu-transport` | `/packages/channel/feishu-transport/` | platform-I/O core; **sole** importer of `@larksuiteoapi/node-sdk` |
| `@excitedjs/feishu-channel` | `/packages/channel/feishu-channel/` | always-loaded built-in Feishu plugin: contributes the Channel provider behind `builtin:feishu` and publishes the Feishu extension api |
| `@excitedjs/dreamux-plugin-bootstrap` | `/packages/plugins/bootstrap/` | built-in opt-in bootstrap plugin behind `builtin:bootstrap` (bundled with `@excitedjs/dreamux`): Dispatcher-only profile and personal Markdown memory files from the Dispatcher cwd's `.workspace/` (`identity.md`, `user.md`, optional `memory.md`) |
| `@excitedjs/dreamux-plugin-swarm` | `/packages/plugins/swarm/` | external opt-in Swarm collaboration plugin behind `npm:@excitedjs/dreamux-plugin-swarm` (compiles against `@excitedjs/dreamux-types` only): dynamic `swarm it` activation, shared append-only board with `@mentions` and channels, isolated worker worktrees and recursive helpers, plan tracking, read-only plugin API, and zero-token stall watchdog |
| `@excitedjs/eslint-config` | `/packages/eslint-config/` | private shared ESLint flat config; single source of the sync-IO ban, provider/plugin import boundaries, and the 700-line cap |

Windows native capabilities live in `/packages/dreamux-utils/src/windows-job.ts`
and `/packages/dreamux-utils/src/windows-security.ts`. Each owner loads Koffi
and its ABI bindings only on the first capability call and shares initialization
across concurrent callers. Importing utilities or host modules does not load
the native addon. Job instances retain initialized bindings for synchronous
handle release; platform-neutral callers keep their ordinary static imports.

Inside `/packages/dreamux/src/`: `admin/` (socket transport), `channel/` and
`agent-runtime/` (generic provider catalogs/loaders), `command/` (the one
Command registry), `config/` (`config.ts`'s loader/validator, `service.ts`'s
`ConfigService` — `config.json`'s single in-process authority — and
`commands.ts`'s `config.agents.get`/`config.agents.replace` Commands),
`plugin/` (plugin loading, host hooks, tap
runner), `mcp/` (stdio protocol owner), `platform/` (paths, logging, sockets),
`service/` (dispatcher/Team/TeamMate/Workflow domains and their MCP
delegates), `state/`, and `server.ts`. Public CLI:
`bin/dreamux`. Bundled skills ship under `skills/` and are injected at runtime
by role, never installed into workspaces.

Owner for install/build/test, change files, and release:
[Repository operations and release](repository-operations-and-release.md).

## Provider Seams

Two seams, four always-loaded built-in providers resolved through one registry/catalog
shape: `builtin:codex`, `builtin:claude-code`, `builtin:unagent`, and
`builtin:feishu` are each contributed into the same registry by their own
always-loaded plugin, before an operator-configured `npm:` provider or plugin
loads into it:

- **Agent Runtime** — a provider factory creates a runtime handle with
  `start` / `submit({ text, trigger? })` / `stop`; provider-private session state crosses
  the seam as an opaque serializable value; history reads use the neutral
  `readRecentActivity`. Owner: [Provider runtime](provider-runtime.md) —
  including configuration (`agents[]` / `dispatchers[]`), system prompts
  (replace/append), bundled-skill injection, and disabled runtime features.
- **Channel** — a provider implements session lifecycle, calls Core through
  one `invoke(command, payload)` port, subscribes to a dispatcher-scoped
  read-only event source, and may publish its own MCP tools. Message parsing,
  routing, binding, targets, Collaboration Spaces, and presentation are all
  Channel-internal. Owner: [Channel](channel.md).

Plugins sit beside the seams, not behind a third one: a plugin registers
providers into the same registry (addressed as `builtin:<name>`), taps
Dispatcher / Team / TeamLeader lifecycle hooks, and publishes an api to other
plugins. The Feishu channel is itself the always-loaded `feishu` plugin.
Owner: [Plugins](plugins.md).

Key source: `/packages/dreamux/src/registry/`,
`/packages/dreamux/src/agent-runtime/catalog.ts`,
`/packages/dreamux/src/channel/catalog.ts`,
`/packages/dreamux/src/plugin/`.

## Command Registry And Admin Control Plane

One `CoreCommandRegistry` holds every Command definition; the owner-only local
`admin.sock` and a Channel's in-process `invoke` port are transport adapters
over the same registry — no per-adapter table, allowlist, or exposure flag.
Namespaces include `server.*`, `teammate.*`, `team.*`, `workflow.*`, `dispatcher.*`,
`scheduler.cron.*`, plus the transport Commands `mcp.describe` / `mcp.toolcall`.
Admin callers may pass validated `skill_sources` on `teammate.spawn` /
`team.create`; bundled role skills cannot be shadowed. The remaining
control-plane slices (events, protocol baseline, introspection, authentication)
are the one [active proposal](../proposals/admin-control-plane-surface.md).

Key source: `/packages/dreamux/src/command/` (registry, schema/validation,
`mustDispatcherId`), `/packages/dreamux/src/server/` (catalog composition,
`CoreCommandHost`), `/packages/dreamux/src/server-commands.ts` (process commands),
`/packages/dreamux/src/admin/socket.ts`.

The actual Server implements the command-host view; domain factories receive
narrow structural views of it, not resolver closure bags. Its addressed lookup
validates the caller id and current config before touching the collection
accessor, preserving pre-start error precedence for direct embedding callers.

## MCP Protocol Boundary

One Agent-facing stdio shim (`/packages/dreamux/src/mcp/shim.ts`) knows an
admin socket and an opaque lease token, asks `mcp.describe`, forwards to
`mcp.toolcall`, and branches on no tool name. The official-SDK server
(`/packages/dreamux/src/mcp/server.ts`) owns transport, negotiation (exactly
`2026-07-28`, `2025-11-25`, `2025-06-18`), schema validation, and framing.
Every tool surface is an in-server delegate owned by its domain under
`src/service/` — or, for plugin-contributed MCP servers declared in launch
hooks, adapted through `/packages/dreamux/src/service/mcp/plugin-delegates.ts`.
Transport-level catalog validation lives at foundation tier in
`/packages/dreamux/src/mcp/catalog.ts` (shared by `plugin/launch-draft.ts`,
`service/mcp/leases.ts`, and `mcp/shim.ts`, including banning top-level
`anyOf`/`oneOf`/`allOf` combinators on advertised `inputSchema`). Record-based
Team, owner and member delegates share catalog publication and dispatch through
`service/mcp/projection.ts`; their handlers still own admission and argument
parsing. The final adapter emits nonempty
tool-authored text as one content block without `structuredContent`; absent or
empty text exposes the structured object as `structuredContent` alongside its
compact serialized JSON in `content`. Create/send/workflow
text includes actionable facts and operation-local reminders
(`/packages/dreamux/src/service/mcp/dispatch-reminders.ts`). The failure
contract — `StatedFailure` three-part rendering, native messages passed
through, no sanitized catch-all — is owned by
[Model-facing writing](model-facing-writing.md). Settled MCP rulings:
[/.agents/tasks/mcp/protocol-conformance/requirement.md](/.agents/tasks/mcp/protocol-conformance/requirement.md).

## Teams, TeamMates, And Completion Routing

The Dispatcher Service owns TeamMate and Team state; `AgentService` is the
sole lifecycle command owner for every conversational agent, and Collections
own construction, caching, and eviction. A Team's `record.json` is the sole
existence, name, and idempotency authority; dissolve is a submission whose
receipt says `submitted`, with the durable close as its commit boundary and
`cleanup-pending` worktree reclaim as the only fact that outlives the process.
One accepted send is one provider-owned `RuntimeSubmission` plus one
entity-owned Turn; completions deliver at-most-once per recipient through the
completion router. Owner:
[Dispatcher orchestration](dispatcher-orchestration.md); construction and
ownership map: [Service topology](service-topology.md); role-visible MCP tool
surfaces: [Dispatcher skills](dispatcher-skill.md).

## Channels, Feishu, And Collaboration Spaces

The built-in Feishu provider owns long-connection handling, access and mention
gates, `/introduce`, pairing, inbound formatting, target resolution, COT
presentation, and its tool surface. A Collaboration Space is a Channel product
flow (provision a Team per managed chat/topic via ordinary `team.create`);
provisioning is process-local and volatile by design. Core sees `team.create`,
`team.submit`, and the `team_name` coming back — it holds no binding table and
publishes no routing event. Owner: [Channel](channel.md); access state:
[Feishu pairing access](feishu-pairing-access.md); inbound gating:
[Non-blocking dispatcher inbound](non-blocking-dispatcher-inbound.md).

## Ordinary member communication

The two member collections share the agent-module teammate MCP member scope,
with host-bound send/list and an actual fenced owner inbox. Ordinary members
subscribe to observed native results at their actual owner; managed TeamLeaders
retain explicit request replies only. AgentService owns every notification and
started-report drain, while input records retain values. Runtime-native grouping
stays in providers and completion identity folds repeated observation. Current
contracts and the management/reporting trap are owned by
[dispatcher orchestration](dispatcher-orchestration.md#completion-routing).

## Dynamic Workflows

Dynamic Workflow is a caller-scoped background orchestration capability on the
existing TeamMate MCP. Each `DispatcherService` owns one dispatcher-scope
`WorkflowService`, and each `TeamService` owns one Team-scope service. A live
`WorkflowRun` owns its durable record, append-only journal, supervised runner
child, and every fresh TeamMate it creates.

The runner compiles one trusted top-level script dialect and evaluates a
private async closure in a `node:vm` context, communicating only over parent
IPC. The first statement must be one recursively plain literal
`export const meta`; imports, pre-meta statements, and other exports are
rejected. Phase `model` is inert metadata. `workflow_run.args` is an optional
direct JSON value validated before durable run creation; Dreamux never parses
JSON-looking strings. Every workflow-owned TeamMate receives an
operation-owned workflow-role append prompt; `schema` passes through the
neutral `outputSchema` turn input, and a successful structured result is
parsed exactly once. `workflow_run` creates the durable run and captures
terminal delivery before runner startup, so compilation failures become
durable asynchronous failed runs after the immediate `{ run_id, description }`
receipt.

Natural terminal and explicit stop use one retryable close-first pipeline that
returns only after terminal persistence and delivery; startup completes a
running record from a committed terminal journal fact or marks it stopped —
execution is never replayed. The exact numeric limits are user-facing and owned
by [Dynamic Workflow usage](../product/dynamic-workflow-usage.md#53-exact-limits).

Key source: `/packages/dreamux/src/service/workflow-service/`,
`/packages/dreamux/src/service/dispatcher-service/index.ts` (constructs the
dispatcher-scoped `WorkflowService` directly) and
`/packages/dreamux/src/service/dispatcher-service/lifecycle.ts` (fans its
start/recover/close-admission out to the Team scope).

## State, Cache, Run Files, And Logs

Path construction belongs in `/packages/dreamux/src/platform/paths.ts`. The
ownership map is in [State, config, and files](state-config-and-files.md).
High-level split: `~/.dreamux/config.json` (operator-owned), `run/` (volatile),
`state/` (durable server-owned documents; Feishu `access.json` has an explicit
mixed-ownership contract), `cache/` (rebuildable), `logs/`; `~/.codex/` is
Codex-owned and not Dreamux state.

## History

Every area summary above links its owner page; each owner page ends with a
History pointer into [the task tree](/.agents/tasks/README.md), where the full
derivation and operator rulings live. The map itself has no separate decision
trail.
