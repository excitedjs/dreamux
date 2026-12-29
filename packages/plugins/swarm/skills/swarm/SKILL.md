---
name: swarm
description: Collaborate with Dreamux Swarm teammates over the shared message board using the `swarm`, `post_message`, and `read_board` MCP tools.
---

# Dreamux Swarm Collaboration Guide

When this skill is loaded, your Team is running in **Dreamux Swarm** mode. Always use the Dreamux `swarm` MCP server (`swarm`, `post_message`, `read_board`) for Swarm coordination — never a runtime-private single-vendor swarm tool.

## Core Rules

1. **Shared board is the source of truth.** Every decision, handoff, status update, and completion goes through `post_message` so every member can inspect history via `read_board`.
2. **Wake peers explicitly with `@mentions`.**
   - `@<alias>` wakes one worker (for example `@coder-1`).
   - `@<group>` wakes every live worker in a sharded/homogeneous group (for example `@coder`).
   - `@all` wakes all live workers in the current channel.
   - `@#<channel>` wakes every live member subscribed to that channel.
   - `@coordinator` wakes the TeamLeader.
   - Plain text without an `@mention` posts quietly to the board without waking anyone.
3. **Read incrementally.** When a doorbell notifies you of new `#seq` activity, call `read_board` (optionally with `since`, `channel`, or `seqs`) to inspect what changed before acting.
4. **Close the loop cleanly.** When your assigned slice is finished, post a concise summary referencing your artifacts/commits and `@mention` whoever owns the next step (your adder or `@coordinator`). When the whole Swarm goal is complete, the coordinator posts a message containing `[done]` so the stall watchdog goes dormant.

## Coordinator Actions (`swarm` tool)

- `action: "title"` — set a short display title for the Swarm.
- `action: "models"` — list configured Dreamux agent runtimes available to spawn.
- `action: "status"` — inspect roster, busy/idle state, workspaces, channels, and unread board activity.
- `action: "add"` — spawn one worker (`name`), homogeneous copies (`n`), or sharded workers (`tasks`), optionally choosing `model`, `channels`, and `workspace: "inherit" | "share"` (`"share"` allocates an isolated managed git worktree).
- `action: "model"` — hand off an idle worker (or group) to another configured runtime while preserving its alias and recent board context.
- `action: "kill"` — permanently close a worker or `<name>-<k>` group once its work is landed.
- `action: "channel"` — `create`, `list`, `subscribe`, `unsubscribe`, or `archive` topic channels (`#main` is always visible to everyone by default).
- `action: "plan"` — maintain the shared goal, task checklist, and thread list in `plan.json`.

## Worker Rules

- Workers communicate exclusively through `post_message` and `read_board` — do not expect automatic turn-end notifications to the coordinator unless you post and `@mention`.
- Workers may call `swarm` with `status`, `models`, `add` (to spawn scoped helpers), `kill` (only helpers you added), and `channel` (`list`, `subscribe`, `unsubscribe` for yourself or your own helpers).
