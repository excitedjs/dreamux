# Change Log - @excitedjs/dreamux-types

This log was last generated on Tue, 22 Dec 2026 18:15:09 GMT and should not be manually modified.

## 0.15.0
Tue, 22 Dec 2026 18:15:09 GMT

### Minor changes

- Add optional paired session-cumulative cache and speed counters on RuntimeActivity['token.usage'].

### Patches

- Fix Feishu COT error termination and align provider turn.ended failure parity across all runtimes.

## 0.14.0
Sat, 28 Nov 2026 02:21:15 GMT

### Minor changes

- A submission now states why its turn exists as an optional `trigger`. Only `user` may interrupt work in progress; every other value exists so a runtime can deliver news without cutting a running response short. A runtime that ignores the value behaves exactly as before.

### Patches

- Publish the current neutral provider contracts required by the Antigravity alpha runtime.

## 0.13.0
Tue, 27 Oct 2026 13:36:02 GMT

### Minor changes

- Add append-only reasoning activity with native part indices and explicit teammate-message provenance.
- Remove AgentRuntimeProviderCapabilities and provider getCapabilities; configured runtimes own selection metadata. Nonempty Channel tool text is now the complete model-visible result: providers must include actionable facts and reminders. Omitted or empty text exposes the structured value. Text-capable tools must omit outputSchema; schema-plus-text results fail SDK validation after execution. Add optional AgentActivityPage.transcriptPath and per-record native turnId. These facts are provider-owned; absent evidence must stay absent.
- Replace the activity and optional results create-context callbacks with a required events sink for native activities, turn.result, and session.title.changed. External hosts and providers must migrate together; completion identity and synchronous result ordering are preserved.

## 0.12.0
Thu, 15 Oct 2026 10:58:00 GMT

### Minor changes

- Enable scoped owner and peer messaging with ordered native result reports for ordinary members. Centralize Core reporting in AgentService, preserve request-only managed-leader replies, and make result observation optional for host compatibility.

## 0.11.0
Fri, 09 Oct 2026 03:05:18 GMT

### Minor changes

- `SubmitCommand` is exported: the flat submit payload both submit Commands share — display attributes, faithful text, an optional trailing reminder, and an optional `source_id` Core deduplicates on — with no recipient in it. `dispatcher.submit` takes it as is, because it addresses the Dispatcher through the caller context. `TeamSubmitCommand` extends it with a required `team_name` and the optional `intent`, so omitting the Team name no longer type-checks and no longer means the Dispatcher Agent.
- Add the plugin contract: `DreamuxPlugin`, `ContributeHost`, `ServerHost`, the `Dispatcher` and `Team` interfaces plugin hooks receive, `LaunchDraft`, and the `DreamuxPluginApis` declaration-merge map. The package now has one dependency, `tapable`, used by type only for the hook types the contract names.
- Code organization refactor stage 8a, item 2: split RuntimeActivity/NativeActivity/RuntimeToolAction and the AgentActivity* cold-read contract out of agent-runtime.ts into a new activity.ts (both still root-exported, no import-path change for a root consumer). Removed CoreCommandContext/CoreCommandDefinition/CoreCommandRegistry/CoreCommandSource and JsonInvokeResult from the published surface: every consumer of the four Command types was inside @excitedjs/dreamux (now declared locally there), and JsonInvokeResult had zero consumers anywhere. Moved ChannelCommandError/ChannelCommandRetryableErrorCode from the now-deleted command.ts into team.ts, their only consumer (still root-exported). Named TeamSummary's previously-inline 9-member worktree_cleanup union as TeamWorktreeCleanupState. Made AgentRuntimeDiagnosticContext.paths required (the host has always supplied it; this only tightens a type). Nothing persisted changes and no runtime behavior changes.
- Added an optional AgentRuntimeProvider.operatorStateRoot(env) capability, beside diagnostic: a provider that owns a global (non-per-agent-overridden) state directory reports it here instead of the host hard-coding that provider's directory name. Purely additive; a provider that does not implement it is unaffected.
- Code organization refactor stage 2a, item 1: AgentRuntimeCreateContext.activity/.logger, the activity-read context's .logger, ChannelSessionCreateContext.logger/.state_root/.cache_root, and DreamuxLogger.child are now required fields instead of optional ones — Core always supplied them. AgentRuntimeCreateContext.injectEnv and the activity-read context's .injectEnv are deleted; the neutral env-injection seam was always empty in production. Not user-visible.
- Code organization refactor stage 2b, item 1: enable exactOptionalPropertyTypes. ChannelInstance.mcp now types as ChannelSessionMcpCapability | undefined so a Channel provider can construct the field with an explicit undefined value, not only omit it. Non-breaking widening; no runtime change.
- Code organization refactor stage 6b item 2 (R48): removed Team.hooks.created (an AsyncSeriesHook plugins could tap after a newly created Team reached running) from the Team interface, along with the Team doc comment's note about a failing created tap being logged. No plugin in this tree taps it; a plugin author who does loses the hook and must remove the tap to compile against this dreamux-types version.
- Code organization refactor stage 6f, item 2 (R48): added Dispatcher.hooks.teammateLaunch, an append-only launch-draft hook that fires once per ordinary TeamMate Agent construction (Dispatcher-spawned, a Team member, or a Workflow agent), carrying that TeamMate's owning Team id. Additive only; nothing existing changes shape.
- Code organization refactor stage 6f, item 3 (R48): added Dispatcher.hooks.createTeam, an AsyncSeriesWaterfallHook that runs once per non-replay team.create request on the caller's own TeamCreateParams (a new export, TeamCreateCommand without request_id) before the Team is built. Additive only; nothing existing changes shape.
- Code organization refactor stage 6f, item 4 (R50): added ServerHost.stateDir, a plugin's own durable state directory path handed to it at server() time. Additive only; every existing ServerHost field keeps its shape.
- Code organization refactor stage 6f, item 1 (R52): renamed Dispatcher.hooks.beforeLaunch to Dispatcher.hooks.launch and Team.hooks.beforeTeamLeaderLaunch to Team.hooks.leaderLaunch. Pure rename of the plugin hook property names; no behavior, ownership, or firing-site change. A plugin authored against the old names must rename its own tap registrations to compile against this dreamux-types version.
- Code organization refactor stage 7, item 5 (R20): TeamCreateRepoRequest's managed branch drops the optional slug field.
- Revert #408 and restore the previous workspace and Team creation behavior.
- Add text-free, live-only context.compacted and turn.interrupted activities. Replace TeammateActivity with RuntimeActivity in teammate.activity, retaining occurredAt and structured arguments/result/error payloads. Use native provider ids and remove tool.call.callId; ids may be shared across activity kinds and tool statuses. Remove redacted from activities and teammate.input. Rename members of team.state, teammate.state, teammate.input and teammate.activity (including actor scope and roster entries) to camelCase: schemaVersion, occurredAt, teamName, teammateName, leaderName and sourceId.
- Add a neutral, live-only token.usage activity carrying a provider's cumulative session token counters and optional context window usage, replacing the synthetic usage-bearing assistant message.

### Patches

- Clarify that activity size bounds belong to providers while Core checks shapes, record count and recognized errors. Restore compiler-checked neutral runtime, channel, Team and activity contracts.
- Clarify synchronous plugin factory/config validation and case-insensitive duplicate-name detection while retaining original name spelling.
- Document that every TeammateActivity tool.call member is redacted, including invocation and arguments_json.

## 0.10.0
Thu, 10 Sep 2026 04:59:50 GMT

### Minor changes

- Agent Runtime providers now expose a neutral interrupt operation that reports whether an active turn was interrupted or the runtime was idle. Any package implementing AgentRuntime must now implement interrupt().
- Expose the created TeamLeader runtime ID and runtime cwd on the canonical team.create result.
- teammate.input now carries an optional notice naming the producer of an automated push-back, and the tool.call contract states that invocation and arguments_json are published verbatim while every other member keeps Core redaction.
- Consumers of Team create and status results must replace the separate response shapes with the flat lifecycle-oriented TeamSummary contract; team.list rows keep their compact shape.

### Patches

- Allow Channel MCP success results to carry optional model-facing text alongside their structured value.

## 0.9.0
Fri, 04 Sep 2026 10:24:24 GMT

### Minor changes

- BREAKING: Review: Runtime activity producers must provide the required action field on every tool-call activity, using null when no neutral action applies, and Channel consumers may receive the new conversation-display turn event union for dispatcher, team_leader, and team_member roles. No rebuild is needed.
- BREAKING: Review: Agent Runtime providers gain an optional native-turn seam and Channel consumers gain a seventh core event. `AgentRuntimeCreateContext.nativeTurn` is an optional, display-only `AgentRuntimeNativeTurnSink` a provider calls exactly once per runtime-native turn with a `RuntimeNativeTurnEnd`; `ChannelCoreEvent` adds the actor-scoped `TeammateNativeTurnEndedEvent`, which names the owning Dispatcher or TeamLeader and a status, and deliberately carries no logical turn id, submission member set, or presentation identity. A Channel that switches exhaustively over `ChannelCoreEvent['kind']` must handle the new kind; a provider that omits `nativeTurn` keeps working and simply publishes no native-turn end. No rebuild is needed.
- BREAKING: Review: RuntimeActivity and TeammateActivity tool.call now carry three required neutral display facts beside the tool name: summary (the one line the runtime's own UI labels the call with) invocation (the call as a person would write it, such as the shell command line), and items (what the call is about, one entry each, as the runtime's protocol lists them — today the files a read or edit touches; empty otherwise); TeammateInputEvent and TeammateActivity drop their Core-truncation flags (content_truncated, summary_truncated, invocation_truncated, arguments_truncated, result_truncated, reason_truncated), and RuntimeActivity's assistant.message drops its truncated member: Core redacts and never truncates, and a provider is not asked to. RuntimeCompletion's completed branch drops truncated as well: both bundled providers only ever set it to false, and nothing in Core read it. A provider outside this repository must populate the three facts (null when it has no label) and stop setting truncated on assistant messages and completions to compile. No rebuild is needed.
- BREAKING: Review: `TeammateTurnSubmittedEvent` now carries required `source_id: string | null`, returning the submitting caller's own id so that caller can recognize the turn its submission produced. Consumers constructing or exhaustively reading submitted events must handle the field; `null` means the submitter supplied none. It is not a routing key, persistence key, or presentation identity. No rebuild is needed.
- BREAKING: Review: every Agent Runtime and Channel provider must be rewritten against the replaced contracts; there are no compatibility aliases and an old provider fails to load. No rebuild is needed for local state. `AgentRuntimeProvider` now exposes `start`/`submit`/`stop` with provider-owned session identity, mandatory continuous recovery, mandatory session-bound structured output, a leased push state sink, optional live activity, and neutral recent Activity Records; `submit` takes final text only, so no source taxonomy, channel identifier, dedupe policy, or `waitIdle` crosses the seam. `ChannelProvider` replaces `ChannelRoutes` with direct lifecycle plus an `invoke` port and an event source, and adds the caller-scoped Channel MCP composition types. Core binding, `ChannelOrigin`, and every Collaboration Space type are removed, and the canonical Command and Team/TeamMate event envelopes are published here.
- `ChannelCommandError` gains an optional `action` field: when a command fails with a failure whose owning domain knows what the caller should do next, that sentence travels with the code and message. Existing consumers that read only `code` and `message` are unaffected. No config, state, or path shape changed and no rebuild is required.
- BREAKING: Review: every Channel provider must be rewritten against the four-kind Core event catalog, and every Agent Runtime provider against the single activity sink; an old provider fails to compile. No config, state, cache, or path shape changed and no rebuild is needed. Streaming display is keyed on the Agent instead of on a `RuntimeSubmission`. `ChannelCoreEvent` is now `team.state | teammate.state | teammate.input | teammate.activity`: the five turn-scoped kinds (`teammate.turn.submitted`, `teammate.turn.settled`, `teammate.turn.message`, `teammate.turn.tool_call`, `teammate.native_turn.ended`) and `TeammateTurnScope` are deleted, and both new kinds are actor-scoped with no `turn_id`. `teammate.input` is published at the moment of submission and carries the source, caller id, and body; `teammate.activity` nests the runtime's own vocabulary (`assistant.message`, `tool.call`, `turn.ended`). On the runtime seam, `RuntimeActivity` gains `occurredAt` and a `turn.ended` member and no longer names a submission; `RuntimeActivityEvent`, `RuntimeNativeTurnEnd`, `AgentRuntimeNativeTurnSink`, and `AgentRuntimeCreateContext.nativeTurn` are deleted, and `AgentRuntimeActivitySink` takes a `RuntimeActivity` directly. `AgentRuntimeSubmissionInput` stays `{ text }`.

### Patches

- Remove the dead `turn.ts` module (`InboundTurnInput` / `InboundAttachment`). These shapes stopped crossing the Agent Runtime seam when Channel rendering moved into each runtime, and they were deliberately withheld from the package root export, so they had no consumer in any package and no external provider author could name them. Deleting them changes no published type: the root export surface is unchanged, and the root-export guard now asserts the carve-out is gone rather than locking it in place.

## 0.8.0
Tue, 25 Aug 2026 11:45:34 GMT

### Minor changes

- BREAKING: Review: the Agent Runtime contract now settles submissions with provider-owned completion tokens: submit returns a RuntimeSubmission whose settlement resolves to an immutable RuntimeCompletion created at each real native result boundary, folded sends share one completion object, queued sends settle as distinct completions in provider order, stop without an observed final result settles as stopped without a completion, and providers report live assistant/tool activity through the submission's synchronous activity sink. Update every provider to create completion tokens at result boundaries and stop deriving settlement from per-send slots. No rebuild is required because these are provider and public TypeScript contract changes, not persisted Dreamux state migrations.
- Add outputSchema to AgentRuntimeCreateContext for spawn-time structured output, alongside the existing per-turn outputSchema on text turn inputs and the structural unsupported-feature error contract.
- BREAKING: Expand ChannelToolDescriptor with standard MCP title, icon, annotation, and output-schema metadata, and require every provider tool to declare an inputSchema. Existing external Channel providers must add an input schema to each published tool descriptor.
- BREAKING: Review: update every Agent Runtime provider to replace AgentRuntimeIdentity.checkpoint_id with typed checkpoint: AgentRuntimeResumeCheckpoint | null, remove AgentRuntime.getLast(), implement required cold readTranscript queries/pages/typed-reason errors, persist the native transcript_locator with its session checkpoint, and return RuntimeAdmission with stable RuntimeTurn objects. Provider-private Turn IDs, transcript locators, cursor positions, and arbitrary transcript error messages no longer belong in shared results; failed proves pre-admission rejection, ambiguous forbids automatic retry, and stop drains all started admissions. Channel delivery results remain status-only with no Turn lifecycle events. No rebuild is required because these are provider and public TypeScript contract changes, not persisted Dreamux state migrations.

## 0.7.0
Mon, 27 Jul 2026 08:35:50 GMT

### Minor changes

- Add an optional per-target repository to the public Channel ABI: DreamuxManagedRepoRequest (a source path and base_ref) and an optional repo field on ChannelCollaborationTargetEnsureInput. Existing providers stay source- and behavior-compatible.

## 0.6.0
Sun, 26 Jul 2026 02:44:44 GMT

### Minor changes

- Add public Channel core-event DTOs for route and collaboration-space binding transitions.

## 0.5.0
Sun, 19 Jul 2026 03:45:02 GMT

### Minor changes

- Add provider-declared binding fallbacks to ChannelTarget for less-specific route reuse.
- Add provider-neutral strict collaboration routing and live core event capabilities.

## 0.4.0
Wed, 15 Jul 2026 02:54:37 GMT

### Minor changes

- Add collaboration-space provisioning, channel lifecycle contracts, and default workspace/binding controls.
- BREAKING: Remove provider-authored channel MCP descriptor contracts. ChannelProvider.mcpServerDescriptor, ChannelMcpDescriptorContext, ChannelSession.tools, ChannelToolListContext, and InboundDeliveryHooks are removed; channel providers now expose only static tool catalogs plus handlers while Dreamux core owns MCP descriptor rendering and inbound ack/cancellation boundaries. The deferred SubscribeChannelProvider reservation is also removed from the public type package.
- BREAKING: Replace AgentRuntimePathContext.dispatcherDir(id) with cacheDir(), a global rebuildable cache-root seam for provider scratch. Runtime recovery remains in host-owned identity state, while providers keep logsDir() and runtimeSocketDirs() for logs and volatile sockets.
- BREAKING: Change the AgentRuntimeSkillSource.path contract from a single skill directory to a skill root whose direct children are skill directories. Runtime providers must apply or materialize skills from the direct child directories of each source root.

## 0.3.0
Fri, 03 Jul 2026 04:51:35 GMT

### Minor changes

- BREAKING: Refine AgentRuntime lifecycle contracts around turn-owned settlement results, kindless opaque checkpoint ids, instance-scoped state sinks, resume-only capabilities, removal of public submitTurn/injectControlNotice/systemInput projections, required channelInput and plain completionInput text delivery, provider-owned prompt injection, neutral skill sources, and removal of core-only completion envelope/spill-path types from the provider API.
- Allow AgentRuntimeSystemPrompt.append to carry ordered prompt fragments instead of a single append string.
- Allow AgentRuntimeSystemPrompt to carry append-only or replace-only prompt content so TeamMate identity guidance can reuse the neutral runtime prompt surface.

## 0.2.0
Sat, 27 Jun 2026 12:09:24 GMT

### Minor changes

- Add an optional neutral AgentRuntimeCreateContext.disableFeatures string list so Dreamux core can ask runtimes to disable host-level feature groups without naming runtime-specific tools or protocol settings. This is additive for provider authors; runtimes should map only the names they understand and ignore the rest.
- Introduce the declaration-only @excitedjs/dreamux-types package as the provider-authoring contract anchor (issue #209). Emits .d.ts only with no runtime dependencies, and publishes the complete neutral AgentRuntimeProvider/AgentRuntime/AgentRuntimeCreateContext and ChannelProvider contracts so external and built-in runtime/channel packages can be authored against types only.
- Additive provider-authoring contract members for the #209 core-neutrality work: the channel MCP surface (ChannelSession.mcpServerDescriptor / tools / handleTool, ChannelProvider.handleSessionlessTool, ChannelMcpDescriptorContext, ChannelSessionlessToolContext), ChannelProvider.getIdentity for a neutral self-reported channel identity, and the AgentRuntime create-context env-injection + path-context additions. Declaration-only and additive; existing provider authors are unaffected.
- BREAKING: provider diagnostics use one public naming scheme. The shared result type is now `ProviderDiagnosticResult`, with `AgentRuntimeDiagnosticResult` and `ChannelDiagnosticResult` aliases; the previous `*DoctorResult` provider-facing aliases are removed. Add shared provider onboarding prompt types plus channel diagnostic contracts so core can call provider-owned onboard and diagnostic capabilities without importing provider implementations.
- Remove the speculative `list_peers` channel capability (issue #209): the optional `ChannelSession.listPeers?` method and the `ChannelListPeersInput` type are removed from the public channel contract. They were never an owner-designed capability and had no implementation; external channel providers do not need to declare or implement peer enumeration. The rest of the `ChannelSession` contract (`reply` / `react` / `resolveTarget` / `tools` / `handleTool` / `messageBelongsToTarget`) is unchanged.
- Public types-API audit (issue #209). Remove `@types/node` host globals from the public contract: `AgentRuntimeDiagnosticRunner` options + `AgentRuntimeDiagnosticContext.env` now use the package-owned `DreamuxEnvironment` (`Record<string, string | undefined>`) instead of `NodeJS.ProcessEnv`; a guard test forbids `NodeJS.*` / `Buffer` from reappearing. Publish the provider factory contract: `ProviderFactoryContext<TDescriptor>` / `ProviderFactory<TProvider, TDescriptor>` plus kind-specific aliases `AgentRuntimeProviderFactory` / `ChannelProviderFactory`. Narrow descriptors by kind: new `AgentRuntimeProviderDescriptor` / `ChannelProviderDescriptor`, and `AgentRuntimeProvider.descriptor` is now `agentRuntime`-narrowed. `AgentRuntimeProvider.readConfig` may now return `TConfig | Promise<TConfig>` (parity with `ChannelProvider.readConfig`). Root-export surface: the package root aggregates every public type from the source modules so an external provider author can name any shape they depend on (the type-only package gains nothing by hiding a public type behind transitive resolution); a root-export allowlist test pins the surface to that full set, in both directions. Update the stale `channel.ts` header that implied a generic Channel MCP.
- Add the optional AgentRuntime.waitIdle activity hook and the scheduled system-input reason for durable scheduled task injection. The hook is additive and feature-detected; runtimes that omit it are treated as always idle.

### Patches

- Restore the public root type-only surface of @excitedjs/dreamux-types (issue #209 final review). The package root again re-exports `AgentRuntimeDiagnosticContext`, `AgentRuntimeResumeCapability`, `AgentRuntimeResumeCheckpoint`, and `ChannelSender`, so a provider author can import these public type names directly from `@excitedjs/dreamux-types`. Each is a parameter or property type of an interface a provider already implements (the `AgentRuntimeDiagnostic` methods, `AgentRuntimeCapabilities.resume` / `AgentRuntimeResumeInput.checkpoint`, and `ChannelInboundEnvelope.sender`); a declaration-only package gains nothing by hiding a public type behind transitive resolution. The root now aggregates every public type declared in the source modules, and a guard test pins the root export set to that full set in both directions (no casual widening, no casual hiding). The package stays strictly type-only: every re-export is `export type`, no runtime values are exported, and the manifest is unchanged.

