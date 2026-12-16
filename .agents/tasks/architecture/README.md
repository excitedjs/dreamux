# Architecture Tasks

## Scope

- Cross-cutting architecture boundaries, public contracts, layering, and capability ownership.

## Code signals

| Area | Current code signal |
| --- | --- |
| Architecture contracts | `packages/dreamux-types/src; Core boundaries=packages/dreamux/src` |

## Child Scopes

## Tasks
- [Harness Gaps](/.agents/tasks/architecture/harness-gaps/README.md) — Track executable-guard gaps (parity gate regression, dependency graph, AST neutrality, knowledge-delta drift) until implemented or rejected.
- [Task System Records](/.agents/tasks/architecture/task-system/README.md) — Preserve the development task system decisions: capability-domain task routing and the lean development task with GitHub solution review.
- [Repository Guardrail Records](/.agents/tasks/architecture/repository-guardrails/README.md) — Preserve the repository guardrail decisions: the anti-leak guardrail, npm release OIDC, and the no-sync-IO lint gate with the 700-line cap.
- [Platform Run Roots And Logging Records](/.agents/tasks/architecture/platform-run-roots-and-logging/README.md) — Preserve the runtime run-root and logging decisions.
- [Service Topology Foundation Records](/.agents/tasks/architecture/service-topology-foundations/README.md) — Preserve the service-layer topology decisions: the Collection + Service split, entity-owned TeamMate lifecycle and object turns, and the JSON document store.
- [NPM Package Split Records](/.agents/tasks/architecture/npm-package-split/README.md) — Preserve the issue #209 packaging decisions: the npm package split and channel targets, CLI and package naming, the monorepo-only install model, and the Rush/pnpm monorepo choice.
- [Providerization Epic Records](/.agents/tasks/architecture/providerization-epic/README.md) — Preserve the accepted providerization decisions (issues #110/#135): the AgentRuntime provider architecture, provider references and the process-local registry, providerized config compatibility, and agents[] normalization.
- [Minimize Core Provider Boundaries](/.agents/tasks/architecture/minimize-provider-boundaries/README.md) — Reduce Agent Runtime and Channel contracts to minimal Command-invocation and Core-event ports without reducing Channel's external-interaction responsibility. Merged as PR #350 (+#353, #356); the task archive (requirement, final design, verification) is the decision record.
- [Split streaming display from the push-back mechanism](/.agents/tasks/architecture/split-streaming-display-from-pushback/README.md) — Separate the conversation-display surface every channel-facing TeamLeader and Dispatcher needs from the submission push-back mechanism it is currently built on, so a display consumer no longer requires a Dreamux submission to exist.
- [Unify Team command projections](/.agents/tasks/architecture/unify-team-command-projections/README.md) — One flat Team summary for create and status with lifecycle status as the single status meaning; list keeps a compact row with the same names.
- [Strengthen independent review prompts](/.agents/tasks/architecture/strengthen-independent-review-prompts/README.md) — Make solution and implementation-review TeamMates challenge TeamLeader framing and reject entropy-increasing architecture without adding review machinery.
- [Default workspace isolation to false](/.agents/tasks/architecture/change-workspace-default/README.md) — Change only the workspace default from true to false while preserving explicit configuration.
- [Pin the state a task record may carry on the trunk](/.agents/tasks/architecture/pin-task-record-states/README.md) — Make a task record's state a fact that stays true after its own pull request merges, and enforce it in the knowledge-base check
- [Gate commit references in task records](/.agents/tasks/architecture/gate-commit-references-in-task-records/README.md) — Make task records name work by pull request, review, or Actions run instead of commit hash, and enforce it in the knowledge-base check
- [Emit a neutral token.usage activity instead of a synthetic usage message](/.agents/tasks/architecture/standalone-token-usage-activity/README.md) — Provider runtimes report each native turn's cumulative token counters as one structured live-only token.usage activity, with no synthetic assistant message and no adapter-held baseline or differencing; display layers render the counters themselves.
- [Give the Dispatcher Agent its own Commands](/.agents/tasks/architecture/add-dispatcher-submit-command/README.md) — Give the Dispatcher Agent its own submit and interrupt Commands, make the Team Commands address only Teams, and reply a failure notice in place when Collaboration Space provisioning cannot deliver
- [Add runtime config Commands](/.agents/tasks/architecture/add-runtime-config-commands/README.md) — Add a Config Service that owns config.json at runtime and config Commands that let a Channel read and replace it; agents changes apply immediately, dispatchers changes after restart
- [Report compaction and interrupts as neutral activities instead of synthetic assistant messages](/.agents/tasks/architecture/standalone-compaction-activity/README.md) — Provider runtimes report a context compaction and a native interrupt as text-free live-only activities; the Feishu CoT layer renders the unchanged COMPACTED SESSION and [Request interrupted by user] lines itself.
- [Promote model and effort to first-class runtime parameters](/.agents/tasks/architecture/promote-runtime-model-and-effort/README.md) — Make model and reasoning effort first-class agents[] parameters (defaultModel / defaultEffort) and add /model and /effort commands that switch them on a running runtime
- [Code organization refactor](/.agents/tasks/architecture/code-organization-refactor/README.md) — Remove every file split only to get under the 700-line cap, put each responsibility in the module that owns it, and give the packages one declared layering and one per-domain shape with harness rules that keep it
- [Apply selected PR #453 review decisions](/.agents/tasks/architecture/apply-pr453-review-decisions/README.md) — Fix the selected PR #453 findings and remove core re-exports under the subsequent operator instruction
- [Sync Codex session titles to Team intent](/.agents/tasks/architecture/sync-codex-session-title-to-team-intent/README.md) — Use native Codex title notifications to update Team intent shown by team listings, without extra leader work.
- [Support native Windows execution](/.agents/tasks/architecture/native-windows-support/README.md) — Run Dreamux natively on Windows with CLI, local IPC, provider processes and managed service support; deliver a PR then publish an alpha from its branch.
- [Integrate Antigravity runtime](/.agents/tasks/architecture/integrate-antigravity-runtime/README.md) — Support Antigravity CLI in one external provider through config-selected tmux and ACP modes, defaulting to tmux and using operator-authenticated agy installations.
- [Align agent-runtime provider config options](/.agents/tasks/architecture/align-provider-config-options/README.md) — Align and simplify agents[].config options across codex, claude-code, and antigravity, including model and effort support
- [Support Antigravity structured output](/.agents/tasks/architecture/support-antigravity-structured-output/README.md) — Support session-bound outputSchema in @excitedjs/agent-runtime-antigravity via native agy stream-json when outputSchema is requested, without adding user-visible transport configuration
- [Share Antigravity skills cache across runtimes](/.agents/tasks/architecture/share-antigravity-skill-cache/README.md) — Reuse one shared skill-view cache directory per skillSources set for Antigravity skills-only launches (including ACP), unifying the manifest-validated cache primitive with Claude Code in @excitedjs/dreamux-utils
- [Integrate Pi runtime](/.agents/tasks/architecture/integrate-pi-runtime/README.md) — Integrate Pi coding agent as a Dreamux Agent Runtime provider
- [Remove transcript coupling from Antigravity ACP and recover degraded runtimes](/.agents/tasks/architecture/antigravity-acp-pure-wire-and-degraded-recovery/README.md) — Drive Antigravity ACP strictly from ACP wire events without transcript polling or write-order matching, and recover degraded runtimes cleanly through Core RuntimeGeneration
- [Load Dreamux MCP servers eagerly in Antigravity ACP](/.agents/tasks/architecture/eager-antigravity-acp-mcp/README.md) — Request eager tool loading for Dreamux-injected MCP servers in Antigravity ACP sessions so cross-role schema cache overwrites on agy 1.5.26+ do not break tool discovery or calls
- [Enable Dispatcher secretary workflow, TeamLeader upward messaging, team.last, and Dispatcher-only bootstrap memory](/.agents/tasks/architecture/dispatcher-secretary-and-bootstrap/README.md) — Make Dreamux's Dispatcher effective as a personal secretary coexisting with autonomous Teams: port team.last from PR #496, add TeamLeader-to-Dispatcher peer messaging, align Dispatcher/TeamLeader prompts and skills, and scope/publish builtin:bootstrap as Dispatcher-only profile and Markdown memory.
