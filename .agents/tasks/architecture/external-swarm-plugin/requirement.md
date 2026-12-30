# Requirement

## Initial request

- Bring Antigravity's native Swarm collaboration model into Dreamux as an **external plugin** (`@excitedjs/dreamux-plugin-swarm`) compiling strictly against `@excitedjs/dreamux-types`, with zero Swarm-specific concepts in Dreamux Core.
- Trigger dynamic MCP tool and skill injection when an inbound message to a TeamLeader matches the activation keyword `swarm it`, so non-Swarm Team conversations incur zero Swarm tool/skill/prompt overhead.
- Deliver the generic Core plugin platform extensions and the external Swarm plugin together in one PR targeting `next`.

## Operator decision after the architecture audit

On replacing an existing Swarm worker to switch runtimes, the operator said:

> 这个特性感觉并不适配 dreamux ，我倾向于删掉。如果需要新成员就拉新的，如果一直用旧成员，我倾向于一直复用而不是现在这种换模型。而且 teamleader 自己其实很难意识到给 teammate 换模型

The operator replied "ok" to the follow-up plan to remove Swarm
`action: "model"` and its sole dependency on Core `ifIdle`, and to apply
audit items A2–A6. That plan selects the main repository as the source and
setup configuration for explicit linked checkouts (A5, Option A), with
`base_ref` resolved in the linked checkout.

On naming inside Dreamux Swarm, the operator ruled:

> 我觉得 dreamux 里的 swarm不应该再用 model 了，应该改成 dreamux 的概念，叫 agent runtime

Accordingly, Swarm replaces `models` / `model` with Dreamux's canonical
`agent_runtimes` / `agent_runtime` terminology across its MCP tool surface,
status/add payloads, persisted member metadata, events, and skill prompt.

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
     - `members.send(name, input)` (non-interrupting peer wakeup / task delivery to a member)
     - `members.close(name, note)` (closes a member through the standard lifecycle and returns the authoritative worktree cleanup result)
     - `submitLeader(input)` (non-interrupting peer wakeup / notice delivery to this Team's TeamLeader)
     - `closed: Promise<unknown>` resolves after durable Team close and child teardown, allowing plugins to release timers and in-memory state.
   - A plugin may set `draft.suppressDefaultMemberChannel` in `teammateLaunch` to omit the built-in member MCP tools, owner-messaging guidance, and automatic completion pushback. This applies when the member is first constructed and when it is reopened.
   - `Dispatcher.hooks.stop` (`SyncHook<[]>`) fires during `DispatcherLifecycle.close()` so plugins stop timers cleanly on host shutdown.
4. **Inbound hook + session-preserving launch refresh (`Team.hooks.leaderInput`)**:
   - Before a TeamLeader submission is handed to the runtime, `team.hooks.leaderInput` runs with `{ source, text, appendInstructions, refreshLaunch }`.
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
   - When an inbound TeamLeader message contains the keyword `swarm it` (case-insensitive word-boundary match, e.g. `/swarm it ...` or `swarm it ...`), the plugin persists `active: true` for that Team, requests `refreshLaunch = true`, and injects:
     - The `swarm` MCP server (`swarm`, `post_message`, `read_board`)
     - The bundled `swarm` Coordinator skill root (and concise instructions telling AGY/other runtimes to use Dreamux's `swarm` MCP server rather than private single-runtime swarm tools)
   - Subsequent turns and daemon restarts keep the Swarm active for that Team without repeating activation.
3. **Swarm capabilities (covering AGY Swarm's portable feature set)**:
   - **Shared append-only message board**: `board.jsonl` with monotonic `#seq`, `post_message({ text, channel? })`, `read_board({ since?, limit?, seqs?, channel?, status? })`.
   - **Addressing & doorbell wakeups**: `@<alias>`, `@<group>` (numbered pool `<name>-1..k`), `@all`, `@#<channel>`, `@coordinator`; explicit warnings for unknown/killed/placeholder mentions (`@name`, `@worker`); `#seq` citations; `[done]` marker support; non-interrupting wakeups via Core `members.send` / `submitLeader`.
   - **Coordinator `swarm` management tool**:
     - `title`: name the swarm.
     - `agent_runtimes`: list available `agent_runtime` capabilities on this Dispatcher.
     - `status`: live table of members (`waiting` / `working` / `stopped` / `killed`, `agent_runtime`, `workspace`, `channels`, `read_seq`, `last_post`, `added_by`, `plan`).
     - `add`: spawn one worker or a sharded group (`n` or `tasks[]`, creating `<name>-1..k`). Validate any explicit `agent_runtime` against configured runtimes. Publish the assignment before launching any shard, deliver each scoped brief in its first turn, and report started and failed aliases on a partial start. Workspaces may be inherited or isolated (`workspace: 'inherit' | 'share'`). Swarm worker launch suppresses the ordinary member channel and requested turn-completion pushback.
     - `kill`: permanently close a worker or `<name>` group and report Core's cleanup outcomes, including the paths of retained checkouts.
     - `channel`: `create` / `list` / `subscribe` / `unsubscribe` / `archive` (everyone sees `main` and their subscriptions, and the coordinator sees all channels). Subscribe from the current board head, keep archived history readable, and default posts and inherited helper channels to unarchived topics.
     - `plan`: write/update structured `plan.json` (`goal`, `tasks`, `threads`) for Overview rendering without needing an LLM narrator.
   - **Worker-scoped Swarm surface**:
     - Workers receive `post_message`, `read_board`, and restricted `swarm` (`status`, `agent_runtimes`, `add` helpers bound to their channels & workspace, `kill` ONLY helpers they added, `channel` subscribe/unsubscribe for self/helpers).
   - **Zero-token deterministic `StallWatchdog`**:
     - Optional/enabled periodic check (unreffed timer, stopped on `team.closed` and `dispatcher.hooks.stop`) detecting when all live workers and coordinator are idle, the swarm is not `[done]`, and there is an unread post or unanswered `@mention`. An author can reply in any channel, and the watchdog skips workers absent from Core’s roster. The watchdog posts one `[stall]` alert citing exact `#seq` to the single member who can unblock it, with backoff/dedup and auto-dormancy after `[done]`.
   - **Published plugin API (`DreamuxPluginApis['swarm']`)**:
     - Emits read-only `board.posted`, `member.updated`, and `plan.updated` events so external Channel/UI plugins (e.g. Feishu) can subscribe without Core knowing Swarm exists.

## Non-goals

- Bridging AGY's private closed-source Language Server `board.jsonl` with Dreamux external runtimes.
- Replacing Core's built-in `teammate.send` outside Swarm (ordinary `teammate.spawn`, blind independent reviews, reopen, and Dispatcher-root TeamMates remain untouched).
- Adding native session `fork` or changing runtime providers to support in-place model switching.
- Allowing Dispatcher-level `swarm it` activation (operator explicitly confirmed Swarm is Team-only: `"没关系，我不希望 dispatcher 能开 swarm"`).

## Constraints and invariants

- Zero Swarm-specific nouns, paths, or special cases in `@excitedjs/dreamux-types` or `@excitedjs/dreamux`.
- `@excitedjs/dreamux-plugin-swarm` imports ONLY `@excitedjs/dreamux-types` (never `@excitedjs/dreamux`).
- No synchronous blocking IO in `packages/*/src/**`; every `src/**` file <= 700 code lines.
- `.dependency-cruiser.cjs`, `knip`, `rush build`, `rush lint`, `rush typecheck:tests`, `rush test`, `node .agents/scripts/check.mjs`, and `git diff --check` must all pass cleanly.
