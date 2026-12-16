# Technical Design

## Summary

Deliver the "personal secretary + autonomous Teams" operating model with minimal architectural entropy across four tightly scoped changes (reconciled with independent reviews from GPT-Astra and Claude):

1. **Port PR #496 Slice 2 (`team.last`)** into `@excitedjs/dreamux` so the Dispatcher can cold-read a named TeamLeader's recent activity on demand without waking or materializing the Team, while removing the 3 duplicate status fields from `teammate.last` MCP output.
2. **Add `TeamLeader -> owning Dispatcher` upward peer messaging (`team.message_dispatcher`)** on the TeamLeader's existing `team` MCP server (`packages/dreamux/src/service/team/leader-mcp.ts`), reusing `AGENT_TASK_SOURCE`, `AGENT_PEER_REMINDER`, `TeammateInputNotice` (`teammate_message`), and `DispatcherService.submitInput` behind a narrow inverted port (`TeamDispatcherRecipient`), with single-fence admission at each owner and clean extraction of `settleTeamWorktreeCleanup` to respect the 700-line ESLint cap on `service/team/service.ts`.
3. **Update Dispatcher and TeamLeader prompts/skills** (`base-prompt.ts`, `dispatcher-workflow/SKILL.md`, `leader.ts`) for the secretary + dual-track model — keeping role identity in prompts and methodology in `dispatcher-workflow/SKILL.md`, preventing duplicate-delivery/acknowledgment loops, aligning peer-authority wording, and ensuring `dispatcher-workflow` actually triggers when inspecting Teams or handling TeamLeader mail.
4. **Scope and ship `builtin:bootstrap`** (`packages/plugins/bootstrap/`) as a Dispatcher-only profile and personal Markdown memory plugin (`.workspace/identity.md`, `.workspace/user.md`, optional `.workspace/memory.md`, temporary `.workspace/bootstrap.md`), set `shouldPublish: true` in `rush.json`, move it to `dependencies` in `packages/dreamux/package.json`, and synchronize the Rush lockfile, `dreamux-maintenance` docs, public `docs/`, and packaging tests.

No new plugin package, no task ledger or state machine, no dated daily-log convention without a reader, no new MCP server, and no changes to `@excitedjs/dreamux-types` or `@excitedjs/feishu-channel`.

---

## Architecture & Entropy Check

- **What gets removed**:
  - `builtin:bootstrap`'s `dispatcher.hooks.team` / `team.hooks.leaderLaunch` hook branch (TeamLeaders no longer receive Dispatcher-owned workspace profile text; they use their provider's native memory).
  - The 3 duplicate status fields (`status`, `runtime_status`, `last_error`) on `teammate.last` MCP output (`status` already owns them).
  - The structural asymmetry where ordinary TeamMates could message their owning Dispatcher/TeamLeader (`member-mcp.ts`) while TeamLeaders could not message their owning Dispatcher.
  - The "unpublished / devDependency-only" special case for `builtin:bootstrap` across `rush.json`, `packages/dreamux/package.json`, `dreamux-maintenance`, and `docs/`.
- **What gets added (every addition tied to a confirmed operator requirement)**:
  - `TeamsPort.last` + Dispatcher `team.last` MCP tool (ported from reviewed PR #496 Slice 2).
  - Narrow `TeamDispatcherRecipient` port in `service/team/types.ts`, `TeamService.messageDispatcher(prompt)`, and `message_dispatcher` tool on `leader-mcp.ts`.
  - Standalone `packages/dreamux/src/service/team/worktree-cleanup.ts` owning `settleTeamWorktreeCleanup` (already a free function shared by `TeamService` and `TeamCollection` recovery; extracting it cleanly keeps `service/team/service.ts` well below the 700-line ESLint cap).
  - Optional `.workspace/memory.md` read & rendering in `packages/plugins/bootstrap/`.
- **Layering verification (`.dependency-cruiser.cjs`)**:
  - `service/team/` stays strictly in layer `service-team` before `service-orchestration` (`service/dispatcher-service/`). `TeamDispatcherRecipient` is defined in `service/team/types.ts` using already-imported `../agent/submission.js` and `../agent/turn.js` (`service-agent-service` layer), avoiding any dependency from `service/team/types.ts` onto `service/agent/member-mcp.ts`. `DispatcherService` already implements `submitInput(...)` and passes `dispatcherRecipient: this` into `new TeamCollection(...)`.
  - `service/team/worktree-cleanup.ts` is registered in `.dependency-cruiser.cjs` alongside `team-summary.ts` in the `service/team/` service tier (store-tier files cannot import it; it cannot import collection-tier `index|commands|mcp`).
  - `service/team/leader-mcp.ts` stays in `service/team/` service tier and imports only `../agent/admission.js`, `../mcp/*`, `../../command/*`, and `./requests.js` / `./types.js` — zero collection-tier or upward imports.
  - `@excitedjs/dreamux-plugin-bootstrap` continues to depend only on `@excitedjs/dreamux-types` (never on `@excitedjs/dreamux` or runtime `tapable`).

---

## Detailed Design

### Part 1: Port `team.last` (PR #496 Slice 2)

Port the reviewed Slice 2 changes cleanly onto current `next`:

1. `packages/dreamux/src/service/agent/activity.ts`:
   - Widen `ReadAgentActivityInput['identity']` to `AgentEntityIdentity | null`.
   - Treat `identity === null || identity.session_id === null` as `new AgentActivityReadError('session_unavailable')`.
   - Pass non-null `identity` explicitly to `resolveStoppedSource(identity, config, providers)`.
2. `packages/dreamux/src/service/agent/mcp.ts`:
   - Remove `status`, `runtime_status`, and `last_error` from `TEAMMATE_LAST_SCHEMA` and `last()` MCP structured output (leaving `records`, `next_cursor`, `truncated`, `transcript_path`). The admin `teammate.last` Command is unchanged.
3. `packages/dreamux/src/service/team/service.ts`:
   - Replace `leaderIdentityStatus()` with `leaderForRead(): Pick<AgentService, 'current' | 'runningLaunch'>` so a live held Team reads both `current()` and `runningLaunch()` synchronously from the same generation without an intervening `await`.
4. `packages/dreamux/src/service/team/types.ts` & `teams-port.ts`:
   - Add `TeamLastResult` (`team_status`, `leader_name`, `records`, `next_cursor`, `truncated`, `transcript_path`).
   - Add `last(teamId: string, query: AgentEntityLastQuery): Promise<TeamLastResult>` to `TeamsPort`.
5. `packages/dreamux/src/service/team/index.ts`:
   - Implement fenced `TeamCollection.last(teamId, query)` delegating to `lastResult(teamId, query)`:
     - Look up `record = await this.mustTeam(teamId)` (validates id and throws `TeamNotFoundError` if absent).
     - If `record.status !== 'closed'` and `this.live.get(record.team_id)` exists, take `identity = leader.current()` and `running = leader.runningLaunch()` in one synchronous step.
     - Otherwise (dormant or closed Team), read `identity = await this.leaderIdentity(record)` with `running = null`, never materializing the Team or starting any runtime.
     - Call `readAgentActivity(...)` and return `TeamLastResult`.
   - Update `leaderState()` to use `live.leaderForRead().current().status`.
6. `packages/dreamux/src/service/team/mcp.ts`:
   - Add `TEAM_LAST_SCHEMA` and the read-only `last` tool (`team_name`, optional `limit`, `cursor`, `include_tools` defaulting to `false`), mapping activity errors through `mapAgentActivityCommandError`.
   - Include the skill pointer matching `create`/`send`: `"The bundled \`dispatcher-workflow\` skill covers working with Teams."`
   - No admin Command is added (MCP-only, matching PR #496 Slice 2).
7. Tests & helpers:
   - Port `packages/dreamux/tests/team-last.test.ts`, `FakeDispatcherOverrides.lastTeamLeader` + binding in `packages/dreamux/tests/helpers/command-harness.ts`, and Slice-2 updates in `team-mcp-results.test.ts`, `mcp-public-failures.test.ts`, and `mcp-result-projections.test.ts` (preserving `next`'s `workflow_status` layered visibility changes untouched).

### Part 2: `TeamLeader -> Owning Dispatcher` Upward Peer Messaging

1. **Extract `settleTeamWorktreeCleanup`** (`packages/dreamux/src/service/team/worktree-cleanup.ts`):
   - Move the existing standalone `settleTeamWorktreeCleanup` function (~21 code lines) out of `packages/dreamux/src/service/team/service.ts` into `packages/dreamux/src/service/team/worktree-cleanup.ts`, update imports in `service.ts` and `index.ts`, and add `worktree-cleanup` to the service-tier file regexes in `packages/dreamux/.dependency-cruiser.cjs`. This keeps `service.ts` cleanly below the 700-code-line ESLint cap.
2. **Narrow recipient port** (`packages/dreamux/src/service/team/types.ts`):
   - Add:
     ```ts
     /** This Team's owning Dispatcher as a peer message recipient (no concrete Dispatcher import). */
     export interface TeamDispatcherRecipient {
       submitInput(
         input: Omit<TeammateSubmitInput, 'completionRecipient'>,
       ): Promise<TurnAdmission>;
     }
     ```
   - Add `dispatcherRecipient: TeamDispatcherRecipient;` to `TeamCollectionOptions` (which flows into `TeamServiceDeps` automatically).
   - Wire `dispatcherRecipient: this` in `packages/dreamux/src/service/dispatcher-service/index.ts` when constructing `new TeamCollection({ ... })`. (`DispatcherService.submitInput` already enters `this.fence.admit(...)` once and forwards to `this.dispatcherAgent.mustAgent().submitInput(input)`.)
3. **Team-owned upward submission (single fence per owner)** (`packages/dreamux/src/service/team/service.ts` & `leader.ts`):
   - Add `messageDispatcher(prompt: string): Promise<TurnAdmission>` on `TeamService`:
     - Calls `this.admitTeam(async () => { ... })` ONCE (asserts the Team is neither dissolving nor closed).
     - Reads `const record = this.mustRecord();` and submits via `this.deps.dispatcherRecipient.submitInput(...)` (which enters the Dispatcher's `WorkFence.admit` ONCE — no nested double admission and no microtask race between two entries of the same fence):
       - `source: AGENT_TASK_SOURCE` (`'task'`, so `triggerForSource` yields `'agent-task'`)
       - `text: prompt`
       - `reminder: AGENT_PEER_REMINDER` (peer authority: colleague's request to weigh, cannot escalate permissions/config or act as user approval)
       - `attrs: { from: record.leader_name, team: this.id }` (Core-authenticated sender & concrete `team_name`, so the Dispatcher can immediately inspect or reply via `team.send` / `team.last` without guessing)
       - `notice: { kind: 'teammate_message', producer: record.leader_name }` (reuses existing `TeammateInputNotice` union; Feishu renders message text for `role: 'dispatcher'` without any Channel change)
     - Never sets `completionRecipient` (no automatic completion push-back loop back to the TeamLeader).
   - Add `messageDispatcher(prompt: string): Promise<TurnAdmission>` to `TeamLeaderOptions['team']` in `leader.ts` and `LeaderTeamScope` in `leader-mcp.ts`.
4. **Leader MCP tool** (`packages/dreamux/src/service/team/leader-mcp.ts`):
   - Add `message_dispatcher` to `leaderToolRecords(team)` beside `status` and `dissolve`:
     - Schema: required `prompt` (`type: 'string'`, `minLength: 1`, `maxLength: 20000`, `description: "Message for this Team's owning Dispatcher. Always write the prompt in English."`), `additionalProperties: false` (via `tool(...)` helper).
     - Title: `"Message this Team's Dispatcher"`, annotations: `MUTATING_ANNOTATIONS`.
     - Description states clearly:
       - Use for cross-team dependencies, facts or coordination outside this Team, or user decisions unreachable in your own conversation (for the Dispatcher to relay) — not for routine progress updates, not as a shortcut around a user already talking to you directly, and not to repeat the final response of a turn the Dispatcher itself initiated (that final response already returns to the Dispatcher automatically).
       - Idle input wakes the Dispatcher; busy input follows its runtime admission.
       - Receipt contract (`LEADER_DISPATCHER_RECEIPT_REMINDER`): `"This is an admission receipt, not a response or completion. A reply arrives only if the Dispatcher explicitly sends one."`
     - Handler:
       - Parse `prompt = mustNonEmptyString(args, 'prompt')` (matching `member-mcp.ts:98`, no unmotivated extra blank-only defense).
       - Call `const admission = await team.messageDispatcher(prompt);` directly (no outer `admitLeaderTools` wrapper and no duplicate `assertOpen()`, so each owner's fence is crossed exactly once).
       - Project via `toSubmissionResult(admission)` + `submissionReceipt(result, 'Message submitted.\n\n' + LEADER_DISPATCHER_RECEIPT_REMINDER)` (normalizing busy-Codex `appended` to `submitted` identically to `member-mcp.ts`).
5. **Tests**:
   - Update `packages/dreamux/tests/team-leader-status.test.ts`:
     - Update the exact advertised tool catalog check to `['dissolve', 'message_dispatcher', 'status']`.
     - Extend the existing closed/dissolving Team refusal test loop to include `message_dispatcher` alongside `status` and `dissolve`.
   - Add `packages/dreamux/tests/team-leader-dispatcher-messaging.test.ts` covering:
     - Schema rejects forged/extra properties (`from`, `team`) at the MCP boundary (`additionalProperties: false`).
     - Valid calls render `<task from="<leader_name>" team="<team_id>">...</task>\n\n<reminder>${AGENT_PEER_REMINDER}</reminder>` from the bound Team record.
     - Emits `teammate.input` event with `role: 'dispatcher'`, `notice: { kind: 'teammate_message', producer: leader_name }`, `content: prompt`.
     - Wakes a dormant Dispatcher and follows runtime admission when the Dispatcher is running/busy (explicitly locking the `appended` -> `{ status: 'submitted' }` receipt path).
     - Dispatcher's turn completion does NOT push a `<task-notification>` back to the TeamLeader (no reply loop).
     - Refused when the Dispatcher shutdown fence is closing/closed (including race between Team check and Dispatcher close).

### Part 3: Secretary + Autonomous Teams Prompts & Skills

All prose follows `.agents/domains/model-facing-writing.md` (provider-neutral, no Feishu hardcoding, role identity in prompts, methodology in skills) and preserves all `mcp-tool-descriptions.test.ts` invariants:

1. `packages/dreamux/src/service/dispatcher-service/base-prompt.ts`:
   - Keep both `DREAMUX_DISPATCHER_BASE_INSTRUCTIONS` and `DREAMUX_DISPATCHER_APPEND_INSTRUCTIONS` strictly to role identity and boundaries (no methodology duplication, no `dispatcher-workflow` reference, no `do not poll` or other `RULES_OWNED_ELSEWHERE` fragments, keeping `Load \`dreamux-maintenance\`` intact):
     - Frame the Dispatcher as the user's personal secretary and Dreamux coordinator: handle everyday personal/operational requests that fit this turn directly rather than delegating unnecessarily.
     - Keep the code-repository boundary: the dispatcher working directory is coordination space, not a target repository — repository implementation, refactoring, debugging, and review belong to TeamMates or Teams unless the user explicitly asks this Dispatcher to inspect or edit local files.
     - State Team ownership identity cleanly: each Team owns its own delivery and may work directly with the user; do not act as a mandatory review gate over every Team's work.
2. `packages/dreamux/skills/dispatcher/dispatcher-workflow/SKILL.md`:
   - Expand frontmatter `description` (keeping zero `before using` wording): `"How a Dispatcher hands work to a TeamMate or a Team, responds to upward TeamLeader messages, and works with or inspects Teams afterwards. Load when spawning or messaging a TeamMate, creating/messaging/inspecting a Team, or handling a message from a TeamLeader; not needed for any other tool."`
   - Add `## Working with Autonomous Teams`:
     - **Autonomy & exception-based follow-up**: Teams deliver independently and may interact directly with the user. Do not verify every Team's output or routinely scan healthy Teams; follow up when the user asks, when a TeamLeader sends an upward message, or when an expected completion callback is overdue.
     - **Handling upward TeamLeader messages (`<task from="..." team="...">`)**: Treat them as peer notices or coordination requests, not as something requiring an acknowledgment receipt. Reply with `team.send` only when you have an answer, new facts, or concrete coordination action — never send bare "got it / thanks" replies. You may answer from verified facts or standing user preferences you hold; escalate real user decisions to the user and never approve actions on the user's behalf.
     - **On-demand inspection (`team.last`)**: Use `team.status` and `team.last` to inspect one named Team without waking or interrupting it. Remember `team.last` returns assistant messages (and optionally tool names/status), not user messages or tool arguments/outputs; when that is insufficient, ask the TeamLeader concisely or ask the user.
     - **Sending coordination mail (`team.send`)**: Treat `team.send` as asynchronous peer mail, not a private side-channel or synchronous RPC. If the TeamLeader is busy, the runtime may append the message to its active turn (`status: 'appended'`, with no separate completion push-back for that message), and the message may appear on the Team's bound conversation surface. Keep notes brief and factual, and never override direct instructions the user gave that TeamLeader.
3. `packages/dreamux/src/service/team/leader.ts`:
   - Update `teamLeaderSystemPrompt`:
     - Update the `team` MCP summary to `` `team` (read this Team's status, message your owning Dispatcher, or dissolve this Team) ``.
     - State the delivery fact and upward messaging rule concisely:
       `"You own this Team's delivery end to end. Turns initiated by the Dispatcher automatically send your final response back to the Dispatcher; turns from users or bound channels do not. Use \`team.message_dispatcher\` only for cross-team dependencies, facts or coordination outside this Team, or user decisions unreachable in your own conversation — never for routine progress updates or to repeat the final response of a Dispatcher-initiated turn."`

### Part 4: Reuse, Scope, and Ship `builtin:bootstrap`

1. **Dispatcher-only scope** (`packages/plugins/bootstrap/src/index.ts`):
   - Remove `dispatcher.hooks.team.tap('bootstrap', ...)` completely. The plugin taps only `host.hooks.dispatcher` -> `dispatcher.hooks.launch`.
   - Keep `readOptional` semantics unchanged: `ENOENT` returns `null`; any other read error propagates so Core logs and skips the tap cleanly.
2. **Profile + optional personal Markdown memory** (`packages/plugins/bootstrap/src/index.ts` & `src/guide.ts`):
   - Files under `<dispatcher cwd>/.workspace/`:
     - `identity.md` (user/agent-owned): who the Dispatcher is for this user.
     - `user.md` (user/agent-owned): who the user is and their preferences/standing instructions.
     - `bootstrap.md` (plugin-owned): written while either `identity.md` or `user.md` is missing; removed automatically on the first Dispatcher launch once both exist.
     - `memory.md` (optional, Dispatcher-owned): concise cross-session personal notes maintained by the Dispatcher itself (learned preferences, key contacts/repos/conventions, active follow-ups). Never required to finish onboarding (a missing `memory.md` never creates `bootstrap.md`).
   - Always read `identity.md`, `user.md`, and `memory.md` on `dispatcher.hooks.launch`:
     - When `identity` and `user` both exist: remove `bootstrap.md` and push `renderProfile(dir, { identity, user, memory })`.
     - When either `identity` or `user` is missing: ensure `.workspace/`, write `bootstrap.md`, push `BOOTSTRAP_GUIDE`, and if `memory !== null && memory.trim() !== ''`, also push `renderMemory(dir, memory)` so existing personal memory is never silently dropped during onboarding or profile repair.
   - Update `BOOTSTRAP_GUIDE`:
     - Remove the sentence saying TeamLeaders receive profile files.
     - State that only this Dispatcher receives the profile on its next start (TeamLeaders and TeamMates do not), and note that concise personal cross-session notes can live in `.workspace/memory.md`.
   - Update `renderProfile(dir, profile)` & add `renderMemory(dir, memory)`:
     - `# Profile` renders `## identity.md` and `## user.md` from `${dir}`.
     - `# Personal Memory` (appended in `renderProfile`, and rendered standalone via `renderMemory` when non-empty during onboarding) explicitly resolves the base-prompt local-file rules:
       - `<dir>/memory.md` is this Dispatcher's own working notes file; you may create and update it directly as durable facts, preferences, or follow-ups change without asking first.
       - The user may also edit these `.workspace/` files directly; treat the on-disk file as authoritative (the text injected here is a startup snapshot).
       - Keep `memory.md` short enough to scan at a glance and prune finished follow-ups; do not mirror Team-internal work logs or turn it into a task ledger.
       - When `memory` is non-null and `memory.trim() !== ''`, include `## memory.md` with its trimmed content.
   - Backward compatibility: existing workspaces with `identity.md` and `user.md` (and no `memory.md`) continue working immediately with zero migration and no `BREAKING:` change.
3. **Publish and bundle `@excitedjs/dreamux-plugin-bootstrap`**:
   - `rush.json`: set `"shouldPublish": true` for `@excitedjs/dreamux-plugin-bootstrap`.
   - `packages/plugins/bootstrap/package.json`: update `description` to describe Dispatcher-only profile + personal Markdown memory. Keep version at `0.0.0` in source and add a Rush `minor` change file (so Rush bumps it to `0.1.0-beta.N` on `next` and `0.1.0` on `main`, above the historical `0.0.1-alpha.g389f1e563869` while staying on `0.x`).
   - `packages/dreamux/package.json`: move `"@excitedjs/dreamux-plugin-bootstrap": "workspace:*"` from `devDependencies` to `dependencies`.
   - `common/config/rush/pnpm-lock.yaml`: regenerated cleanly via `rush update`.
   - `packages/dreamux/tests/official-provider-entries.test.ts`: include `'@excitedjs/dreamux-plugin-bootstrap'` in the bundled `dependencies` assertion.
   - `packages/plugins/bootstrap/tests/bootstrap.test.ts`:
     - Replace the TeamLeader injection tests with an explicit test proving `dispatcher.hooks.team` / `team.hooks.leaderLaunch` receives nothing from `bootstrap` even when `identity.md`, `user.md`, and `memory.md` all exist.
     - Add tests for: `memory.md` absent (no `bootstrap.md` triggered, renders profile + memory guidance), `memory.md` present and non-empty with complete profile (injected cleanly), `memory.md` present and non-empty while a profile file is missing (both `BOOTSTRAP_GUIDE` and `memory.md` injected), `memory.md` whitespace-only (omits empty `## memory.md` block), `memory.md` non-ENOENT error (propagates and leaves draft clean).
4. **Synchronized maintenance, package, and public docs**:
   - Update `packages/dreamux/skills/dispatcher/dreamux-maintenance/SKILL.md`, `references/builtin-bootstrap.md`, and `references/config-envelope.md`:
     - State that `builtin:bootstrap` ships with `@excitedjs/dreamux` (opt-in via `plugins: ["builtin:bootstrap"]`) and remove the "not published to npm / leave out of `plugins[]`" warning.
     - Document Dispatcher-only delivery (TeamLeaders and TeamMates receive nothing, noting explicitly that TeamLeaders rely on their provider's native memory instead of inheriting `user.md` / `identity.md`).
     - Document `.workspace/memory.md` (optional, Dispatcher-owned, injected at Dispatcher launch whenever non-empty).
   - Update `packages/plugins/bootstrap/README.md` and public `docs/configuration.md`, `docs/architecture.md`, and `docs/development.md` where they currently say `builtin:bootstrap` is unpublished / unavailable to npm users or injected into TeamLeaders.

---

## Implementation Boundary

- **In scope**:
  - `packages/dreamux/src/service/agent/activity.ts`
  - `packages/dreamux/src/service/agent/mcp.ts`
  - `packages/dreamux/src/service/team/{index,leader,leader-mcp,mcp,service,teams-port,types,worktree-cleanup}.ts`
  - `packages/dreamux/.dependency-cruiser.cjs`
  - `packages/dreamux/src/service/dispatcher-service/{index,base-prompt}.ts`
  - `packages/dreamux/skills/dispatcher/dispatcher-workflow/SKILL.md`
  - `packages/dreamux/skills/dispatcher/dreamux-maintenance/{SKILL.md,references/builtin-bootstrap.md,references/config-envelope.md}`
  - `packages/dreamux/package.json`
  - `packages/dreamux/tests/{helpers/command-harness.ts,team-last.test.ts,team-leader-dispatcher-messaging.test.ts,team-leader-status.test.ts,team-mcp-results.test.ts,mcp-result-projections.test.ts,mcp-public-failures.test.ts,official-provider-entries.test.ts}`
  - `packages/plugins/bootstrap/{package.json,README.md,src/index.ts,src/guide.ts,tests/bootstrap.test.ts}`
  - `rush.json`, `common/config/rush/pnpm-lock.yaml`, `docs/{configuration,architecture,development}.md`, and Rush change files under `common/changes/` (`@excitedjs/dreamux`, `@excitedjs/dreamux-plugin-bootstrap`)
  - KB closeout under `.agents/` (`.agents/domains/current-architecture.md`, `dispatcher-orchestration.md`, `dispatcher-skill.md`, `model-facing-writing.md`, `plugins.md`, `repository-operations-and-release.md`, `service-topology.md`, `.agents/product/README.md`, `packages/dreamux/src/service/CLAUDE.md`)
- **Out of scope**:
  - `@excitedjs/dreamux-types`, `@excitedjs/feishu-channel`, `@excitedjs/agent-runtime-*`
  - PR #496 Slice 3 (`dreamux plugin` / `channel add` CLI)
  - Any task ledger, state machine, dated memory-file convention without a reader, or ambient heartbeat mechanism

---

## Verification Plan

1. Monorepo dependency refresh and full build:
   - `node common/scripts/install-run-rush.js update`
   - `node common/scripts/install-run-rush.js build`
   - `node common/scripts/install-run-rush.js smoke-built-cli`
2. Static & type gates:
   - `node common/scripts/install-run-rush.js typecheck`
   - `node common/scripts/install-run-rush.js typecheck:tests`
   - `node common/scripts/install-run-rush.js lint` (ESLint including 700-line cap + Prettier + dependency-cruiser + knip)
3. Full test suite:
   - `node common/scripts/install-run-rush.js test` (including `team-last.test.ts`, `team-leader-dispatcher-messaging.test.ts`, updated `team-leader-status.test.ts`, `bootstrap.test.ts`, `official-provider-entries.test.ts`, `package-boundary-guards.test.ts`, `mcp-tool-descriptions.test.ts`)
4. Release & KB gates:
   - `node common/scripts/install-run-rush.js change --verify --target-branch origin/next --no-fetch`
   - `node .agents/scripts/check.mjs`
   - `node common/scripts/check-internal-content.mjs --tree`
   - `git diff --check`

---

## Known Limitations & Operational Notes

- `team.last` relies on `readRecentActivity`, which returns assistant messages and optional tool names/statuses (not human messages or tool arguments/outputs); it is an on-demand diagnostic read, not a full transcript.
- `team.send` to a busy Codex TeamLeader returns `status: 'appended'` without producing a separate completion callback, and its plaintext may appear on the Team's bound conversation surface; `dispatcher-workflow/SKILL.md` states both facts explicitly.
- Scoping `builtin:bootstrap` to Dispatcher-only means TeamLeaders working directly with the user no longer inherit `.workspace/user.md` / `.workspace/identity.md` and rely on their provider's native memory system instead.
- `trigger=user` on channel input does not prove operator identity in a multi-person trusted group chat; existing host-owned boundary rules remain unchanged.
- Before merging to `next`, verify that the npm package `@excitedjs/dreamux-plugin-bootstrap` (which has a historical alpha on npm) has its active GitHub Actions OIDC trusted-publisher entry configured for `excitedjs/dreamux` / `release.yml`, since public registry metadata does not expose trusted-publisher configuration.
