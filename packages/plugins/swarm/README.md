# @excitedjs/dreamux-plugin-swarm

External Dreamux plugin providing shared-message-board Swarm collaboration across any configured Dreamux agent runtime.

## Activation

Send a message containing the phrase `swarm it` (word-boundary, case-insensitive) to any TeamLeader. The plugin activates for that Team, refreshes the TeamLeader's runtime while preserving its durable `session_id`, and injects the `swarm` MCP server and `swarm` skill. Teams that never invoke `swarm it` pay zero prompt or tool overhead.

## Capabilities

- **Shared append-only board (`board.jsonl`)**: monotonic `#seq` posts via `post_message` and incremental reads via `read_board` (`since`, `limit`, `seqs`, `channel`, `status`).
- **Mention doorbell**: `@<alias>`, `@<group>`, `@all`, `@#<channel>` (except `@#main`, which uses `@all`), and `@coordinator` wake targeted recipients with the full post body (up to 4,000 chars) and advance their read cursor automatically.
- **Swarm roster (`swarm`)**: `title`, `agent_runtimes`, `status`, `add` (single, homogeneous `n`, sharded `tasks[]`, `agent_runtime`, `workspace: 'inherit' | 'share'`), `kill` (single or group), `channel` (`create`, `list`, `subscribe`, `unsubscribe`, `archive`), and `plan` (`plan.json`).
- **Assignments and cleanup**: `add` publishes the assignment before starting any shard and reports started and failed aliases if the group partially starts. `kill` returns Core’s cleanup state and path for each worker it closes, including retained checkouts with dirty or unmerged work.
- **Worker isolation & recursive helpers**: Swarm workers suppress Dreamux's default member-to-owner reporting channel and use only the shared board; workers may spawn helpers (`added_by`) and kill only their own helpers.
- **Zero-token stall watchdog**: deterministic timer monitors all-idle stalls without consuming model tokens and wakes the single responsible member with `[stall]`.
- **Read-only Plugin API**: publishes `DreamuxPluginApis['swarm']` (`subscribe(listener)`) for external UI or observability plugins.

## Configuration

Optional `plugins[]` config entry:

```json
{
  "ref": "npm:@excitedjs/dreamux-plugin-swarm",
  "config": {
    "stallCheckIntervalMs": 30000,
    "stallIdleThresholdMs": 120000,
    "stallCooldownMs": 300000
  }
}
```
