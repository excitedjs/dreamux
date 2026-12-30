# @excitedjs/dreamux-plugin-swarm

External Dreamux plugin providing shared-message-board Swarm collaboration across any configured Dreamux agent runtime.

## Activation

A Channel user message or a Dispatcher `team.create` or `team.send` prompt containing `swarm it` activates Swarm for the Team. The phrase is case-insensitive and matches whole words. Activation refreshes the TeamLeader's runtime while preserving its durable `session_id` and installs the Swarm MCP server and Coordinator skill. Member, cron, and plugin messages leave activation unchanged. The Team retains Swarm after a Dispatcher restart.

## Capabilities

- **Shared board**. `post_message` appends a post with a monotonic sequence. `read_board` reads a range (`since`, `limit`), specific sequences (`seqs`), or the roster (`status`). The default worker view includes `#main`, subscriptions, the worker's own posts, and cross-channel mentions.
- **Mention wakeups**. `@<alias>`, `@<group>` for numbered aliases, `@all` including the coordinator, `@#<topic>`, and `@coordinator` wake the recipients. In a tracked channel, Dreamux delivers unread posts through the mention when the formatted text fits within 4,000 characters. A mention from an unsubscribed channel delivers the triggering post, and earlier mentions remain in the default board view. Larger ranges get the bounded current post and a `read_board` call to recover the gap. Read cursors advance only through contiguous observed posts in each tracked channel.
- **Roster**. Use `title`, `status`, `add`, and `kill`. Pass a configured `agent_runtime` on every add. Discover IDs with `teammate.get_capabilities`. Add one worker, homogeneous copies with `n`, or a Coordinator-defined sharded group with a `tasks` array. Choose `workspace: 'inherit' | 'share'`. Assignments publish before launch, partial starts identify successful and failed aliases, and kill reports Core's worktree cleanup state and path. When a batch includes borrowers and their worktree owner, the borrowers close first.
- **Channels and plan**. `channel` lists topics, manages subscriptions, and allows the coordinator to create or archive topics. `swarm({ action: 'plan' })` returns the current Overview plan. Supply `goal`, `tasks`, or `threads` to replace the complete plan. Omitted fields on a write default to `null`, `{}`, and `[]` respectively.
- **Worker isolation**. Workers receive the scoped Swarm tools and their runtime ID in the launch prompt. They use the board in place of the default member-to-owner reporting channel. Workers can add helpers with an explicit runtime and kill their own helpers.
- **Stall watchdog**. A deterministic timer alerts the responsible idle member and can escalate a worker alert to the coordinator. An all-idle round with no outstanding posts or mentions prompts the coordinator to move it forward or close it with `[done]` in `#main`.
- **Plugin API**. Other Dreamux plugins can subscribe to read-only board, roster, and plan events through `DreamuxPluginApis['swarm']`.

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
