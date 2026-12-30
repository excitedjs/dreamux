# Reference: model-facing writing

Model-facing text is any text that can shape what an agent believes it can do.
In Dreamux that includes bundled skills, system prompts, MCP tool descriptions,
MCP error text, structured MCP result field names, README current guidance, and
current KB reference pages. Treat tests that assert this text as part of the
product contract too.

Current source owners:

- `/packages/dreamux/skills/`
- `/packages/dreamux/src/service/dispatcher-service/base-prompt.ts`
- `/packages/dreamux/src/service/team/leader.ts` (the TeamLeader launch prompt)
- `/packages/dreamux/src/service/mcp/tool-metadata.ts` (the shared `repo` input and its property descriptions)
- `/packages/dreamux/src/service/agent/mcp.ts`
- `/packages/dreamux/src/service/agent/completion-renderer.ts` (the TeamMate and Workflow completion push bodies)
- `/packages/dreamux/src/service/submission-sources.ts` (the standing notes Core's own sources carry)
- `/packages/dreamux/src/service/agent/system-prompt.ts` (what a TeamMate is told about itself)
- `/packages/dreamux/src/service/team/mcp.ts`
- `/packages/dreamux/src/service/scheduler/mcp.ts`
- `/packages/dreamux/src/service/workflow-service/mcp.ts` (the four Workflow tools, composed onto the TeamMate MCP server)
- `/packages/dreamux/src/service/channel-service/index.ts`
- `/packages/channel/feishu-channel/src/tools/`

## Design Principles

- An identity statement says who the model is and what it has. The TeamLeader
  additionally explains the team-collaboration benefits of Dreamux TeamMates,
  including context continuity and complementary model perspectives, and
  routes missing guidance to `teamwork` (see Prompt Shape). Its spawn description
  identifies the independent Dreamux runtime session. Neither surface changes
  native collaboration mode or exempts a call from runtime instructions.
- A reminder states a consequence the model cannot see, at the moment of the
  action, and does not generally order the model what to do. The
  dispatch-result reminders (`spawn`/`send`/`team.create`/`team.send`/
  `workflow_run`, owned by `dispatch-reminders.ts`) explicitly prohibit polling
  for completion, explain automatic push delivery, and permit natural turn
  ending when no other work remains. This is a deliberate, narrow exception at
  one boundary, not a license to add imperatives to reminders generally.
  The wording is specified in
  [strengthen-dispatch-and-compaction-text](/.agents/tasks/mcp/strengthen-dispatch-and-compaction-text/technical-design/final.md).
- Each rule has one owner, in the layer nearest the action: the channel owns
  "the user sees only the reply tool", the dispatch delegate owns "the result
  arrives later", the skill owns methodology, and the tool description owns
  the contract of that tool.
- A member's delivery fact belongs to its role prompt; the condition for
  calling `teammate.send` belongs to that tool's description. Neither restates
  the other: the prompt states what reaches the owner, the description states
  when the call is worth making.
- Skills load for the work they guide, not as a standing condition of a turn.
  Tool-specific skills route through their frontmatter description and the
  relevant tool description. The TeamLeader prompt routes missing collaboration
  guidance to `teamwork`; its frontmatter repeats that condition. Another turn
  or handoff does not require rereading guidance already in context.
- Per-engine visibility facts the writer must know: Codex and Claude Code prefer
  MCP `structuredContent` over accompanying `content` text, so a result carrying
  a reminder must use the content-only form described below; Antigravity (`agy`)
  feeds only `content` to the model and reserves `structuredContent` for MCP Apps
  UI rendering, so structured results without authored text carry both
  `structuredContent` and a compact serialized JSON text block in `content`. Codex renders
  a `channel-<provider>` MCP server's tools as `channel_<provider>__…`
  (underscore-joined), never the hyphenated server name. Before a tool
  definition is fetched the engines also differ: Codex lists no Dreamux MCP
  tool at all until the model searches its `ALL_TOOLS` catalog, while Claude
  Code shows the MCP tool names up front — which is why a role prompt carries
  a server map and nothing more about the tools.

## Reader First

Role-gated injection already chooses the reader. A Dispatcher-only skill should
not spend body text explaining that only Dispatchers should read it; it should
tell the current Dispatcher when to load it and how to use the visible tools.
The same applies to TeamLeader skills and caller-specific MCP descriptions.

Before adding a rule, verify the real tool projection in source:

- Dispatcher-visible tools are not automatically visible to TeamLeaders.
- TeamLeader-visible `team` MCP exposes `status`, `report`, and
  `dissolve`, all bound to its own Team with no model-supplied Team name.
  Binding a conversation to a Team is a Channel tool, and the TeamLeader's copy
  carries no team field.
- Ordinary TeamMates and team members receive no bundled Dreamux skill by
  default.
- Dispatchers and TeamLeaders both receive the shared `dynamic-workflow`
  skill; its four tools remain caller-scoped by the existing TeamMate MCP
  projection.
- Channel reply tools exist only when the active Channel provider exposes them.

Do not invent a communication path. Only reference communication paths that
have a real tool or runtime delivery mechanism for the calling role (for
example, a TeamLeader may message its owning Dispatcher through
`team.report`, and ordinary TeamMates message their owner or
same-collection peers through `teammate.send`; do not invent cross-Team
messaging or unlisted escalation tools).

## Current Contract, Not History

Write product behavior in present-tense positive terms. Avoid migration and
roadmap prose in model-facing text:

- avoid "legacy fallback", "old symlink", "removed verb", "this milestone", and
  "there is no separate tool" wording;
- describe the current surface the model should use;
- put package-surface removals, upgrade notes, and historical comparisons in
  Rush change files or clearly historical decision records.

`dreamux-maintenance` is also the current configuration/state companion. Its
concise root routes each task to one directly linked reference; schemas and
workflows have one owner instead of being copied into the root. Every change to
a Dreamux config or persisted-state shape, validation, default, ownership, or
meaning updates that owning reference and, when its scope changes, the root
route in the same change. The root and non-upgrade references may name the one
accepted schema/version and current safe edit workflow, but they must not teach
upgrade detection, old formats, migrations, rebuild recipes, or state deletion
as an upgrade technique. Fully server-owned state is named as non-editable;
mixed state names the field ownership boundary exactly.

The one exception is `references/self-upgrade.md`: an explicit, low-freedom
managed-daemon transition SOP. It installs the requested target, reads the
installed changelog, applies config migrations through root-routed owners,
repairs until doctor passes, and performs notification restart. It owns that
sequence and resumed Channel reporting, but no historical schema,
release-specific migration body, or separate recovery system. Other references
do not link deeper.

Examples:

- Prefer: "Cron jobs inject prompts back into this agent."
- Avoid: "This milestone supports only internal prompt-agent jobs."
- Prefer: "`send` can reattach to a resumable closed TeamMate from the recorded
  runtime session."
- Avoid: "There is no separate resume tool."

## Provider Neutrality

Core Dreamux text must keep channel provider data opaque. Generic skills,
prompts, MCP descriptions, and current reference docs can say that `meta` is
provider-defined and that the active provider's tool schema/result is authority.
They must not use Feishu `chat_id`, `list_chat_bots`, or group-chat examples as
the generic Dreamux contract.

Provider-specific examples belong in provider docs or explicitly labeled
examples, such as a "Built-In Feishu Example" README section. Core structured MCP
results should also avoid provider field names; expose normalized target facts
such as `target_key`, `target_type`, `channel_id`, and `provider` instead of
projecting provider selectors like `chat_id` as top-level fields.

## Prompt Shape

System prompts should route to the right skills and state durable role
boundaries. They should not become tool manuals or repo-development policies.

Dispatcher replacement prompts replace the runtime's model-selected base
instructions. For Codex, the current source of truth is the model catalog entry
(`models-manager/models.json`) and the selected model entry's
`base_instructions` / `model_messages`, not older per-version prompt markdown
files. Dreamux should track the selected Codex model's non-coding contract
(currently GPT-5.5 when that is selected or default): personality/tone, simple
terminal requests, planning-tool use, review-answer shape, progress updates,
safe handling of unexpected local changes, destructive-command caution, and
concise final-answer behavior. Remove code-editing and frontend-production
guidance unless the Dispatcher role itself needs it.

Dispatcher prompt content should still be compact and role-specific:

- identify the Dreamux Dispatcher role as the user's personal secretary and
  Dreamux coordinator;
- map the role's MCP servers: `teammate`, `team`, `cron`, and one
  `channel-<provider>` server per configured channel that provides tools, for
  example `channel-feishu`;
- load `dreamux-maintenance` before Dreamux server operation, host diagnosis,
  daemon/service/config/log work, or missing-reply investigations;
- clarify the direct-work vs code-repository boundary: handle everyday personal
  and operational requests that fit the turn directly rather than delegating
  unnecessarily, while keeping code implementation, refactoring, debugging, and
  review in target repositories delegated to TeamMates or Teams unless the user
  explicitly asks this Dispatcher to inspect or edit local files;
- state Team autonomy cleanly: each Team owns its own delivery and may work
  directly with the user, so the Dispatcher does not act as a mandatory review
  gate over every Team (intervention methodology lives in `dispatcher-workflow`,
  not in the system prompt);
- state the host boundary as a consequence, not a standing authorization rule:
  credentials, access policy, persistent config, service units, shell startup
  files, PATH, and runtime auth are host-owned, and an ambiguous channel
  request leaves changing them unauthorized until the owner confirms.

The Dispatcher prompt's scope stops there:
no reply-tool instruction, no secrets clause, no tool-definition-loading
sentence, and no MCP-authority bullet — each is either an engine-native
mechanism the model does not need reminding of, or a consequence some other
layer (the channel's own reminder, a tool description) already states once, at
the action.

Append prompts layer onto an already-capable runtime prompt, so they should be
short role deltas rather than a full reintroduction.

The TeamLeader append prompt names its identity, MCP servers, and workspace
facts, explains why TeamMates' workspace sharing (plus optional isolated
worktrees or targeting another repository), context continuity and model
diversity make them better suited to team collaboration, and routes missing
collaboration guidance to `teamwork`. The TeamLeader spawn description identifies
the independent Dreamux runtime-session mechanism. This is a TeamLeader role
delta, not a Dispatcher prompt change or a runtime policy override. Ultra and
native collaboration mode remain the user's choice. Guidance already in context
is reused; a new turn or tool call is not a reload trigger. The skill owns task
decomposition, briefs, shared-workspace and cross-repository coordination,
standing identity consequences, tool usage, and integration. MCP descriptions
retain schemas and calling contracts; the launch prompt carries only the
direction and route.
The operator's request and the superseded role-only rule are recorded in the
[proactive teamwork task](../tasks/builtin-skills/guide-proactive-teamwork/README.md),
with cross-repository delegation guidance recorded in
[cross-repository TeamMate delegation](../tasks/builtin-skills/guide-cross-repo-teammate-spawn/README.md).

Do not copy repository contributor guidance into product prompts. `AGENTS.md`,
`apply_patch`, PR review rituals, citation-marker cleanup, frontend-production
style rules, and Dreamux open-source publication rules belong to repo work, not
to every Dispatcher user.

## MCP Descriptions And Results

MCP descriptions are model-facing. Keep them short and operational:

- what the tool does;
- which identifier the caller must use;
- what result or side effect is authoritative;
- important non-obvious cautions, such as shared-workspace write coordination;
- every input property carries a one-sentence description.

An advertised tool `inputSchema` is a plain closed object schema: no top-level
`anyOf`/`oneOf`/`allOf`. The Anthropic API rejects a tool whose input schema
carries a top-level combinator, and clients disagree about what to do with one
— older Claude Code silently flattened it, newer builds skip the whole tool at
startup — so a cross-field rule must live in the tool description as guidance,
with the owning service still enforcing it at call time and answering with a
normal tool error. The shared catalog validator (`src/mcp/catalog.ts`) enforces this at mint time
across Core, Channel, and Plugin MCP catalogs, and the catalog description test
walks the five Dispatcher-/TeamLeader-facing Core delegate catalogs (teammate,
team, cron) and fails on any such combinator; the ordinary-member messaging
catalog was checked by hand at the same time. This input-side rule is the
counterpart to the output-schema portability constraints the runtime adapters
already enforce.

Team and TeamMate `prompt` parameter descriptions tell callers to write prompts
in English. This guidance covers Team creation and follow-ups, TeamMate spawning,
and both owner and ordinary-member TeamMate messaging projections.

The creation tools' closed `repo` schema rejects undeclared properties before
execution. It is the one repository schema, shared with the canonical Commands:
its property descriptions and length bounds live in `repo-request.ts` beside
the parser, not in a per-surface copy. Canonical Command repository requests
and persisted worktree records are separate contracts. Source:
`/packages/dreamux/src/service/worktree/repo-request.ts` and
`/packages/dreamux/src/mcp/server.ts`.

Avoid internal architecture adjectives and implementation layouts in tool
descriptions: "core-owned", "hidden tool", `.workspace/work/<name>`, and
package/release milestone language are not useful operating instructions.

For caller-specific surfaces, split descriptions by caller when needed. The same
tool name may be registered twice with different authority — the Feishu
`bind_channel` is, once for the Dispatcher and once for a TeamLeader — and each
description should describe only what its own caller can reach, never the other
caller's scope.

Structured result names are also model-facing. If a field names a provider shape
or an old concept, fix the projection rather than documenting around it.

Every externally supplied value rendered into user- or model-visible rich text
(Team and space names, runtime ids, paths, target display names) is escaped;
none of them may construct a Markdown link, mention, tag, or card action.
Core and Feishu MCP prose quote dynamic values through
`dreamux-utils/src/model-text.ts`; JSON scalar quoting alone does not escape
Markdown punctuation in paths, refs or runtime ids.

Each MCP delegate owns its model-facing result projection; Command and domain
DTOs retain the facts their callers use. Compact creation, submission, roster,
and history results do not narrow the detailed `status` read. Keep result
schemas beside their projections when a schema is published. Owner and member
TeamMate scans share the row schema and mapper in `agent/mcp-roster.ts`.
`service/mcp/list-page.ts` applies status selection and bounded paging to Team
and both TeamMate scopes, reusing history limit/cursor primitives. Default
non_closed does not mean currently running; exact status/all preserves closed
resource discovery. Total counts matching rows before paging and member self
exclusion precedes that count. Domain/Command lists stay whole. Team
list/history rows are closed, including their cleanup result. Team dissolve
receipts share their MCP-only declaration in `team/requests.ts`. Ordinary
top-level result objects stay closed unless a named JSON-valued extension field
is intentionally open. Team entity DTO schemas remain open under the
[Team projection ruling](/.agents/tasks/architecture/unify-team-command-projections/requirement.md);
that exception does not extend to other entity schemas. Do not add generic
forwarding acknowledgements or prompt guidance to business fields.

`workflow_status` discloses a run in layers, per the operator's direction
recorded in the
[Workflow model-visibility requirement](/.agents/tasks/workflow/improve-workflow-model-visibility/requirement.md):
each layer is glanceable or returns the parameter the next layer takes.
`{run_id}` returns the run header with `journal_path` and, once terminal,
`output_file`, plus per-phase counts and failed agents with their errors;
`{run_id, phase}` returns only `run_id`, `status`, the selected `phase` and
that phase's agents; the owner `last` tool on an
agent's `name` is the third layer, for that agent's process. No layer carries a
result payload — the run result is reached through the `output_file` path — and
the tool description states the layering and names `last`.

Completion push bodies are rendered in `agent/completion-renderer.ts`. A
TeamMate push carries its turn result, inline or spilled to the completion
cache over the inline budget. A Workflow push states facts instead, in one
`<workflow-notification>` block: `<task-id>` (the run id), `<status>` (terminal
status, run duration, agent counts that add up to the total, and any run
error's first line capped at 300 characters, since this push bypasses the
completion spill), `<summary>` (the script's `meta.description`, or the run id),
`<output-file>` (the run's `record.json`, whose `result` holds the run result)
and `<diagnostics>` (the run's `journal.jsonl`, with the hint to read it before
diagnosing an unexpected result). The run result is never inlined; the model
reads the named file when it needs it.

The shared MCP server emits nonempty success `text` verbatim as one `content`
text block, without `structuredContent` or a serialized JSON copy. The tool
owner writes every actionable fact and reminder into this complete result:
actual created names and workspace facts, workflow run ids, or binding changes.
Absent or empty text exposes the business value as `structuredContent` and also
emits its compact serialized JSON in one `content` text block (following the MCP
specification `SHOULD`). The shim preserves text unchanged; only the final adapter selects
this representation, without trimming nonempty strings.
Any tool that can return success text omits its published `outputSchema`, even
when a particular invocation returns no text: the SDK requires structured
content when a schema is advertised. This applies to dispatch reminders and
Channel success text through `ChannelMcpToolOutcome`. Feishu registration uses
the presence of `successText` for built-ins and extensions. Internal Feishu tool
definitions allow omitted output schemas, so text-only routing tools declare
none. Existing extensions that supply both still have the schema omitted at
registration. External providers and extensions
must supply complete text, rather than assuming their structured value is also
visible. See
`/packages/dreamux/src/mcp/server.ts`,
`/packages/dreamux/src/service/mcp/tool-metadata.ts`, and
`/packages/channel/feishu-channel/src/tools/registry.ts`.

Known-tool input-schema failures are normal MCP tool results with `isError`.
Unknown tools and malformed protocol requests are SDK-owned protocol errors.

Every tool failure is model-visible and actionable; the failure's own class
decides its shape, with no code list, no allowlist, and no policy table
(owner: `/packages/dreamux/src/command/errors.ts`):

- a domain-authored failure (`StatedFailure`: a stable code, the domain's own
  reason, and the next step it knows) renders all three parts as written;
- any other thrown error keeps the code it already has — `INTERNAL` when it
  has none — and carries its own message verbatim. Core does not own that
  failure, so Core does not re-author it: the Node, filesystem, provider, or
  library text is the only concrete fact at the scene, and replacing it with a
  Core-authored sentence deletes the information. Stacks go to logs only;
  messages always go up.

Do not introduce correlation/failure ids, uniform sanitize templates,
per-operation visibility allowlists, or Core-invented recovery advice.

The no-polling and completion-delivery rule has no home in Dispatcher or
TeamLeader role prompts. Their role and skill-routing scope is described in
Prompt Shape above. Delivery has two owners, each stating the same fact at
a different layer:
`/packages/dreamux/src/service/mcp/dispatch-reminders.ts`, which owns the
operation-local reminder text without changing the tool's canonical structured
result. The Team and TeamMate MCP delegates select it: submitted TeamMate
`spawn`/`send`, Team `send`, and a successful Team `create` called with a
`prompt` carry their matching
reminder; a `create` called without a `prompt` attaches nothing; a
`workflow_run` receipt with a non-empty `run_id` carries the workflow
reminder; idle, failed, read, unrelated, and ordinary mutation results carry no
dispatch reminder — and the trailing sentence of the hand-off tool descriptions (`spawn`,
`send`, `team.create`, `team.send`, `workflow_run`), which states the same
fact as a short contract sentence when the model reads the tool definition.
The content-only result above preserves the operation-local reminder in both
engines. Receipt attachment belongs to the
MCP delegates, not public tool metadata, Command data, or a Channel provider
contract.

## Tests

Tests should protect contracts, not prose preferences. Prefer:

- role-to-skill mapping assertions;
- schema/field whitelists;
- tool-surface visibility assertions;
- negative gates for banned coupling or history text, such as `Feishu`,
  `chat_id`, `legacy`, `.codex/skills`, `tm spawn`, `apply_patch`, `AGENTS.md`,
  `this milestone`, or invented Dispatcher communication phrases.

Provider-neutral skills keep Feishu-specific text banned. The Dispatcher-only
`dreamux-maintenance` skill is the explicit exception for directly routed,
built-in Feishu credential and access references. Tests reject transition and
history text in the root and non-upgrade references, while separately locking
the generic self-upgrade SOP and its no-release-specific-history boundary.

Use exact positive strings only for stable public names and command surfaces,
such as skill names, MCP tool names, CLI commands, and daemon subcommands.
Avoid exact-sentence `toContain` assertions for skill prose, prompt prose, or MCP
descriptions. Those tests make incidental wording harder to fix than behavior.

## Review Checklist

Before landing model-facing changes:

- list every touched model-facing surface, including tests;
- verify each capability claim against source, not against older docs;
- check the text from the current reader's role and visible tool projection;
- remove provider-specific examples from core guidance;
- remove migration/history/meta prose from runtime-facing text;
- make progress-report guidance conditional on an available provider reply tool;
- run the focused text/contract tests, the relevant source tests, `.agents`
  validation, skill validation, `rush test`, and `rush lint`.

History: [/.agents/tasks/architecture/README.md](/.agents/tasks/architecture/README.md).
