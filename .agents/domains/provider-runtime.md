# Provider Runtime

What: how Dreamux loads providers and launches an Agent Runtime for one role,
and exactly what crosses the neutral seam — provider refs and package
boundaries, operator config, the runtime create context (prompt, skills,
disabled features), the logical-turn and admission contract, activity reads,
and diagnostics.

## Ownership

Dreamux has two live provider seams:

- `agentRuntime` launches dispatcher, TeamMate, TeamLeader, and future
  team-member agents through one role-aware runtime contract.
- `channel` creates Channel sessions, resolves Channel targets, and owns
  provider-specific tools.

The built-in refs are stable aliases. All four are contributed into the
registry by their own always-loaded plugin — the same mechanism, and the same
registry, an operator-listed `plugins[]` entry uses:

| Ref                   | Kind           | Package                                | Registered by                           |
| --------------------- | -------------- | -------------------------------------- | --------------------------------------- |
| `builtin:codex`       | `agentRuntime` | `@excitedjs/agent-runtime-codex`       | the `codex` plugin's `contribute`       |
| `builtin:claude-code` | `agentRuntime` | `@excitedjs/agent-runtime-claude-code` | the `claude-code` plugin's `contribute` |
| `builtin:unagent`     | `agentRuntime` | `@excitedjs/agent-runtime-unagent`     | the `unagent` plugin's `contribute`     |
| `builtin:feishu`      | `channel`      | `@excitedjs/feishu-channel`            | the `feishu` plugin's `contribute`      |

A provider any plugin contributes is addressed as `builtin:<name>`, with the
same ref grammar and catalogs; the plugin mechanism is owned by
[plugins](plugins.md).

The six official package-root defaults implement the neutral provider factory
contracts, so configured bare `npm:@excitedjs/agent-runtime-codex`,
`npm:@excitedjs/agent-runtime-claude-code`,
`npm:@excitedjs/agent-runtime-antigravity`, `npm:@excitedjs/agent-runtime-pi`,
`npm:@excitedjs/agent-runtime-unagent`, and
`npm:@excitedjs/feishu-channel`
refs load providers directly. Named bare constructors keep their own options.
Each builtin package also exports its explicit plugin factory
(`createCodexPlugin`, `createClaudeCodePlugin`, `createUnagentPlugin`,
`createFeishuPlugin`); builtin plugin composition selects that export
rather than interpreting a provider as a plugin. There is
no provider-loader package-name case or configuration rewrite.

Source:

- `/packages/agent-runtime/codex/src/index.ts`
- `/packages/agent-runtime/claude-code/src/index.ts`
- `/packages/agent-runtime/antigravity/src/index.ts`
- `/packages/agent-runtime/pi/src/index.ts`
- `/packages/agent-runtime/unagent/src/index.ts`
- `/packages/channel/feishu-channel/src/index.ts`
- `/packages/dreamux/src/registry/builtins.ts`
- `/packages/dreamux/src/registry/provider-loader.ts`

The host package, `@excitedjs/dreamux`, depends on the built-in provider
packages so a default install keeps the built-in path. Provider packages depend
on `@excitedjs/dreamux-types` and must not depend on `@excitedjs/dreamux`.

`@excitedjs/dreamux-types` is the provider- and plugin-authoring contract. It
exports declarations only: provider descriptors, Agent Runtime contracts,
Channel contracts, turn shapes, diagnostics, and the plugin contract. It does not export host stores, path
helpers, provider loaders, or runtime implementations.

**Who may depend on it is part of what it is.** It exists for code _outside_
Dreamux — an external provider compiles against it to be loadable — so a
dependency on it is a statement that the depending code is provider-facing.
`@excitedjs/dreamux-utils` therefore depends on it not at all, not even for a
type: utils sits below both the host and the provider seam, is called from
every layer, and borrowing a contract from the layer above would invert that
(operator ruling, 2026-09-11: "dreamux types 是一个给外部 provider 使用的类型集合。
utils 完全不应该依赖这个玩意"). Where utils needs a shape that package also
names — a JSON value, a settled one-request result — it declares its own,
structurally identical, so a caller holding the contract's version passes it
without a cast. `import type` is not an exception: it leaves no trace in the
build output, which is exactly why the boundary is pinned in source rather than
in `package.json` alone
(`/packages/dreamux/tests/package-boundary-guards.test.ts`).

The three-way rule, in one line each:

- `@excitedjs/dreamux-types` — declarations only; depends on no Dreamux
  package. Its one dependency is `tapable`, by type only, for the plugin hook
  contract: a published `.d.ts` that names tapable's hook types makes consumers
  resolve tapable, so it is a real `dependencies` entry rather than a dev or
  peer one. Its `tsconfig.json` sets `compilerOptions.types` to an empty array,
  so no `@types/node` ambient global (`NodeJS`, `Buffer`, and the rest) can
  appear in its declarations, keeping a host typings dependency out of every
  external provider package that compiles against it.
- `@excitedjs/dreamux-utils` — shared helpers and native process/filesystem
  capabilities, with no Dreamux package dependency. Koffi provides Windows
  kernel interfaces that Node does not expose; callers use the same shared
  capability contracts on every platform.
- Provider and plugin packages — depend on `dreamux-types` (and may use
  `dreamux-utils`), never on `@excitedjs/dreamux`.

Agent Runtime providers implement `AgentRuntimeProvider` and return one
`AgentRuntime` instance per launched agent. The runtime interface is
single-instance and has exactly four methods: `start`, `submit`, `interrupt`,
and `stop`. Nothing is pulled from the handle — every runtime fact flows out
through the leased state and event sinks Core supplied when it created the
instance — so
there is no status, checkpoint, capability, or liveness method to call on it.
Everything that is a read rather than a live handle hangs off the provider
instead: config reading, onboarding, bin checks,
diagnostics, and the bounded `readRecentActivity` tail. Dispatcher orchestration
verbs such as `spawn`, `send`, `close`, `list`, and Team operations belong to
Dreamux core services and MCP surfaces, never to the runtime instance.

The provider requires only `createRuntime` and `readRecentActivity`; operational
extensions are optional `config`, `onboard`, `diagnostic`, and
`operatorStateRoot` members. Runtime discovery for `get_capabilities` reads the
current `agents[]` configuration's `id`, optional `description`, and optional
`tags`. It does not call a provider `getCapabilities` method, merge provider
selection labels, or keep a capability snapshot. Provider selection and runtime
creation remain behind `AgentRuntimeProviderCatalog`; discovery metadata is not
an availability check. Source: `/packages/dreamux-types/src/agent-runtime.ts`,
`/packages/dreamux/src/agent-runtime/catalog.ts`, and
`/packages/dreamux/src/service/agent/index.ts`.

Providers also own provider-specific diagnostics and onboarding; Core owns the
host envelope around them — config location, dispatcher id and cwd, selected
provider refs, service installation, and the file ledger. Provider diagnostics
declare binary checks and run non-binary checks through a neutral runner, so
`dreamux doctor`, `dreamux onboard`, and `dreamux daemon install` derive
provider binary checks from their diagnostic capability instead of branching on
built-in refs.

Source:

- `/packages/dreamux/src/registry/builtins.ts`
- `/packages/dreamux/src/cli/doctor.ts`
- `/packages/dreamux/src/onboard/`
- `/packages/dreamux/tests/package-boundary-guards.test.ts`
- `/packages/dreamux/package.json`
- `/packages/dreamux-types/src/provider.ts`
- `/packages/dreamux-types/src/agent-runtime.ts`
- `/packages/dreamux-types/src/channel.ts`
- `/packages/dreamux-types/src/plugin.ts`
- `/packages/dreamux-types/tsconfig.json`
- `/packages/dreamux-utils/package.json`
- `/packages/agent-runtime/codex/package.json`
- `/packages/agent-runtime/claude-code/package.json`
- `/packages/channel/feishu-channel/package.json`

## Contracts

### Operator Config

The operator config is JSON at the path reported by `dreamux config path`:
normally `~/.dreamux/config.json`, relocatable with `DREAMUX_ROOT`.

Current schema:

- `plugins[]` (optional) lists plugin refs; see [plugins](plugins.md#loading).
- `agents[]` declares named Agent Runtime configs. `agents[].id` is a
  config-internal alias, not a dispatcher id or path key.
- `dispatchers[]` declares dispatcher ids, explicit `cwd`, configured
  `channels[]`, and `agentRuntime`.
- `dispatchers[].agentRuntime` references an `agents[].id`; dispatchers carry
  no runtime config block.
- `dispatchers[].channels[]` entries carry dispatcher-local `id`, provider ref,
  and provider-owned config.

Config loading first loads plugins (the always-loaded codex, claude-code,
unagent, and Feishu plugins, then `plugins[]` in order) and runs their
`contribute`, then loads the referenced Agent Runtime and Channel providers,
validates provider-owned config through
each provider's optional `config.read`, and finally runs each plugin's `config.read`.
Provider config can be sync or async. Core rejects missing `agentRuntime`,
duplicate `agents[].id`, duplicate dispatcher ids, duplicate channel ids, and
duplicate channel provider refs within one dispatcher — every one of these is
a wrong type or a missing/duplicate required field. It does not reject a
retired shape by name (an old top-level `codex` block, inline
`dispatchers[].runtime`, and so on load as an ordinary tolerated unknown key;
see [state-config-and-files.md](state-config-and-files.md)), and it does not
silently migrate old shapes into the current one.

Off Windows the config file must be mode `0600`. Any other mode is a loud load
failure that names the offending mode; the file is never repaired in place.

Channel providers may self-report an opaque `identity` for display/status. Core
stores the string but never interprets provider config fields such as a Feishu
app id.

Source:

- `/packages/dreamux/src/config/config.ts`
- `/packages/dreamux/src/config/load.ts`
- `/packages/dreamux/src/plugin/loader.ts`
- `/packages/dreamux/src/agent-runtime/external-provider.ts`
- `/packages/dreamux/src/channel/external-channel-provider.ts`

### Channel Provider Id As A Server-Name Segment

A channel provider's registration id is model-facing: `createChannelMcpDelegate`
names that provider's MCP server `channel-<provider>` and its MCP identity
`dreamux-channel-<provider>` (Claude Code renders that hyphenated name as-is;
Codex renders its tools underscore-joined, `channel_<provider>__…`). Naming is
total for builtin providers because `BUILTIN_PROVIDER_ID_PATTERN`
(`/^[a-z][a-z0-9-]*$/`, `registry/provider-ref.ts`) already constrains every
builtin id to a valid server-name segment on both engines. For `npm:`
providers the shared loader seeds `descriptor.id` from the raw ref (for
example `npm:pkg#export`), which no engine has been shown to accept as a name
segment, and `descriptor.id` is also the config-facing registry key, so there
is deliberately no sanitizer and no id change today — no external channel
provider exists to observe the failure against. This is a reserved, unsettled
name shape, not a bug: the first external channel provider author is who
settles it, and `channel/external-channel-provider.ts`'s doc comment carries
the same note at the source the author will actually read. `channels[].id`
(the dispatcher-local channel binding, distinct from the provider's own
registration id) is unaffected and keeps its existing meaning.

Source:

- `/packages/dreamux/src/registry/provider-ref.ts`
- `/packages/dreamux/src/channel/catalog.ts`
- `/packages/dreamux/src/channel/external-channel-provider.ts`
- `/packages/dreamux/src/service/channel-service/mcp-delegate.ts`

### Runtime Create Context

Core launches every agent through `AgentRuntimeProvider.createRuntime(context)`.
The context is neutral and immutable — prior session identity reaches `start`
only through it:

- `identity.runtimeId` plus `identity.sessionId`, the provider's own prior
  session id or `null`; the runtime publishes each new session id back through
  its leased state sink;
- provider-parsed `config`;
- launcher-supplied `cwd`;
- `systemPrompt` with optional `replace` and `append` forms;
- exactly the MCP server descriptors core selected for this role — already
  fully resolved, so an empty array means "no MCP servers";
- effective `skillSources`, composed by core from required role roots and any
  authorized custom roots;
- `disabledFeatures`, the neutral feature names to disable;
- `events`, the synchronous, non-throwing stream of native activities, selected
  results, and session-title observations; Core rejects stale generations at
  this boundary, before routing observations to the Agent's consumers;
- neutral logger, path, state, and environment injection seams.

Core should not call provider-specific factories, classes, or package imports
directly. The package-boundary guard rejects provider implementation imports and
provider-specific factory calls from core source.

The built-in packages construct their native process/client/session directly.
Both Codex's and Claude's named provider factories take no options (Codex's
former restart-backoff options were removed when degraded recovery moved to
Core `RuntimeGeneration`). These removed overrides had no repository supplier;
outside embedding usage is unknown; embedding callers cannot supply these
removed overrides.
Claude session and RPC diagnostic inputs accept an optional `DreamuxLogger`
object through `logger`, rather than a positional `log` callback.
Core still supplies only the neutral context above. Native protocol callbacks,
leased event/state sinks, and actual deterministic test seams are distinct
from the removed construction overrides.

Source:

- `/packages/dreamux-types/src/agent-runtime.ts`
- `/packages/dreamux/src/service/dispatcher-service/agent.ts`
- `/packages/dreamux/src/service/agent/factory.ts`
- `/packages/dreamux/tests/package-boundary-guards.test.ts`

### Native session titles

The neutral runtime event `session.title.changed` carries a `title`.
Codex emits it for its own thread's usable `thread/name/updated` notification;
the native method and `threadName` field stay inside the provider package.
Claude does not emit this update. This integration listens to existing title
changes; it does not create titles or request another model summary.
Dreamux's private app-server has no automatic title producer; a client must
write a name through that instance for this notification to arrive.

Core accepts the observation through the generation-scoped `events` sink.
AgentService publishes it on its own event emitter, and the owning Team listens
to its leader. The listener synchronously queues an ordinary `intent` patch in
the Team's record owner. An already accepted title may commit after revocation;
later accepted titles enter the same FIFO queue afterward. Events arriving from
a revoked generation are dropped before reaching the Agent. Other Agent roles
have no Team-title consumer. No title is stored in the Agent identity, and the
title update does not rewrite the leader's existing identity intent.
A failed Team write retains the committed topic and is logged without stopping
the native runtime. Title delivery has no persistence acknowledgment; the
separate identity state sink retains its durable, fatal-on-failure contract.

Source: `/packages/dreamux-types/src/agent-runtime.ts`,
`/packages/agent-runtime/codex/src/runtime.ts`,
`/packages/dreamux/src/service/agent/runtime-generation.ts`,
`/packages/dreamux/src/service/agent/service.ts`,
`/packages/dreamux/src/service/team/service.ts`.

### System Prompt

`systemPrompt` is the single provider-facing prompt surface. It carries two
canonical forms:

- `replace`: full role instructions for runtimes that replace their native base
  prompt;
- `append`: ordered focused role-guidance fragments added on top of the native
  base prompt. Fragment order is significant.

An adapter selects at most one form: `replace` when present and supported;
otherwise `append` when present; otherwise, when only an unsupported `replace`
is present, prompt customization is left unchanged. Replacement support is an
adapter implementation fact, not an `AgentRuntimeCapabilities` field or an
MCP-discoverable feature.

Dispatcher launches supply both forms as alternate representations of the same
role guidance, so a replace-native runtime must not also inject the dispatcher
append text. Codex maps `replace` to `baseInstructions`, which means the
dispatcher replacement prompt must itself carry the non-coding parts of Codex's
model-selected base prompt that would otherwise be lost: personality and tone,
simple terminal-request handling, planning-tool guidance, review-answer shape,
progress updates, unexpected-local-change and destructive-command cautions, and
concise final-answer behavior — while leaving code-editing and frontend
guidance out of the Dispatcher role. The comparison source when refreshing it is
the current Codex model catalog entry (`models-manager/models.json`, the
selected model's `base_instructions` / `model_messages`), not an older
per-version prompt markdown file. Append-native runtimes keep their native base
prompt, so their dispatcher append guidance stays a short role delta.

Identity guidance is append-only and additive rather than an alternate
representation. Every TeamLeader receives one default fragment identifying it as
the TeamLeader for that Team; TeamLeader, TeamMate, and team-member identity
guidance is rendered from the persisted `TeamMateIdentity.identity_prompt` and
re-supplied as `systemPrompt.append` fragments on every launch that rebuilds the
create context — initial create/spawn, close/reopen, process restart, Team
rebuild, and runtime resume.

Prompt policy stays outside the generic `AgentService` runtime container.
`TeamService` supplies the TeamLeader default and identity fragments; owned
operations may supply host-private fragments through their collection creation
options, which is how Dynamic Workflow injects its workflow-role contract
without widening the public Agent Runtime ABI. `TeammateCollection` is the
single TeamMate/member entity-construction boundary: it composes
operation-owned fragments first and the persisted caller-provided identity
fragment second, then supplies the ordered result. `outputSchema` remains a
separate neutral turn field, not prompt text.

At the final launch boundary, `AgentRuntimeGeneration.resolveLaunch` reads the
selected runtime's current `agents[].developerInstructions`. Non-empty text is
appended after the role, operation, plugin, and identity instructions. When a
Dispatcher supplies both `replace` and `append`, these are alternatives: the
text is added once at the end of each existing form and the provider applies
only one form. An append-only role stays append-only. The launch code creates
a fresh prompt value, so restart/resume uses updated configuration without
mutating earlier contexts or accumulating copies. Empty or absent instructions
leave the prompt unchanged. This is host-owned launch composition, not a
provider option or a persisted agent-identity field. Source:
`/packages/dreamux/src/service/agent/runtime-generation.ts`.

Adapters apply the selected append form natively. Claude Code folds append
fragments into `--append-system-prompt` before the resident session is created,
wrapping each fragment in its own `<system-reminder>` block. Codex renders each
fragment inside its own `<developer-reminder>` block and supplies the joined
result as `developerInstructions` on both `thread/start` and `thread/resume`.
Both escape XML text content inside each wrapper so one
fragment cannot create or modify sibling blocks.

Plugins add text and skill roots through launch drafts: the Dispatcher's
`launch` hook, a Team's `leaderLaunch` hook, and the Dispatcher's
`teammateLaunch` hook (fired once per ordinary TeamMate construction,
Dispatcher-spawned or Team-scoped). Draft
instructions follow the built-in prompt in both Dispatcher forms (`replace`
joined, `append` as extra fragments) and precede the TeamLeader's or TeamMate's
identity fragment; draft skill roots follow the built-in ones, fenced against
them. The composition is owned by
[plugins](plugins.md#launch-draft-composition).

Dreamux-owned turns that are not channel messages use plain text input; the
provider receives no `CompletionEnvelope`, no source discriminator, and no
rendering instruction.

Source:

- `/packages/dreamux-types/src/agent-runtime.ts`
- `/packages/dreamux/src/service/dispatcher-service/base-prompt.ts`
- `/packages/dreamux/src/service/dispatcher-service/agent.ts`
- `/packages/dreamux/src/service/team/leader.ts`
- `/packages/dreamux/src/service/agent/index.ts`
- `/packages/agent-runtime/codex/src/runtime.ts`
- `/packages/agent-runtime/codex/src/system-prompt.ts`
- `/packages/agent-runtime/claude-code/src/provider.ts`
- `/packages/agent-runtime/claude-code/src/args.ts`

### Bundled Skills And Injection

Dreamux ships bundled skills under `/packages/dreamux/skills/`. What each skill
is for is owned by [bundled Dreamux skills](dispatcher-skill.md); this page owns
the role gate and how a root reaches an engine.

Current role gate, by root rather than by skill:

- Dispatcher roles receive `skills/dispatcher/` (holding `dispatcher-workflow`
  and `dreamux-maintenance`) plus the shared root.
- TeamLeader roles receive `skills/team-leader/` (holding `teamwork`) plus
  the shared root.
- Both roles therefore receive the shared `dynamic-workflow` root; ordinary
  TeamMate and team-member roles receive no bundled Dreamux skill.

Core emits those role roots, never per-skill selector paths, so root scanning
cannot expose a sibling role's skills.

The admin creation surface may add runtime-neutral custom roots for a TeamMate,
team member, or TeamLeader. Core persists only those additions on the agent
identity and recomposes them on every launch, and TeamLeader launch always
prepends both required bundled roots ahead of the persisted additions.
Normalization canonicalizes each custom root to an existing readable absolute
realpath, collapses duplicate roots, and rejects a root whose direct-child skill
name collides with another root's. For TeamLeader creation, required-source
normalization includes both the role-specific and shared roots, reserving the
bundled `teamwork` and `dynamic-workflow` names so custom roots cannot shadow
either required skill. This capability is not part of MCP tool schemas or
model-facing runtime discovery.

Plugin launch drafts may also add roots, for the Dispatcher and the TeamLeader
only. They are appended after the bundled (and, for a TeamLeader, identity)
roots and pass the same normalization with those roots as required sources, so
a plugin root cannot shadow a bundled skill; a tap whose roots fail the fence
contributes nothing.

Runtime packages own engine-specific application:

- Codex dedupes the supplied roots and calls `skills/extraRoots/set` after
  initialize and before thread start/resume.
- Claude Code materializes a runtime-owned add-dir root containing a
  `.claude/skills/<name>` entry per skill under each supplied root, then passes
  that materialized root through `--add-dir`. The root is keyed by the set of
  source roots, so one set of roots always maps to one directory; its manifest
  records the child skill inventory found under each root, and a start whose
  inventory differs from the manifest (an in-place upgrade that renamed a
  bundled skill, a custom root that changed) rebuilds the view and swaps it
  into the same path. Publication is serialized per adapter root within the
  process; after waiting, a publisher reuses a valid same-inventory view.
  An occupied-directory error while publishing, including Windows `EPERM`,
  permits reuse only if the winner validates against that publisher's expected manifest. This is
  neither interprocess coordination nor transactional freshness across source
  changes and readers. A source root that cannot be read fails the start with
  an error naming the source and its path.

`dreamux onboard` and dispatcher startup do not install bundled skills into a
workspace. They are package-shipped runtime injection sources only.

Source:

- `/packages/dreamux/src/platform/paths.ts`
- `/packages/dreamux/src/agent-runtime/skill-sources.ts`
- `/packages/dreamux/src/service/dispatcher-service/agent.ts`
- `/packages/dreamux/src/service/agent/store.ts`
- `/packages/dreamux/src/service/team/commands.ts`
- `/packages/dreamux/src/service/team/leader.ts`
- `/packages/dreamux/src/service/agent/index.ts`
- `/packages/agent-runtime/codex/src/skill-roots.ts`
- `/packages/agent-runtime/claude-code/src/args.ts`
- `/packages/agent-runtime/claude-code/src/runtime.ts`

### Disabled Runtime Features

The create context carries a required neutral
`disabledFeatures: readonly string[]`. Core emits only neutral feature-group
names; each runtime maps the names it understands and ignores the rest.

Current names:

- `userInterrupt`, emitted for every agent at the shared `AgentServiceFactory.create()`
  construction boundary. It disables the model-facing "ask the user a question"
  tool, which in a channel-only environment would wedge a turn waiting for an
  out-of-band answer. Claude Code maps it to the `AskUserQuestion` disallowed
  tool; Codex needs no code because its `request_user_input` tool exists only
  behind the `experimental_request_user_input` config feature, which Dreamux's
  authored launch config never sets. The guarantee is at the
  Dreamux-authored-args level on both runtimes: operator `extra_args` is a raw
  passthrough escape hatch Dreamux does not police, so an operator who
  deliberately re-enables the tool owns that choice. The gap is symmetric, not
  Codex-specific.
- `cron`, emitted only for dispatcher and TeamLeader launches, matching the
  roles that receive Dreamux's cron MCP. Claude Code maps it to native cron tool
  disallow args; Codex ignores it because Dreamux cron is an MCP descriptor, not
  a Codex-native feature.

Claude Code merges all requested features' tools into a single
`--disallowedTools` flag.

Source:

- `/packages/dreamux-types/src/agent-runtime.ts`
- `/packages/dreamux/src/agent-runtime/host-context.ts`
- `/packages/dreamux/src/service/dispatcher-service/agent.ts`
- `/packages/dreamux/src/service/team/leader.ts`
- `/packages/dreamux/src/service/agent/runtime-generation.ts`
- `/packages/agent-runtime/claude-code/src/args.ts`

### Regression Trap: background origin is not completion ownership

A Claude background task can start a native follow-up with no submitted command,
then receive explicit requests midway through that turn. The command lifecycle
that admits those requests determines the result's submitted group; the original
trigger and the result's single user-message UUID do not describe that whole
group. Filtering all task-notification results drops valid steered answers.

Native result/activity handling must work without a submission. No submitted
group means no request settlement, not a process failure. A merely queued request
must not be settled by a prior background result through a sole-pending fallback.
Normal completed lifecycle frames may precede their shared result, so they do not
erase its started group. Core continues routing shared completion tokens to the
recipients captured on each submitted request.

Source: `/packages/agent-runtime/claude-code/src/rpc.ts`,
`/packages/agent-runtime/claude-code/src/runtime.ts`,
`/packages/dreamux/src/service/completion-router/index.ts`.

### Regression Trap: a native state is not a user capability

Claude reports cancelled after native API and setup failures. Treating that
word as an operator cancellation hid errors, even though the Claude provider has
no user cancellation entry point. Do not invent a product action or its compatibility
machinery from a protocol label. The current failure and settlement rules are
defined in [Claude Code settlement](#claude-code-stream-json-settlement).

### Logical Turn And Admission

The runtime object is the provider-owned authority for native submission and
termination; Dreamux core never reconstructs runtime activity from callbacks or
native identifiers.

- One accepted input returns one `RuntimeSubmission` handle whose settlement
  resolves to a provider-owned immutable `RuntimeCompletion` created at the real
  native result boundary; one real native result settles every submission it
  covers. A submission that only states news may instead answer `appended`: the
  provider put the text into the live session as context and started no work, so
  nothing settles and no turn answers it.
- A submission carries an optional `trigger` stating why its turn exists, in
  Core's vocabulary rather than any provider's. `user` is the only value allowed
  to interrupt work already in progress; `scheduled`, `completion`, `agent-task`
  and `system` exist so a runtime can deliver news without cancelling a running
  response. A provider with no such concept ignores the value, and an omitted
  trigger keeps the pre-existing ordinary-turn behaviour.
- Each provider says the trigger in its own published vocabulary rather than
  acting on a shared meaning. Codex delivers a non-`user` trigger as
  `thread/inject_items` while its thread is busy and as a started turn while it
  is idle, and states the trigger on a started turn as `turn/start`'s
  `turnTrigger` — codex's own optional source classification, which reaches only
  the turn's `x-codex-turn-metadata` payload and changes no delivery behaviour.
  Claude Code never changes delivery by trigger (it reads every submission
  mid-turn and aborts nothing) but states it on the envelope: `user` sends
  `origin: { kind: "human" }`, the CLI's documented kind for what a person
  typed, and every other trigger sends `isSynthetic` with no `origin`, the
  CLI's documented shape for text the user did not write. `client_composed` is
  deliberately not sent: the CLI documents it as skipping the whole turn-start
  attachment pass, not merely mention expansion.
  Neither value is a Dreamux invention: both come from the CLI's published SDK
  type for a streamed user message.
- A provider fold or steer into the active logical turn settles with the exact
  same completion object; a queued input settles with a distinct completion in
  native order.
- Result observation does not wait for complete input association. Each admitted
  input resolves its provider-selected value; late inputs answering an already
  observed result use that same C.
- The required `AgentRuntimeCreateContext.events` sink publishes each selected
  normal/failed native terminal once as `turn.result`, synchronously in
  terminal-finalization order. Its `completion` is the same immutable object used
  by answered submissions. Generation-revoked events drop and the sink never
  throws or applies backpressure. Results and display activities share this live
  event stream while retaining their distinct meanings; durable `state` stays
  separate.
- Interrupted ends do not publish new native results. Bound Codex interruptions
  retain the selected completed/failed value (including null/partial output and
  codec failure); Claude retains stopped. Transport/connection failure settles
  accepted inputs without a selected answer, without fabricating native terminals
  or ambiguous-input replies. A selected Codex C remains the late positive
  admission's answer after failure or stop.
- Hosts and providers implement the required event sink together. Integrations
  using the former `activity`/`results` fields must migrate; there is no optional
  observer fallback. Tests assert delivered results, object identity, and actual
  native order, rather than treating successful loading as conformity.
- Core owns the source-deduplication reservation, not the provider: the seam
  carries only text, so a provider has no source identity to deduplicate with,
  and one Dispatcher-wide `AdmissionLedger` reserves `[entity, source id]`
  before the runtime is called. Concurrent use
  of one reserved source shares the same admission result.
- A source commits after acceptance or ambiguous post-admission failure. It is
  released on every other outcome — `failed`, `stopped`, `skipped`, or a throw
  before the provider seam — so a genuine retry still works.
- Core's one ledger — Dispatcher-wide so it outlives an entity service object
  that is deleted and rematerialized on reopen or retire — bounds committed
  source ids with a FIFO window (`ADMISSION_SOURCE_WINDOW`); pending
  reservations remain separate single-flight state and are never evicted before
  native admission resolves.
- `RuntimeAdmission.failed` is reserved for provider-proven pre-admission
  failure. `ambiguous` means the native boundary may have been crossed and
  therefore cannot be retried automatically.
- `stop()` fences new input synchronously, initiates provider teardown before
  waiting on startup, restart, or submission work that teardown is expected to
  reject, and does not resolve until every already-started input admission has
  settled and can no longer return a newly accepted Turn.
- **Core `RuntimeGeneration` is the sole owner of degraded-runtime recovery.**
  When a resident native child or transport dies unexpectedly, every provider
  (`codex`, `claude-code`, `antigravity`, `pi`, `unagent`) marks its generation `degraded`
  synchronously, tears down its dead resources, and does **not** respawn a
  replacement process inside the same `AgentRuntime` instance. `AgentRuntimeStateStore`
  records the degraded flag synchronously on the active lease (sticky until the
  lease advances, so an earlier `ready` persistence callback cannot clear it).
  On the next submission — including a `wake: false` completion delivery to an
  already-live-but-degraded entity, while dormant entities with no live runtime
  remain untouched — `RuntimeGeneration.ensureStarted({ wake })` single-flights
  retirement of the degraded runtime (throwing `RuntimeTerminationUnproven`
  without double-spawning if teardown cannot prove termination, while keeping
  the handle retained for `stopForHost()` retries) and launches a fresh
  generation through `startFromRecord()` with current config, skills, MCP
  leases, and exact `session_id` resume. A synchronous `stopGeneration` counter
  aborts in-flight recovery if `stopRuntime()` races retirement or runtime
  construction.

Codex keeps app-server turn correlation inside its package. Claude Code keeps
command UUIDs inside its stream-json adapter. Neither identifier is Dreamux
service state or a Core settlement key. The cold activity read may expose an
opaque native turn ID as observation metadata under the usability requirement;
Core passes it through without interpreting it or relating it to submissions.

Source:

- `/packages/dreamux-types/src/agent-runtime.ts`
- `/packages/agent-runtime/codex/src/turn-manager.ts`
- `/packages/agent-runtime/codex/src/runtime.ts`
- `/packages/agent-runtime/claude-code/src/runtime-activity.ts`
- `/packages/agent-runtime/claude-code/src/rpc.ts`
- `/packages/agent-runtime/claude-code/src/runtime.ts`

### Codex reasoning effort

The Codex provider applies the submission rule in
[the product catalog](../product/README.md#codex-reasoning-effort).
`CodexReasoningEffort` owns the keyword: the word-boundary match, the hint it
returns beside the effort, and the metadata lookup behind both. Codex has no
reminder channel — `UserInput` is text, images, audio, skills and mentions — so
the hint can only travel as another text item. No item type Dreamux renders as
activity covers user input, so the added item never reaches a card.

It reads model metadata through `model/list`, including hidden entries and
pagination. It selects a known actual effort, excluding Ultra and
non-reasoning modes, and rejects an unresolvable maximum before submitting
input. It never scans conversation history.

Fresh runtimes retain the ordinary effort returned by `thread/start`, using the
model default when unset. A resumed runtime reads effective configuration via
`config/read` because native persisted metadata can contain the last temporary
high effort. It passes that configured effort, or the resumed model default,
on ordinary submissions. The provider keeps only in-memory effort values;
there is no new state file or recovery ledger.

Preparation runs inside the existing admission ordering, before `turn/start`.
Metadata failure is a proven pre-admission failure. Native submission errors
remain ambiguous. Busy input does not wait for completion and no per-turn
escalation state exists. A marked submission travels as two text items in one
`turn/start`: the submission as assembled, then the hint. The provider never
rewrites submission text and never touches thread instructions.

Source: `/packages/agent-runtime/codex/src/reasoning-effort.ts`,
`/packages/agent-runtime/codex/src/turn-manager.ts`,
`/packages/agent-runtime/codex/src/runtime.ts`.

### Turn Interruption

`AgentRuntime.interrupt()` ends the turn a runtime is running right now and
leaves the runtime alive. It is not a stop: the native session, its model
context, and the process all survive, so the agent answers the next submission
without a restart.

The outcome is `interrupted` or `idle`, and the provider decides which — it is
the only party that knows whether a native turn is open, so Core never
re-derives that from turn records. `idle` means there was nothing to interrupt.
A provider that cannot reach its runtime rejects rather than reporting `idle`,
because "nothing was running" and "the request failed" are different answers to
the caller.

Interrupting never starts a dormant runtime. Core's runtime owner interrupts
only a runtime this process already holds and answers `idle` otherwise, so a
`/stop` cannot resurrect an agent that had already gone quiet.

Each provider maps the neutral call to its own protocol:

- **Claude Code** writes a stream-json `control_request` with
  `subtype: "interrupt"`, the same outbound control channel Remote Control
  already uses, and resolves on the matching `control_response`. The ask is the
  resident session's fact, not any one request's, and it reaches whatever the
  session is doing — including a turn this host never submitted, which #384's
  resident model makes ordinary. A live session is therefore never answered
  `idle`; `idle` means no session, which is the only form of "nothing is
  running" the wire actually reports.

  The interrupt applies to whatever is in the CLI's pipeline when it is
  processed. A running command is interrupted and the commands queued behind it
  still run; with nothing running, the interrupt waits and aborts the next
  command to start; with an empty pipeline it evaporates. Cancelling the queue
  as well is available — the CLI honours `cancel_queued` under the
  `interrupt_cancel_queued_v1` capability — and deliberately not used, because a
  `/stop` ends the turn the conversation is watching and the messages someone
  already sent are not that turn.

  What ends the interrupted work is the artifact the CLI leaves behind: a
  `result` with `subtype: "error_during_execution"`, `is_error: true`, no result
  text, and the interrupted command's own `user_message_uuid`. It is told apart
  from a genuine failure by its own `terminal_reason` — `aborted_streaming` or
  `aborted_tools`, the two abort reasons in the Agent SDK's documented set,
  distinct from `model_error` and every other failure reason. The provider reads
  that rather than remembering it asked, so one request's result can never
  consume another's attribution. Under this dispatcher's unattended posture
  (`--dangerously-skip-permissions`, with unexpected `can_use_tool` callbacks
  rejected fail-fast as errors rather than denied with `interrupt`), the only
  cause is our own request.
  The requests the artifact names settle `stopped`: they were answered, but with
  nothing said.

  The `control_response` is a receipt, not an outcome. It reports that the
  request was accepted and, under `interrupt_receipt_v1`, snapshots what was
  pending; it arrives before the interrupted turn's result and says nothing
  about whether anything stopped. When the resident session has active work
  (a host request, a consumed turn, main-session `nativeTurnActive` background
  activity, or an interrupted `result` observed during the ask), the receipt
  still reports `interrupted`, so a turn that finishes in the gap is reported
  `interrupted`. When the resident pipeline is completely idle (`!hasActiveWork()`
  before and during the ask and no interrupted `result` arrives), a no-op
  `control_response(success)` clears `interruptRequested` and maps to
  `{ status: 'idle' }` so Core's idle launch-refresh cancellation fallback can
  close an open turn surface cleanly.

  The CLI also writes `[Request interrupted by user]` itself, as a text block
  on a `user` envelope. Those blocks are not displayed, so the provider reports
  a text-free `turn.interrupted` activity ahead of the end, and the display
  layer puts that sentence on the card. That line, not the card's end status,
  is what an interrupt owes the operator.

- **Codex** sends `turn/interrupt` with `{ threadId, turnId }` and gets an empty
  response. The method is part of the app-server v2 surface at the declared
  minimum `0.137.0`, so this added no version requirement. An accepted interrupt
  is not a terminal of its own: codex answers it with an ordinary
  `turn/completed` whose only mark is `turn.status: "interrupted"`, with
  `error: null` and no items (measured against codex-cli 0.153.4; `status` is
  required on the wire from `0.137.0`). The provider therefore reads that status
  rather than inferring the interrupt from having asked for one, and reports the
  same `turn.interrupted` activity ahead of the end it reports.

  The end reads the same status. An interrupted turn ends `interrupted` on both
  runtimes, which is what the card shows: a Feishu COT renders `turn.ended`
  verbatim, mapping `completed` to `RUN_FINISHED status: done` and `interrupted`
  to `status: interrupted`. The operator first ruled the end status did not
  matter and codex kept its own `completed`; after testing an alpha he ruled
  that both runtimes must read interrupted, and they now match.

  What still differs is the submission settlement, and it is not a card fact: an
  interrupted Claude Code request settles `stopped`, delivering nothing, while a
  codex turn settles with the completion codex reports over the items it
  produced before the interrupt. Nobody has asked for those to agree.

Source:

- `/packages/dreamux-types/src/agent-runtime.ts`
- `/packages/agent-runtime/claude-code/src/rpc.ts`
- `/packages/agent-runtime/claude-code/src/control-rpc.ts`
- `/packages/agent-runtime/codex/src/turn-manager.ts`
- `/packages/dreamux/src/service/agent/runtime-generation.ts`

### Claude Code Stream-Json Settlement

One resident session accepts every input through the same submit path. RPC owns
one table of unanswered requests, keyed by commandUuid; every submission writes
to stdin immediately on admission. Requests are registered before writing so
early native evidence cannot outrun registration. The runtime owns process
continuity and durable state; it has no second request registry, initial/steer
branch or enclosing execution-window promise.

command_lifecycle admission is assumed always supported — there is no runtime
capability check and no version gate against the CLI. Admission resolves on a
successful write callback or positive native evidence. A proven failure before
writing is failed admission; an unconfirmed write is ambiguous and must not be
retried automatically. A request that was registered but never written is not
a state this RPC can be in: closing the session (stop or a transport failure)
always finds every outstanding request already written, so every admission it
produces on close is ambiguous, never a clean stopped/failed.

At each native result, RPC associates and settles the requests it answers:

- Commands observed as started participate until the applicable result. Normal
  completed lifecycle frames may precede or follow the result and do not gate
  the next input. The consumed set also tracks native internal commands, so a
  queued cancellation can be distinguished from consumed work being cancelled.
- An exactly matching submitted user_message_uuid is additional positive
  evidence, including no-start compatibility. A foreign or absent UUID never
  vetoes consumed requests, and origin is never a routing filter.
- An empty group stays empty. A merely queued request is not answered by an
  earlier background result.

RPC removes answered requests before callbacks, creates one immutable completion
using the pinned session/structured-output contract, publishes it through the
leased native-result observer when supplied, and settles those requests with the
same object. Core owns report eligibility and captured recipients and folds on
completion identity. A result with no related request creates no request settlement,
but still publishes the selected normal/failed native result and display activity,
and leaves the process alive. Only ordinary Core members subscribe to the native
result; managed TeamLeader replies remain request-scoped.

Native cancelled is not proof of a user stop; it also follows hard failures.
The Claude provider has no user cancellation entry point. Consumed commands retain
their result membership through cancelled so that either native ordering preserves
the actual result. An unconsumed cancelled request fails with its named protocol
state, as do refusal/discard. There is no aggregate window drainage. Explicit
runtime stop settles outstanding requests, fences late activity and converges
pending admissions. Actual transport loss fails outstanding requests and
retains its cause through cleanup, including admission racing with that cleanup.

Text aggregation belongs to the resident stream. Each result consumes its text.
Cancelling consumed work clears canceled text so a later empty answer cannot
inherit it; cancelling an unconsumed queued request does not clear current text.
Every native error result reports a failed end, even when text and input UUID
are absent. No broad interrupt-artifact guard may discard it: an error subtype
or is_error: true establishes failure, including API errors carried in the
success arm. Native errors, API error text and terminal_reason supply diagnostic
details. A setup error can omit both started and UUID evidence; its failed end
retains the details, but a later named cancelled request fails with its protocol
state. The adapter does not guess that an unbound result belongs to that request.

No host-side per-turn inactivity timer is armed for pending requests or
background work; pending requests wait until a native result/rejection arrives,
the child exits, or explicit `interrupt()`/`stop()` is called.

Custom ClaudeCodeSession factories implement submit returning RuntimeAdmission,
with settlement owned by the session. The spec supplies sessionId and optional
outputSchemaEnabled; the exit callback carries its Error. Protocol result
callbacks retain command_lifecycle for observation; the result event itself
carries the result envelope's own uuid and outcome only, not the commandUuids
it answered — no production consumer reads that attribution, only the result's
own reported end. The public interrupted variant remains available for
independently established interruption; cancelled alone no longer emits that
boundary. Direct ClaudeCodeStreamRpc
consumers also use submit, fail and stop; its options require sessionId.
Protocol callbacks alone do not
settle requests. This is a breaking Claude extension-seam change; the neutral
runtime ABI is unchanged.

Evidence boundary: live CLI 2.1.231/2.1.263 captures show fold/queue and both
completed/result orders. Observed task-notification folds omit both result UUID
echo fields despite answering explicit requests. The installed 2.1.263 schema
marks command_lifecycle as internal; the public SDK reference does not define
that contract. No-start fixtures are compatibility coverage, not an observation
of that build. A fresh real 2.1.263 CLI probe against a controlled local API
confirmed success/is_error: true/api_error followed by cancelled, with no cancel
request sent. External queued cancellation is not a current Dreamux user
capability. Exceptional tool-result ordering and cancellation interleavings
retain evidence gaps; deterministic coverage is not a universal ordering guarantee.

Source:

- `/packages/agent-runtime/claude-code/src/rpc.ts`
- `/packages/agent-runtime/claude-code/src/runtime-activity.ts`
- `/packages/agent-runtime/claude-code/src/runtime.ts`
- `/packages/agent-runtime/claude-code/src/supervisor.ts`
- `/packages/agent-runtime/claude-code/src/types.ts`
- `/packages/agent-runtime/claude-code/tests/rpc.test.ts`
- `/packages/agent-runtime/claude-code/tests/session.test.ts`

### Claude Code Stream-Json Envelopes On The Display Line

`ClaudeActivityLine` carries three conversational stdout envelopes:
`assistant`, whose text blocks are the model's words and
whose `tool_use` blocks are its tool calls; `user`, whose `tool_result`
blocks are what those tools returned, correlated to the call by `tool_use_id`;
and the `system` envelope with subtype `compact_boundary`, which becomes the
`context.compacted` activity described below.
A `user` envelope on stdout is the CLI's own, never the operator's: stdin input
is not echoed back (Dreamux does not pass `--replay-user-messages`), so a text
block there is context the CLI injected into its conversation — observed on
2.1.259, the `Skill` tool's result is only `Launching skill: <name>` and the
whole SKILL.md body follows as a separate `user` line with no field marking it
as injected. None of that text is displayed. A subagent's envelopes are not
displayed at all: every `assistant` and `user` line a subagent produces names
the spawning `Agent` call in `parent_tool_use_id` (main-agent lines carry
`null`), and the display projection drops the whole envelope — its text, its
tool calls, and their results. The main agent's own `Agent` call and its result
are the main agent's and stay. Observed on 2.1.272, a background subagent's text
arrives without `--forward-subagent-text`, which the documentation says it
needs. Partial `stream_event` envelopes supply only reasoning increments and
their native message/block lifecycle; ordinary text deltas remain undisplayed.
Every other stdout line — `init`, `command_lifecycle`, control traffic,
every other `system` notice, `rate_limit_event` — is excluded from Core display
activity.
RPC still uses protocol events for lifecycle, session setup and control handling,
and exposes its Claude-specific observation callback. Core displays the operator's
own input through `teammate.input`, not through this line.

Source:

- `/packages/agent-runtime/claude-code/src/types.ts`
- `/packages/agent-runtime/claude-code/src/runtime-activity.ts`
- `/packages/agent-runtime/claude-code/src/tool-display.ts`
- `/packages/agent-runtime/codex/src/tool-display.ts`
- `/packages/agent-runtime/claude-code/tests/runtime-activity.test.ts`

History: the 2026-09-03 ruling 「所有的 user 消息都隐藏即可」 in
[split-streaming-display-from-pushback](/.agents/tasks/architecture/split-streaming-display-from-pushback/requirement.md);
the 2026-09-16 ruling 「在 Provider 这层，Subagent 的 Activity 完全不需要上报」 in
[hide-claude-subagent-activity](/.agents/tasks/channel/hide-claude-subagent-activity/requirement.md);
the wire evidence and the deferred divergences (Remote Control response field
names, unconsumed `system` subtypes) are frozen in
[claude-code-stream-json-protocol](/.agents/research/claude-code-stream-json-protocol.md).

Provider-native history formats, session discovery, cursor envelopes, and typed
errors stay inside each runtime package's own `src/activity/`. Both built-ins
reuse `/packages/dreamux-utils/src/activity-scan.ts` for provider-neutral
file opening, digests, bounded scan accounting, exact positional reads, and path containment;
duplicating those security and determinism primitives in each provider is not an
accepted boundary. The shared opener checks regular-file identity and canonical
root containment while keeping the returned handle open for its caller. Providers
supply their own static error messages and retain native session-evidence decoding
and discovered-file identity checks. That module owns mechanism only and no record shape.
`/packages/dreamux/src/service/agent/activity.ts` still validates
each returned page's shape — record count against what was requested, and
record/cursor field types — but imposes no byte/char/cursor-length magnitude
cap of its own; a provider's own bounds are the only bound on what it returns.

### Codex Portable Output Schema

Dreamux core passes the neutral `outputSchema` of the runtime create context
unchanged; it is bound once to the runtime session and no submission carries
or changes it.
`@excitedjs/agent-runtime-codex` privately compiles it for Codex strict
structured output; no Codex branch, retry loop, or schema validator exists in
core.

The accepted portable vocabulary is intentionally narrow:

- one non-null closed root object;
- nested closed object schemas and arrays with exactly one `items` schema;
- `object`, `array`, `string`, `number`, `integer`, `boolean`, and `null`;
- exactly `[T, "null"]` for nullable values, with no other unions;
- `description`, primitive-value `enum`, and numeric `minimum` / `maximum`.

Every object property is required on the Codex wire schema. An originally
optional non-nullable property gains `null` in its wire type (and enum when
present). The private restoration plan recursively removes only those optional
`null` placeholders. Required nullable fields remain present as `null`.

Compilation validates and clones the input. Open objects, schema-valued
`additionalProperties`, optional-nullable properties, tuples, missing or
ambiguous types, non-null unions, references/composition/conditionals,
unsupported bounds, unknown keywords, and other unsupported shapes return
`UnsupportedAgentRuntimeFeatureError` with `feature: "outputSchema"` when the
provider creates the runtime, before any `turn/start`. Errors include the
schema path; constraints are never silently dropped.

The provider compiles the schema once into one private codec per runtime, and
every `turn/start` on that runtime sends the same wire schema.

Restoration runs once at native terminal observation, including turns without
host submissions. A successful restoration replaces the turn's final assistant
JSON text with the neutral restored JSON, used as the completion's resultText.
A parse or shape failure selects one failed C with no assistant text. All answered
submissions consume that same selected value.

Codex publishes observed normal/failed results immediately in callback order.
It has no membership-based publication gate, terminal queue or representative
input. The native admissions in flight at observation retain C until their
acknowledgements retire. Late positive acknowledgements consume C even after
failure or stop; ambiguous acknowledgements expose no submission. Accepted inputs
without an observed answer retain failed/stopped settlement. This separates result
facts from input association rather than erasing completed work at teardown.

Each collector owns and unregisters exactly one Codex notification handler. It
stays subscribed across every native turn on its thread — normal completion
and turn failure never close it on their own — until explicit disposal:
`TurnManager.stop()` disposes it on teardown, and an unscoped protocol failure
(an `error` notification carrying no `turnId`) disposes it internally right
after reporting the failure. An abandoned collector therefore cannot buffer a
later turn or accumulate handlers on the resident Codex client.

Source:

- `/packages/agent-runtime/codex/src/output-schema-codec.ts`
- `/packages/agent-runtime/codex/src/events.ts`
- `/packages/agent-runtime/codex/src/rpc.ts`
- `/packages/agent-runtime/codex/src/turn-manager.ts`
- `/packages/agent-runtime/codex/src/runtime.ts`

### Native Turn Usage Activity

Usage is provider-local native data, emitted as a dedicated `token.usage`
activity once per native turn immediately before the native terminal's
`turn.ended`, after a `turn.interrupted` marker when present. The runtime never
assembles usage prose; a display layer renders the structured counters
itself. There is no Core/Channel computation, query, transcript read,
persistent ledger, or completion-text mutation. Generic teardown does not
emit another usage activity.

- The payload carries `inputTokens`/`outputTokens` — the native runtime's
  cumulative session totals — plus optional context
  `{usedTokens, windowTokens}`, optional paired cumulative prompt-cache
  counters `cache?: {cachedTokens, cacheBaseTokens}`, and optional paired
  cumulative output-generation counters `speed?: {outputTokens, generationMs}`.
  Paired counters include only requests that reported the corresponding
  telemetry (`cacheBaseTokens` counts input only for cache-reporting requests;
  `speed.outputTokens` counts output only for requests with positive
  `generationMs`). Values pass through verbatim; the runtime differences
  nothing and keeps no history. A consumer derives a turn delta by differencing
  consecutive snapshots for the same agent.
- Codex's collector forwards matching-thread `thread/tokenUsage/updated`.
  TurnManager replaces one latest snapshot, consumes it at the turn's
  terminal, and clears it both there and on a collector/thread change.
  Input/output come from `total.inputTokens` and `total.outputTokens`; cached
  input and reasoning output are already included. When `total.cachedInputTokens`
  is present and `total.inputTokens > 0`, Codex also populates
  `cache: {cachedTokens, cacheBaseTokens: total.inputTokens}` (and omits `speed`
  because app-server reports no generation duration). Context is included only
  when `last.totalTokens` and a _positive_ `modelContextWindow` are both
  present; otherwise the activity carries `context: null` and a display layer
  renders `n/a` — the historical line — rather than a used count that would
  be indistinguishable from a runtime that structurally lacks a window.
- Claude's stream parser sums the current result's `modelUsage` entries:
  input includes `inputTokens`, `cacheReadInputTokens` and
  `cacheCreationInputTokens`; output is `outputTokens`. Models reporting
  `cacheReadInputTokens` also populate paired `cache` counters against those
  models' total input (omitting `speed`, which has no native decode duration).
  These are native
  resident-query cumulative values, not per-turn `result.usage` and not totals
  guaranteed across process restarts. Context used is the latest main
  assistant's `message.usage` input plus cache-read/cache-creation input,
  excluding output and sub-agent envelopes; the native envelope gives no
  window, so `windowTokens` is `null`. Result consumption and consumed
  cancellation clear that per-turn context. Native result and
  interrupted-result callbacks carry the measurements before settlement; an
  interrupted callback's outcome remains optional for custom session
  factories that supply no usage.

Missing cumulative metrics omit the activity; missing context alone produces
`context: null`. The activity is live-only: the cold activity reader never
replays it, and a dropped snapshot is not reconstructed. The Feishu CoT layer
renders the presentation in the
[product catalog](../product/README.md#observing-agents); other consumers can
read the counters without parsing prose.

**Regression trap:** cumulative snapshots are replaced, never added to
previous snapshots and never differenced inside a runtime. Adding or
subtracting double-counts usage; reconstructing missing process history would
also violate this feature's native-data-only scope.

Source: `/packages/agent-runtime/codex/src/events.ts`,
`/packages/agent-runtime/codex/src/turn-manager.ts`,
`/packages/agent-runtime/claude-code/src/stream.ts`,
`/packages/agent-runtime/claude-code/src/runtime-activity.ts`,
`/packages/agent-runtime/claude-code/src/rpc.ts`.
Task: [standalone-token-usage-activity](/.agents/tasks/architecture/standalone-token-usage-activity/README.md).

### Activity Reads And Scheduling

Activity crosses the seam in two forms only, and neither is a liveness signal:
the provider pushes `RuntimeActivity` values through the events sink Core leased
it, and `readRecentActivity` answers a bounded cold read of a session's recent
tail. The cold read never materializes an entity or starts a runtime, so a
closed teammate stays readable, and it is required to produce records for a turn
that is still in progress.

The Claude reader selects its conversation leaf using only conversation
participants when building the `parents` set. Attachments, queue operations,
and other non-participant tail records must not disqualify the newest message:
counting them as children previously left an active session with no selected
leaf and an empty activity page. The separate `byId` map still indexes every
UUID-bearing entry, including non-participants, so a participant whose parent
passes through an attachment retains its ancestry. UUID-less tail entries do
not become leaves. This keeps selection and parent tracing distinct without
exposing native control records as activity. Source:
`/packages/agent-runtime/claude-code/src/activity/reader.ts`;
regression coverage: `/packages/agent-runtime/claude-code/tests/activity-reader.test.ts`.

Cold activity pages optionally expose `transcriptPath`, the canonical current
session file already verified by the provider. Core maps its absence to null in
`last.transcript_path`. Claude supplies its opened JSONL; Codex supplies the tail
rollout (possibly `.jsonl.zst`), not all ancestor lineage files that contributed
records. Only successful reads carry paths. No home fallback, persistence or
error contract is added.

Cold records optionally carry native `turnId`, projected as `turn_id`. Codex
uses native task_started/turn_started and turn_context IDs, clears matching
completion/abort context and isolates each scan window/lineage segment. Tool
completion retains the original call's ID. Unknown context yields no ID. Claude
user UUIDs can be folded into one native result; conditional turn_duration
checkpoints may aggregate multiple deferred turns. Neither proves native turn
identity or a single end boundary, so Claude emits no turnId. No synthetic role,
turn grouping or settlement is inferred from timestamps or prompt records.

`RuntimeActivity` (this section) and `AgentActivityRecord` (the cold-read
member of `readRecentActivity`'s page, projected into Core's own `last`-read
response shape, `AgentEntityActivityRecord`, by
`/packages/dreamux/src/service/agent/activity.ts` — nothing here is written to
disk; an agent's on-disk state is `identity.json` only) stay two contracts, not
one split into a live and a cold view of the same shape. No code anywhere in
the repo projects one into the other today. Operator ruling, 2026-09-24 (R32):
these are two mechanisms with different origins (rollout-file replay vs. RPC
push), so forcing them into one would likely mean writing a pile of glue code;
a shape-only unification is fine only if it is pure deletion, with nothing
added. Unifying them here would not meet that bar: it would either enrich the
minimal cold contract with live-only detail a rollout/session replay cannot
honestly reconstruct (an addition, not a deletion) or drop live richness to
match the cold shape (a capability loss nobody asked for). Both contracts stay
as they are; see
[R32 in the code-organization-refactor rulings](/.agents/tasks/architecture/code-organization-refactor/rulings.md).

`RuntimeActivity` carries **no submission**. A provider folds any number of
Dreamux submissions into one native turn, so an activity cannot honestly name
the submission that caused it, and inventing one made a display pick an
arbitrary member — and, when no member could be picked, drop the fact entirely.
The agent is the subject, and it is known before any submission binds. The union
has seven members: `assistant.message`, `assistant.reasoning`, `tool.call`, `token.usage`,
`context.compacted`, `turn.interrupted`, and `turn.ended` — the runtime stopped
producing, with a completed, failed or interrupted status and its own reason
text when it has one. `token.usage`, `context.compacted`, and
`turn.interrupted` are not conversation content and carry no display text: the
display layer owns the line it shows for each.

- `assistant.reasoning` carries append-only `text`, native `partIndex`, and
  `streaming`/`completed` status. Completion closes one part, not the whole turn.
  Codex selects one carrier per native item (first nonempty delta, otherwise
  completed summary before content) and preserves its native indices. Claude
  observes `stream_event` with partial messages enabled; its API message ID
  and native block index correlate increments with singleton completed
  envelopes. A snapshot without partial context uses its native envelope UUID
  and content-array position. Completed snapshots fill parts that did not
  stream; streamed parts are not replayed. The ordinary assistant message
  contract remains completed-block text. No signatures or encrypted values
  enter this activity, and the cold reader does not emit it.
- `token.usage` carries the turn's cumulative counters (see
  [Native Turn Usage Activity](#native-turn-usage-activity)).
- `context.compacted` says the runtime compacted its context — Claude Code on
  its `system`/`compact_boundary` envelope, Codex on the completion of its
  `contextCompaction` item. The summary is not carried: Claude Code puts it on
  the wire as a synthetic `user` envelope whose content is one string (dropped
  with every other `user` text), Codex never emits it (its `contextCompaction`
  item carries only an id, and codex-core records the compaction output into
  history without an event). The Feishu CoT shows it as `COMPACTED SESSION`.
- `turn.interrupted` is a display marker, not a terminal: a native turn stopped
  at an interrupt request (see [Turn Interruption](#turn-interruption)). It precedes that
  terminal's `token.usage` and its `turn.ended` `interrupted`, with which it is
  always paired. A teardown end reports `turn.ended` `interrupted` without it.
  The Feishu CoT shows it as `[Request interrupted by user]`.

Every member except `turn.ended` carries `occurredAt` and `id`, one shared
base shape. `id` is the provider's own id for the object the activity reports,
taken whole — no prefix, suffix, counter, or composition:

| Activity                          | Claude Code                          | Codex                        |
| --------------------------------- | ------------------------------------ | ---------------------------- |
| `assistant.message`               | the assistant line's `uuid`          | agent message item id        |
| `assistant.reasoning` | API message id; envelope UUID without partial context | reasoning item id |
| `tool.call` (start and result)    | `tool_use.id`                        | tool item id (its `call_id`) |
| `context.compacted`               | the `compact_boundary` line's `uuid` | compaction item id           |
| `token.usage`, `turn.interrupted` | the `result` line's own `uuid`       | `turnId`                     |

So an id is not unique per activity: a call's start and result share one, and
so do one turn's usage and interrupt marker. Reasoning increments share their
item/message id and distinguish native parts with `partIndex`, never by
concatenating an invented provider id. A consumer that needs one
identity per row derives it from the kind (and a call's status) together with
the id; the Feishu CoT does exactly that. `tool.call` has no separate call id.
`turn.ended` has no id, because teardown and Core's own end for an input no
runtime accepted have no native source. Claude Code's `result` id is the
envelope's `uuid`, not `user_message_uuid`, which names an inbound message. A
Claude Code line without a `uuid` reports no text or compaction activity, the
rule a `tool_use` block without an id already follows; the Agent SDK types the
member as required and every observed line carries one. An assistant line has
always carried one content block, so one line is one text id. Operator ruling,
2026-09-18: 「不不不不不,这个ID让飞书来自己造更恶心.但是它拼接成自增ID也很恶心.最好的
做法是直接用原生 Provider 生成的 ID，比如 toolcall 就用 toolcall ID。」

A Channel receives this same type. `teammate.activity` carries
`RuntimeActivity` with text and JSON payloads redacted by Core, except reasoning
append fragments, which pass unchanged (operator, 2026-10-22: "chunk 先不脱敏了，麻烦").
Nothing is reshaped; there is no second, channel-shaped activity type (operator,
2026-09-18: 「这两个类型可以合并吗？」, then 「合并成一份」). See
[the channel domain](/.agents/domains/channel.md#dispatcher-scoped-core-events).

Operator ruling on what a compaction shows, 2026-09-04: 「我不要正文，正文太长了，
只显示压缩发生了即可。claude code 的网页上只显示了 Compacted session，我只需要这一
行字即可。」 The same day the operator ruled the carrier: 「我觉得没必要给他单独加一个新的
activity 类型，你直接在 provider 里，多推一个 assistant message，内容就这一行。」 That
carrier ruling is superseded. On 2026-09-18, after `token.usage` left the message
event: 「上一个pr已经给usage 从 message 事件里拆出来了，我感觉compact 也可以拆出来。」 and
「interrupted 也一并拆了」; offered either deriving the interrupt line from
`turn.ended` or a kind of its own that keeps today's trigger set and position,
the operator answered 「B 独立 activity 类型」. The uppercase label is specified by
[strengthen-dispatch-and-compaction-text](/.agents/tasks/mcp/strengthen-dispatch-and-compaction-text/requirement.md);
the carriers, the native ids, and the single type by
[standalone-compaction-activity](/.agents/tasks/architecture/standalone-compaction-activity/requirement.md).

The sink is generation-fenced, synchronous, display-only and fail-open — a write from a
revoked generation is dropped, and a throwing consumer never affects
settlement. That guard is Core's (`createConversationProjection`'s `guarded`
wrapper); the sink never throws, and a provider calls it bare.

A `tool.call` carries, beside the tool's name and its classified `action`,
three display facts the runtime owns because only it knows its tool
vocabulary: `summary`, the one line its own UI labels the call with,
`invocation`, the call in the caller's own notation, and `items`, what the
call is about, one entry each. `items` holds only what the provider's
protocol already carries as structured members — today Claude Code's
`file_path` and `notebook_path` inputs, Codex's `fileChange.changes[].path`
and the `path` of a parsed `read` command action — and is empty for
everything else; no provider recovers an item from a label or an output by
parsing (ruling: 「两边自己去按照自己的协议，把能拆分出来的 file item 拆出来，
拆不出来的就不管了」). The member is named for the list, not for files, so a
runtime whose protocol names other discrete things for a call lists those
(ruling: 「那我推荐你给改成 items，不要固定叫 files，限制了其他用法」). Each
provider derives them in one module, `src/tool-display.ts`, the only place in that runtime that knows a
built-in tool's field names. Claude Code reads the input schemas
`@anthropic-ai/claude-agent-sdk` declares in `sdk-tools.d.ts`: a `Bash` call
is its `description`, else the command's first line, with the `command` as
invocation; file tools are their path; searches their pattern or query;
`Agent` its description with the prompt as invocation; `Skill` its name.
Codex follows the TUI's own exec, patch and web-search cells: a uniformly
parsed command is the files it read, the paths it listed, or `query in
path`, otherwise the display command's first line.
`/packages/agent-runtime/codex/src/tool-display.ts` decodes shell-word quoting
and unwraps recognized Bash/Zsh/Sh and PowerShell launchers for display.
Unrecognized or undecodable commands, including Windows drive-path text that
fails Codex's quoting round-trip check, keep their original spelling. The full
display command is the invocation; raw arguments stay unchanged.
A patch is its paths with the diffs codex prepared as invocation;
a `webSearch` item, which carries no tool name and was dropped before, is a
`web_search` row. Codex projects that item's native `query` and `action` together
as its arguments, preserving every search query and open/find parameter; this
uses the existing argument seam and does not change native item pairing. Null
or absent query/action fields are omitted; when neither is present, arguments
remain null.
Anything outside those tables — every MCP tool — reports
`null` for descriptive facts and an empty item list, and displays as its name.
Core redacts summaries, items, arguments, invocations, results, and errors;
only reasoning append fragments are exempt from that policy. See
[Channel projection](channel.md).

A normal native turn ends at its provider-native terminal: Claude Code `result`
or Codex `turn/completed`. A resident Claude session can answer several inputs
in sequence and reports one end per result. Native cancelled alone supplies no
separate display terminal; it may precede or follow the failure result. Where a
turn ends with no native terminal at all — a stop, a protocol loss, a rejected
run — the provider reports one end from that teardown without asking whether a
turn was open: codex from `TurnManager.stop()` and from the first protocol
failure, Claude Code from `stop()` and from the fence, each for a live child
only, and from an unexpected resident-child exit before any stop. The gate is the native session's
existence, not a display fact: Core stops a runtime whose start failed before it
revokes the generation, so a teardown end reported with no child would close the
card ahead of Core's own failed end carrying the start error. A state write that
fails after the native session is up (Claude Code's `session` and `ready`
writes, codex's `markReady`) is the one failure past that gate: the state
fence's own teardown reports an interrupted end ahead of Core's failed one, a
double fault with no gate added for it. What the push-back line still owed never
said whether the provider was working, and the provider keeps no display-side
answer of its own either (operator ruling, 2026-09-03: 「cot 相关的部分，在
provider 应该是完全无状态的」, recorded in the
[split-streaming-display-from-pushback
requirement](/.agents/tasks/architecture/split-streaming-display-from-pushback/requirement.md)).

A native turn no Dreamux submission ever bound is not an exception: its items
display, and so does its end. Withholding it was tried and removed — a card
belongs to no turn (`feishu-cot-conversation-cards` rules 1 and 8: one anchor
and at most one open card, and a native-ended fact closes an open card, never
opens one, and is ignored when none is open), so an end has nothing to name and
a runtime has nothing to decide. The same rule is why a provider holds no
at-most-once state: a teardown end after a turn already reported its own
terminal reaches a consumer with nothing open, which ignores it. The only
deduplication is the native stream's own — the codex collector reports each
turn's terminal once (`rememberTerminal`), and one Claude Code `result` is one
end.

The sink is optional because its absence must not break a provider, but the
consequence is real and is not a Core fallback: a provider that never emits
`turn.ended` leaves a presentation whose only terminal is that fact — the Feishu
COT card — open forever. Core does not derive one from settlement, because
settlement is per submission and a native turn is not. Core emits its own
`turn.ended` only for an input **no runtime ever accepted**, where no provider
could ever report one. A provider that wants its work presented live must emit
the terminal itself.

All five runtime providers (`codex`, `claude-code`, `pi`, `unagent`, and
`antigravity` across `acp`, `stream-json`, and `tmux`) follow one uniform
`turn.ended` failure-parity contract (see
[fix-feishu-cot-error-termination](/.agents/tasks/channel/fix-feishu-cot-error-termination/README.md)):

- **Deliberate stop or lease revocation** (`stop()`, lease-fence teardown, or
  explicit `interrupt()`) emits `turn.ended` with `status: 'interrupted'` once
  startup has completed.
- **Unexpected runtime failure** (child crash or socket/transport EOF) emits
  `turn.ended` with `status: 'failed'` and the error message as `reason`, once
  — never `interrupted` and never duplicated by a subsequent `stop()`.
- **Incomplete startup rollback** (any failure, exit, stop, or state-publish
  fence error before `start()` finishes durable `ready` publication) emits no
  `turn.ended`, leaving the open card for Core's `projectFailedEnd` carrying
  the real startup error.
- **Provider-specific protocol failures**: Codex treats `turn/completed` with
  `turn.status === 'failed'` as failed even when `turn.error` is null and
  retains teardown failure reasons across late `turn/start` ACK races; Claude
  Code emits `turn.ended('failed', reason)` when a sole admitted command is
  `refused`, `discarded`, or unconsumed-`cancelled` while no other request,
  consumed turn, or active main-session native turn (excluding subagent
  `parent_tool_use_id` lines) remains, and preserves `result` error text
  without leaking prior `lastAssistantText`.

Scheduling asks no question either. A due cron fire is submitted immediately
through its owner's ordinary admission gate; whether the runtime folds that
input into a turn already running or starts a new one is the runtime's own
decision, made where it is already made. There is no defer window and no
scheduler-owned race.

Stopping is a fence plus a convergence, not a wait for quiet. Core's own stop
paths converge what was already admitted — drain admissions, wait out ordinary
mutations, select retained input values and join started reports — so an accepted turn states
its facts while the subscriptions carrying them are still attached. Team
dissolve is a stop-and-reclaim built on exactly that, never a drain: it refuses
new work rather than queueing it.

Source:

- `/packages/dreamux-types/src/agent-runtime.ts`
- `/packages/dreamux/src/service/agent/activity.ts`
- `/packages/dreamux/src/service/scheduler/index.ts`
- `/packages/dreamux/src/service/agent/service.ts`
- `/packages/dreamux/src/service/team/service.ts`
- `/packages/agent-runtime/codex/src/runtime.ts`
- `/packages/agent-runtime/claude-code/src/runtime.ts`

## Antigravity External Provider

`@excitedjs/agent-runtime-antigravity` is an external provider loaded through
`npm:@excitedjs/agent-runtime-antigravity`; it is not a builtin plugin and Core
has no Antigravity branch. Its `transport` config selects `tmux` (the default)
or `acp`. The tmux adapter owns a private tmux server running the native agy
TUI; the ACP adapter directly supervises one resident agy ACP v1 child through
the official SDK. Neither transport falls back to the other. The provider uses
the operator-authenticated agy installation and implements no login, OAuth,
account pool, or rotation.

The provider publishes agy's native conversation UUID as Core's opaque session
id and exact-resumes that conversation. ACP publishes fresh ids during start;
the default TUI can create a conversation lazily, so tmux publishes a fresh id
on first input before reporting admission. Both modes use agy's default agent.
Core-selected skills, MCP descriptors, and append-only role instructions are
materialized additively in provider cache or passed through ACP session setup
(ACP opts Core-supplied MCP server names into eager tool loading via
`_meta.antigravity.eagerMcpServers` on `session/new` and `session/load` without
setting `forceAllToolsEager`, keeping Dreamux roles independent of `agy`
1.5.26+'s shared lazy MCP schema cache while leaving user-configured external
MCP servers untouched; skills-only launches including ACP share
`<cacheDir>/antigravity/skills/<key>` through `@excitedjs/dreamux-utils`'s
`materializeSkillAddDir` in `'copy'` mode with manifest v3 SHA-256 tree digests
because `agy` rejects symlinks escaping active workspace roots, while
per-runtime MCP/rules launches copy skills into `native-customizations/` via
`copySkillDirectories`); no custom-agent profile or user skill-directory write
exists.
Native `disabledTools` is not applied. Full native transcripts under
`~/.gemini/antigravity-cli/brain/<conversation>/` supply bounded cold activity
reads for both transports and live input/completion evidence for `tmux`. The
`acp` transport does **not** read or poll live transcripts: it settles turns
purely from ACP v1 wire events (`session/update` and `session/prompt`
responses). Under `agy 1.5.27`, concurrent prompts hand off via an early
`end_turn` on the earlier RPC and settle together on the final `PromptResponse`,
so `AcpRuntime` settles written prompts as a wire wave while isolating
unwritten prompts, settling confirmed non-`end_turn` stop reasons immediately
without wiping a still-open prompt's accumulated answer or tool boundaries,
closing sole-admitted `RequestError` turns with `turn.ended('failed')` (no
`turn.result`), and clearing pre-tool narration on first observation of any
`toolCallId` regardless of name or initial status. Like `codex`, `unagent`, and
`pi`, neither Antigravity ACP nor `claude-code` enforces a host-side per-turn
inactivity timeout or reaps silent turns. ACP tool, compaction, and
interrupted-turn activities require native ids, and cumulative `token.usage`
remains omitted because agy reports per-turn counters rather than session
totals. For streamed `agent_thought_chunk` and `agent_message_chunk` updates
where agy structurally omits `messageId`, `AcpActivity` allocates monotonic
process-local live display block ids solely for live display grouping (never
persisted or used by cold reads), and `acp/tool-display.ts` maps Antigravity's
built-in and MCP tools plus plain-text tool results. When a create context
carries `outputSchema`, `provider.ts` validates root `"type": "object"` (failing
loudly with `UnsupportedAgentRuntimeFeatureError('outputSchema')` otherwise),
materializes additive `.agents/` skills, MCP config, and role rules via
`--add-dir`, and runs `StreamJsonRuntime` over resident
`agy --input-format stream-json --output-format stream-json --json-schema`
without altering `config.transport`.

Source:

- `/packages/agent-runtime/antigravity/src/provider.ts`
- `/packages/agent-runtime/antigravity/src/native-customizations.ts`
- `/packages/agent-runtime/antigravity/src/tmux/runtime.ts`
- `/packages/agent-runtime/antigravity/src/acp/runtime.ts`
- `/packages/agent-runtime/antigravity/src/acp/activity.ts`
- `/packages/agent-runtime/antigravity/src/acp/tool-display.ts`
- `/packages/agent-runtime/antigravity/src/stream-json/protocol.ts`
- `/packages/agent-runtime/antigravity/src/stream-json/runtime.ts`
- `/packages/agent-runtime/antigravity/src/transcript/reader.ts`

## Pi External Provider

`@excitedjs/agent-runtime-pi` is an external provider loaded through
`npm:@excitedjs/agent-runtime-pi`; it is not a builtin plugin and Core has no
Pi branch. Each agent runs one supervised resident `pi --mode rpc` subprocess
(`@earendil-works/pi-coding-agent >= 1.1.0`) communicating over strict LF-only
JSONL framing on stdin/stdout. The provider depends only on
`@excitedjs/dreamux-types` and `@excitedjs/dreamux-utils` (zero third-party
dependencies) and uses the operator's authenticated Pi installation
(`~/.pi/agent` or `PI_CODING_AGENT_DIR`) without implementing login or OAuth.

Core-selected customizations are applied additively per launch without mutating
the workspace or `~/.pi/agent/`: MCP servers are registered with
`exposure: 'direct'` under the `dreamux-` server namespace (`dreamux-<name>`)
by a bundled static extension (`-e`) reading `DREAMUX_PI_MCP_SERVERS` from
child environment so lease tokens never touch disk and Core servers do not
collide with ambient `mcp.json`; skills pass via repeatable `--skill <path>`;
and `systemPrompt.append` passes as XML-escaped `<system-reminder>` blocks via
`--append-system-prompt`. Neutral `outputSchema` passes via
`DREAMUX_PI_OUTPUT_SCHEMA` child env to the same bundled extension, which
registers Pi's official terminating-tool pattern (`dreamux_structured_output`
with `constrainedSampling: { type: 'json_schema', strict: 'prefer' }` and
`terminate: true`, wrapping non-object root schemas in `{ value }` while
hoisting `$defs`/`definitions` and unwrapping on execution); turns that end
without a successful `dreamux_structured_output` call settle `failed`.
`extra_args` stays verbatim passthrough (matching `codex` and `claude-code`),
while ephemeral startups that return a null `sessionFile` are rejected loudly.

Exact resume locates the persisted Pi v3 JSONL session file following Pi's
session-dir precedence (`--session-dir` > `PI_CODING_AGENT_SESSION_DIR` >
`<cwd>/.pi/settings.json` > `<agentDir>/settings.json` >
`<agentDir>/sessions/<encoded-cwd>`) and passes its exact file path via
`--session` so Pi never prompts interactively across projects. Prompt admission
writes serialize through admission ACK; `interrupt()` clears pending Pi queues
first (settling removed Dreamux queued submissions as `stopped` from
`clear_queue` confirmation) and then sends `abort` while gating new
submissions. Live `token.usage` seeds from `get_session_stats` at startup (including
`cacheRead`/`cacheWrite`, applied synchronously inside the RPC response
callback before parsing trailing chunk lines) and accumulates `message_end`
(assistant and `toolResult`), `compaction_end`, and standalone `entry_appended`
(`usage`, `branch_summary`, and extension `compaction`; note Pi 1.11.0
`navigateTree({ summarize: true })` `branch_summary` usage is restored via
startup `get_session_stats` when not pushed over RPC) counters, emitting
`cache` when cache activity is present and pairing assistant `usage.output` with
positive native `AssistantMessage.durationMs` into `speed` (ignoring
`ToolResultMessage.durationMs` and untimed seeded output); cold
`readRecentActivity` walks Pi's active v3 tree branch with bounded
tail windows and branch-anchored cursors.

Source:

- `/packages/agent-runtime/pi/src/provider.ts`
- `/packages/agent-runtime/pi/src/runtime.ts`
- `/packages/agent-runtime/pi/src/rpc.ts`
- `/packages/agent-runtime/pi/src/activity-live.ts`
- `/packages/agent-runtime/pi/src/activity-reader.ts`
- `/packages/agent-runtime/pi/src/paths.ts`
- `/packages/agent-runtime/pi/src/mcp-extension.ts`

## unAgent Built-in Provider

`@excitedjs/agent-runtime-unagent` is a built-in provider. The host registry
(`/packages/dreamux/src/registry/builtins.ts`) maps the `unagent` plugin to
that package with export `createUnagentPlugin` and includes
`builtin:unagent` in `ALWAYS_LOADED_PLUGIN_REFS`, so it loads whether or not
`plugins[]` lists it; `@excitedjs/dreamux` depends on the package via
`workspace:*`. The bare `npm:@excitedjs/agent-runtime-unagent` ref still
loads the same package-root default factory. Each agent runs one supervised
headless `unagent-daemon` subprocess listening on a volatile Unix-domain socket
(allocated from `paths.runtimeSocketDirs()` within the `sun_path` budget, or a
Windows named pipe) speaking unAgent's newline-framed JSON-RPC 2.0 protocol
over O(N) chunked line framing. The provider depends only on
`@excitedjs/dreamux-types` and `@excitedjs/dreamux-utils` (zero third-party
dependencies) and reads operator settings and sessions under `$UNAGENT_HOME` /
`~/.unAgent` (normalizing `data_dir`, `settings`, `profile`, and `UNAGENT_HOME`
identically across spawn and cold reads) without mutating `settings.toml`.

Host customizations (`systemPrompt`, Core-injected `mcpServers` namespaced as
`dreamux-<name>`, and Core `skillSources` forwarded as `skillDirs`) are sent
ephemerally on `session.create` and re-supplied on `session.resume` using
unAgent's additive `session.options` capability
(shipped in `@unagent/cli@0.1.6+`, [unagent-dev/unagent#3](https://github.com/unagent-dev/unagent/pull/3)); daemons
in setup mode or lacking `session.options` when host options are present fail
loudly at startup. `outputSchema` is supported when the daemon advertises the
`turn.outputSchema` capability (unAgent daemon >= 0.2.2): the schema is sent
on `session.create`/`session.resume`, and the AJV-validated value returns on
`turn/completed.outcome.output`, serialized canonically as the completion
result text. A daemon without the capability fails loudly with
`UnsupportedAgentRuntimeFeatureError` (`feature: "outputSchema"`). Private
reasoning (`session.reasoning`
and `model/message.message.reasoning`) is never forwarded as progress or final
response text. The provider emits only COMPLETED `model/message` assistant
messages as `assistant.message` activities, with per-instance process-local
display block ids (`unagent-<instance>-msg-*`, and fallback
`unagent-<instance>-compact-*` when `turnId` is absent) because upstream
`AssistantMessage` carries no native message id (matching `PiLiveActivity`'s
`pi-<instance>-{msg,turn,compact}-*` and Antigravity `AcpActivity`'s fallback
`acp-<instance>-{reasoning,message}-*` so multiple runtime generations in one
process never reuse live display ids); `session.delta` is intentionally ignored to
avoid emitting a snapshot per cumulative delta and flooding card consumers
until Dreamux defines a neutral streaming-text contract. Submissions settle
strictly on `turn/completed`, never on `turn.submit` admission or tool calls.
A `user`/unlabeled trigger is sent with `delivery: "steer"` when the daemon
advertises `turn.steer`/`session.steer` (scheduled/completion/agent-task/
system triggers use `followUp`), and `turn/steered` input ids are folded into
the active turn so the steered submission shares the single
`turn/completed` settlement; older daemons fall back to plain submit. The
`approval_mode` config (`"allow-all"` default, plus `"read-only"` and
`"ask"`) and optional launch overrides `provider`/`model` (string choice name
or `{ provider, model }` when `provider` is set; `provider` requires `model`)
and `effort` (`reasoningEffort`) are forwarded under `session.hostControls` on
`session.create`/`session.resume` without mutating `settings.toml`; the default
`allow-all` matches the
unattended yolo posture of Claude Code/Codex, replaces the unAgent
`settings.toml` approval baseline (including `denyTools`), and disables the
OS sandbox. In `read-only`/`ask` modes the adapter still answers unattended
`approval/requested` prompts instead of stalling: the exact unAgent >= 0.2.0
coordination tool names (`subagent`, `start_agent`,
`agent_send`, `agent_close`, `background_tasks`, `background_task_output`,
`background_task_kill`) are auto-allowed (`scope: "once"`) under
`auto_approve_agent_tools` (default `true`; set `false` to deny the set;
the spawned children's shell/file approvals are unaffected), and
`auto_approve_injected_mcp` (default `false`) additionally allows only
Dreamux-injected MCP tools (`dreamux-<name>.*`); all other prompts are denied.
Operator `allowed_read_roots` (tilde/relative paths resolved against cwd,
de-duplicated, at most 32 entries) are merged with the host cache directory
from `context.paths.cacheDir()` — which holds every dispatcher's
`feishu-attachments/` — and forwarded as `allowedReadRoots`. A detached
background task's completion re-injects a `peer`
note that opens a native turn with no Dreamux submission; the provider still
emits that turn as `turn.result` and settles no submission for it. Unattended
`user-input/requested` prompts are cancelled (`unavailable`). Live
`token.usage` seeds from replayed `model/usage` events on `session.resume`
(`afterSeq: 0`) and accumulates live `model/usage` events across the session
(`usage.input` already includes `usage.cached` and is never double-counted),
pairing `usage.cached` with `usage.input` into optional `cache` counters and
pairing `usage.output` with positive `timing.generationMs` (additive optional
field from [unagent-dev/unagent#25](https://github.com/unagent-dev/unagent/pull/25))
into optional `speed` counters. Cold
`readRecentActivity` reads `<dataDir>/sessions/<sessionId>/events.jsonl` via
the shared `@excitedjs/dreamux-utils` `readJsonlTailWindow` scanner with
verified opaque cursors and bounded forward `tool/result` outcome lookup across
cursor boundaries.

Source:

- `/packages/agent-runtime/unagent/src/provider.ts`
- `/packages/agent-runtime/unagent/src/runtime.ts`
- `/packages/agent-runtime/unagent/src/rpc.ts`
- `/packages/agent-runtime/unagent/src/activity-live.ts`
- `/packages/agent-runtime/unagent/src/activity-reader.ts`
- `/packages/agent-runtime/unagent/src/paths.ts`
- `/packages/agent-runtime/unagent/src/config.ts`
- `/packages/agent-runtime/unagent/src/turn-state.ts`
- `/packages/agent-runtime/unagent/src/prompt-responder.ts`
- `/packages/dreamux/src/registry/builtins.ts`

## Invariants

- **The dependency direction is one-way.** A provider package must not depend on
  `@excitedjs/dreamux`, and Core must not import a provider implementation or
  call a provider-specific factory. Both directions are guarded by
  `/packages/dreamux/tests/package-boundary-guards.test.ts`.
- **There is no neutral idle capability.** Nothing in Core asks a runtime
  whether it is busy, and no seam read may be reinterpreted as one.
- **Core is the sole authority for prompt state.** The whole `systemPrompt`
  bundle is reconstructed from durable Dreamux state and re-supplied on every
  runtime-context creation. A provider must never persist it or become its
  authority, so any future append source that cannot be rebuilt from existing
  Dreamux state has to be persisted by Core before it is handed to an adapter.
- **An append fragment is load-bearing input, not decoration.** Dispatcher
  `replace` / `append` are two representations of one guidance and an adapter
  applies at most one; identity guidance has no `replace` twin, so an adapter
  that cannot apply the selected append form must fail loud rather than launch
  the agent without it. Codex's version gate exists for exactly this reason:
  doctor surfaces an unsupported build instead of letting prompt customization
  degrade silently at runtime
  (`/packages/agent-runtime/codex/src/version.ts`).
- **Codex does not persist `developerInstructions` for the life of a thread.**
  `resolveThread` computes the instruction params once and sends them on both
  `thread/start` and `thread/resume`; dropping the resume re-send would silently
  lose every append fragment on reconnect. Treat the re-send as load-bearing
  when evaluating a Codex protocol bump
  (`/packages/agent-runtime/codex/src/runtime.ts`).
- **Provider-native identifiers do not cross the neutral boundary.** They may
  exist inside a provider package, but Core never correlates on them.

History: [Architecture tasks](/.agents/tasks/architecture/README.md) (runtime ownership and display); [MCP tasks](/.agents/tasks/mcp/README.md) (native-result reporting and completion identity).
