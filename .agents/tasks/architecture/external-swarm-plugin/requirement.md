# Requirement

## Initial request

- Bring Antigravity's native Swarm collaboration model into Dreamux as an **external plugin** (`@excitedjs/dreamux-plugin-swarm`) compiling strictly against `@excitedjs/dreamux-types`, with zero Swarm-specific concepts in Dreamux Core.
- Trigger dynamic MCP tool and skill injection when an authorized TeamLeader input matches the activation keyword `swarm it`, so non-Swarm Team conversations incur zero Swarm tool/skill/prompt overhead.
- Deliver the generic Core plugin platform extensions and the external Swarm plugin together in one PR targeting `next`.

## Operator decision after the architecture audit

The operator approved the following behavior for Dreamux Swarm.

- Reuse an existing worker when the same worker should continue. Add a
  new worker when the task needs a new member. Remove the runtime
  replacement action and Core's idle-only close option that supported it.
- For B3, select option b. A Channel user message or a Dispatcher
  `team.create` or `team.send` prompt may activate Team Swarm. Subordinate
  `teammate.send`, Team cron, and plugin `submitLeader` inputs may not
  activate it.
- Use Dreamux's agent runtime terminology. Require `add.agent_runtime` and
  remove Swarm's `action: "agent_runtimes"`. The coordinator discovers
  available runtime IDs through `teammate.get_capabilities`.
- Use the main repository as the source and setup configuration for an
  explicit linked checkout, with `base_ref` resolved in the linked
  checkout. This was A5, option A, in the prior audit.
- Keep AGY semantics for `add` announcements and `channel list`:
  - `add` assignment posts address only the newly spawned worker(s) and do
    not trigger doorbells for other `@mentions` cited as future handoff
    instructions inside the brief.
  - `channel list` returns all channels (description, archived state, and
    subscribers) for both the coordinator and workers; channels scope the
    default `read_board` view rather than hiding channel metadata.
- Remove the standing repository rule requiring confirmed operator rulings to
  quote the operator's actual words verbatim across `CLAUDE.md`/`AGENTS.md`,
  `dev-workflow`, and `engineering-whitepaper`, while keeping the rule that
  confirmed decisions are recorded accurately at the scope given without
  broadening. Keep this policy update bundled in this PR.

## Desired behavior

### Part A — Runtime-neutral Dreamux plugin platform extensions (`@excitedjs/dreamux-types` + `@excitedjs/dreamux`)

1. **Plugin MCP server injection (`LaunchDraft.mcpServers`)**:
   - Any plugin tapping `dispatcher.hooks.launch`, `team.hooks.leaderLaunch`, or `dispatcher.hooks.teammateLaunch` may register one or more `PluginMcpServer` definitions (`name`, `tools[]` with JSON Schema descriptors + async `execute` handlers).
   - Core validates server names and tool catalogs at launch time (rejecting name collisions with built-in servers or other taps, isolating failing taps per existing `launchDraftTaps` rules) and serves them through Core's existing `McpLeaseRegistry` + stdio shim without any Swarm-specific code.
2. **Launch identity context**:
   - `team.hooks.leaderLaunch` passes `{ leaderName: string }` alongside `LaunchDraft`.
   - `dispatcher.hooks.teammateLaunch` passes `{ teamId: string | null; name: string }` alongside `LaunchDraft`.
   - Plugins can bind authoritative sender identity into per-agent MCP delegates without trusting model-supplied sender arguments.
3. **Controlled Team plugin capability port (`Team.members`, `Team.submitLeader`, `Team.closed`, `Dispatcher.hooks.stop`)**:
   - `Team` exposes narrow, capability-first operations for plugins:
     - `members.list()` (roster summaries with status, runtime status, agent runtime, workspace path, branch)
     - `members.runtimes()` (configured runtime capabilities available on this Dispatcher)
     - `members.spawn(input)` creates a Team member with optional `agentRuntime`, `repo`, `identity`, and `reminder`. Its optional `onCreated` callback lets a plugin bind the new identity before `teammateLaunch`.
     - `members.send(name, input)` (non-interrupting peer wakeup / task delivery to a member, with optional `activeOnly`)
     - `members.close(name, note)` (closes a member through the standard lifecycle and returns the authoritative worktree cleanup result)
     - `submitLeader(input)` (non-interrupting peer wakeup / notice delivery to this Team's TeamLeader)
     - `closed: Promise<unknown>` resolves after durable Team close and child teardown, allowing plugins to release timers and in-memory state.
   - A plugin may set `draft.suppressDefaultMemberChannel` in `teammateLaunch` to omit the built-in member MCP tools, owner-messaging guidance, and automatic completion pushback. This applies when the member is first constructed and when it is reopened.
   - `Dispatcher.hooks.stop` (`SyncHook<[]>`) fires during `DispatcherLifecycle.close()` so plugins stop timers cleanly on host shutdown.
4. **Inbound hook + session-preserving launch refresh (`Team.hooks.leaderInput`)**:
   - Before a TeamLeader submission is handed to the runtime, `team.hooks.leaderInput` runs with `{ origin, source, text, appendInstructions, refreshLaunch }`. `origin` is assigned by the caller path and identifies Channel, Dispatcher, member, cron, or plugin input.
   - A tap may append turn-scoped instructions and/or set `refreshLaunch = true`.
   - When `refreshLaunch` is requested:
     - If the TeamLeader runtime has not started yet, Core simply recomputes `teamLeaderOptions` (re-running `leaderLaunch`) and starts normally with the new MCP servers, skill sources, and system prompt.
     - If the TeamLeader runtime is live, Core waits for admitted turns to settle while ordinary inputs can continue, recomputes `teamLeaderOptions`, and replaces the idle runtime. The next generation resumes the persisted `session_id` with the refreshed MCP servers, skills, and prompt. Teardown events from the retiring runtime must not end the new turn's conversation activity.
   - Works uniformly across all 5 runtime providers (`codex`, `claude-code`, `antigravity`, `pi`, `unagent`) with zero runtime-specific branches in Core.

### Part B — External Swarm plugin (`packages/plugins/swarm`, `@excitedjs/dreamux-plugin-swarm`)

1. **Pure external plugin packaging**:
   - Compiles against `@excitedjs/dreamux-types` only (never imports `@excitedjs/dreamux`).
   - Published independently (`shouldPublish: true` in `rush.json`, bootstrapped on npm with OIDC trusted publishing) and omitted from `@excitedjs/dreamux`'s runtime `dependencies` (referenced in `devDependencies` for E2E integration tests) so operators install and enable `npm:@excitedjs/dreamux-plugin-swarm` on demand.
   - Durable state stored strictly under `ServerHost.stateDir` (`~/.dreamux/state/plugins/swarm/<dispatcherId>/<teamId>/`): `board.jsonl`, `swarm.json` (title, active flag, roster alias map, channels, read cursors, `added_by` ownership), and `plan.json` (overview plan).
2. **Dynamic `swarm it` activation**:
   - Inactive Teams receive zero Swarm MCP tools, zero Swarm skills, and zero Swarm prompt instructions.
   - When a Channel user message or a Dispatcher Team prompt contains the keyword `swarm it` (case-insensitive word-boundary match, e.g. `/swarm it ...` or `swarm it ...`), the plugin persists `active: true` for that Team, requests `refreshLaunch = true`, and injects:
     - The `swarm` MCP server (`swarm`, `post_message`, `read_board`)
     - The bundled `swarm` Coordinator skill root (and concise instructions telling AGY/other runtimes to use Dreamux's `swarm` MCP server rather than private single-runtime swarm tools)
   - Subsequent turns and daemon restarts keep the Swarm active for that Team without repeating activation.
3. **Swarm capabilities (covering AGY Swarm's portable feature set)**:
   - **Shared append-only message board**. `board.jsonl` holds monotonic `#seq` posts. The default worker view includes `#main`, subscriptions, the worker’s own posts, and cross-channel mentions addressed to it.
   - **Addressing and doorbell wakeups**. `@<alias>`, `@<group>` (numbered pool `<name>-1..k`), `@all`, `@#<channel>`, `@coordinator`; explicit warnings for unknown/killed/placeholder mentions (`@name`, `@worker`); `#seq` citations; `[done]` marker support; non-interrupting wakeups via Core `members.send` and `submitLeader`. For a tracked channel send unread posts through the mention when the formatted text fits within 4,000 characters. For an unsubscribed channel send the triggering post and keep past mentions visible in board reads. For an over-limit wakeup, send the bounded current post with a read hint and leave the unread gap. Cursors track contiguous reads only, in the coordinator view or a worker’s subscribed channels.
   - **Coordinator `swarm` management tool**:
     - `title`: name the swarm.
     - `status`: live table of members (`waiting` / `working` / `stopped` / `killed`, `agent_runtime`, `workspace`, `channels`, `read_seq`, `last_post`, `added_by`, `plan`).
     - `add`: spawn one worker or a sharded group (`n` or `tasks[]`, creating `<name>-1..k`). Require a non-empty `agent_runtime` and validate it against configured runtimes before creating any member. Publish the assignment before launching any shard (addressing only the newly spawned shard aliases — `@mentions` referenced as instructions inside the brief do not send doorbells), deliver each scoped brief in its first turn, and report started and failed aliases on a partial start. Workspaces may be inherited or isolated (`workspace: 'inherit' | 'share'`). Swarm worker launch suppresses the ordinary member channel and requested turn-completion pushback.
     - `kill`: permanently close a worker or `<name>` group and report Core's cleanup outcomes, including the paths of retained checkouts. Close borrowers before their worktree owners in a group.
     - `channel`: `create` / `list` / `subscribe` / `unsubscribe` / `archive`. `list` returns all channels with descriptions, archived flags, and subscribers for both coordinator and workers (matching AGY); default `read_board` views show `main` and a worker's subscriptions while the coordinator sees all channels. Subscribe from the current board head, keep archived history readable, and default posts and inherited helper channels to unarchived topics.
     - `plan` reads or replaces the whole Overview plan. The writable fields are `goal` (`{ title, line? }` or `null`), `tasks` (worker name to description), and `threads` (outcome groups with `id`, `title`, optional `goal`, and task names).
   - **Worker-scoped Swarm surface**:
     - Worker launch gives the scoped Swarm tools and the worker’s runtime ID in its prompt. Workers can add helpers with an explicit runtime, close only helpers they added, and list, subscribe, or unsubscribe channels for themselves and their helpers. Workers close unneeded helpers before their final `[done]`.
   - **Zero-token deterministic `StallWatchdog`**:
     - An unreffed timer checks all-idle rounds for unanswered mentions and unread plain posts. It prompts the coordinator if the round has neither but still needs a next step or closure. A worker alert can escalate once to the coordinator after cooldown if there is no new real post. A coordinator `[done]` marker at the start of a `#main` post closes that round.
   - **Published plugin API (`DreamuxPluginApis['swarm']`)**:
     - Emits read-only `board.posted`, `member.updated`, and `plan.updated` events so external Channel/UI plugins (e.g. Feishu) can subscribe without Core knowing Swarm exists.

## Non-goals

- Bridging AGY's private closed-source Language Server `board.jsonl` with Dreamux external runtimes.
- Replacing Core's built-in `teammate.send` outside Swarm (ordinary `teammate.spawn`, blind independent reviews, reopen, and Dispatcher-root TeamMates remain untouched).
- Adding native session `fork` or changing runtime providers to support in-place model switching.
- Activating Swarm in the Dispatcher Agent’s own conversation. Swarm belongs to a Team.

## Constraints and invariants

- Zero Swarm-specific nouns, paths, or special cases in `@excitedjs/dreamux-types` or `@excitedjs/dreamux`.
- `@excitedjs/dreamux-plugin-swarm` imports ONLY `@excitedjs/dreamux-types` (never `@excitedjs/dreamux`).
- No synchronous blocking IO in `packages/*/src/**`; every `src/**` file <= 700 code lines.
- `.dependency-cruiser.cjs`, `knip`, `rush build`, `rush lint`, `rush typecheck:tests`, `rush test`, `node .agents/scripts/check.mjs`, and `git diff --check` must all pass cleanly.
