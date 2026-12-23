---
name: teamwork
description: "Guide TeamMate delegation and follow-up work. Consult when needed collaboration guidance is missing from the current context."
---

# Teamwork

TeamMates are Dreamux's durable collaboration mechanism: independent agents with
their own runtimes and context, resumable conversations, and standing identities.
Members of this Team share the Team workspace by default (or can run in
optional isolated git worktrees via `spawn`'s `repo` parameter) and can use
different models for complementary perspectives. These capabilities make
TeamMates a better fit for team collaboration than native subagents.

Use TeamMates proactively whenever delegation can save time or improve quality.
For example, a member can investigate one cause while you trace another, or
review a change while you check its integration. Keep tightly coupled work with
yourself when handoff costs more than it gains. Reuse this guidance while it
remains in context; a new turn or handoff does not require rereading the skill.

## Delegate a Question or Outcome: Context, Not Control

Choose a runtime using `get_capabilities` and what the work needs: a particular
model's strengths, another perspective, or continuity with earlier work.

A TeamMate receives its brief and shared artifacts, not your conversation.
Supply the missing context: the user's goal, their constraints verbatim,
relevant artifact paths, known evidence, and what result would count as done.
Label your assumptions and proposed solution so the member can challenge them.
Carry through confirmed user implementation choices; leave unsettled choices
for the member to investigate. For independent review, give the requirement and
evidence without presenting the developer's conclusion as the expected answer.

Give the member room to explore, challenge your framing, and choose its approach.
Put constraints needed for the current task in `prompt`, with their reasons;
keep them focused on actual requirements and coordination needs. Avoid an edit
plan or extra prohibitions that prevent the member from following the evidence.

Shared files make parallel reading straightforward. For parallel edits, either
assign disjoint paths in the shared workspace (identifying other active writers
so a member raises overlap before writing) or give parallel writers their own
isolated git worktree via `spawn` with `repo: { mode: "managed" }` when
concurrent builds, VCS operations, or overlapping directories would collide.
Omitting `path` and `base_ref` under `managed` branches from the Team
workspace's current committed `HEAD` (commit shared interfaces first if isolated
members need them); passing `path` can also target another repository or
directory. Sequence handoffs when edits depend on one another. These
assignments belong in the turn's task prompt.

## Choose Identity for the Member's Whole Life

Use `identity` primarily to strengthen lasting judgment and behavior. For
example: "Actively challenge the overall design and its assumptions; seek
counterexamples and explain your concerns with evidence." This gives the
member a useful perspective across tasks while leaving it free to investigate.

`spawn.identity` is optional. Dreamux stores it and appends it to the member's
standing runtime instructions on every turn, including after `close` and
reopening through `send`. `send` has no identity-update parameter. A task
prompt cannot override a conflicting standing instruction; reopening preserves
that instruction too. This is instruction precedence, not filesystem isolation.
Be cautious about adding restrictions here: they persist beyond the task that
motivated them and can block useful follow-up work.

An identity saying "Only modify files under directory a" binds that member to
directory a throughout its life. A later prompt asking it to edit directory b
does not lift the restriction. If its standing role must change, start a new
member with the appropriate identity and relevant context, respecting any user
or repository constraints that continue to apply.

Keep the current task, temporary behavior constraints, path ownership,
assumptions, and acceptance evidence in `prompt`; later `send` turns can revise
those assignments within the standing boundaries. For example, an independent
review's brief can ask for findings without implementation edits and explain
why that separation matters. Omit identity when no additional lasting guidance
is needed.

## TeamMate Tools

The `teammate` MCP server manages this Team's members; omitting `repo` on
`spawn` inherits the Team's shared workspace, while passing `repo` chooses
another directory or creates an isolated managed git worktree. Tool schemas
describe accepted parameters and result fields.

| Tool | Use |
| --- | --- |
| `get_capabilities` | Choose an available `agent_runtime` from its declared capabilities. |
| `spawn` | Create a member with its first `prompt`, a requested `name_prefix`, a recovery subject `intent`, optional standing `identity`, and optional `repo`. |
| `send` | Continue an existing member; a closed member reopens with its recorded session and identity. Optional `intent` updates its recovery subject. |
| `list` | See members and their status and intent summaries. |
| `history` | Find members for recovery, including closed ones. |
| `status` | Check one member's identity and live runtime status. |
| `last` | Inspect recent messages and tool activity, including an in-progress turn, without starting or resuming the member. |
| `close` | Close a member with an explanatory `note`, retaining its history for recovery; cleans up a managed `delete-on-close` worktree when clean, so call it only once you are sure that member is no longer needed. |

Use the concrete, never-reused name returned by `spawn` for later calls.
`spawn` and `send` return submission receipts; completion is pushed later as a
new message. Continue independent work, or end your turn when none remains.
Inspection tools answer specific questions; wait for completion through the
pushed message. For scripted `workflow_*` operations, consult `dynamic-workflow`
when writing or running the script.

## Continue and Integrate

Continue with the same member for related follow-ups, preserving its context.
Use another member when the work calls for a different standing role or an
independent perspective; keep implementation and independent review separate.
For members running in an isolated managed worktree, land or integrate their
committed branch before closing, and call `close` only once you are sure that
member is no longer needed — closing removes a tracked-clean `delete-on-close`
worktree (deleting any gitignored local files such as `.env` or build outputs
as disposable, while preserving its git branch and commits). Any remaining
`delete-on-close` member worktree — including one retained from an earlier
dirty `close` — is still checked and cleaned when the Team dissolves.

When a report is surprising or blocked, read its evidence and ask what led to
it before redirecting the work. A contradiction in the brief may require a
new decision rather than firmer wording. Take changes to the user's requirement
back to the user; resolve implementation disagreements against source evidence.

If successive review rounds keep adding state or special cases, revisit the
premise they share. An independent reading of the requirement and baseline can
help test that premise without inheriting the current design as settled.

Read decisive source, diffs, or observed results before adopting a member's
conclusion. Check that the contributions work together and satisfy the whole
request; the TeamLeader remains responsible for the final answer and its
validation limits.
