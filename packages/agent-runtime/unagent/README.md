# @excitedjs/agent-runtime-unagent

External [Dreamux](https://github.com/excitedjs/dreamux) Agent Runtime provider
for [unAgent](https://github.com/unagent-dev/unagent), driving a dedicated
headless `unagent-daemon` subprocess over unAgent's newline-framed JSON-RPC 2.0
Unix socket (or Windows named pipe) protocol. The default export is the neutral
provider factory for `npm:@excitedjs/agent-runtime-unagent`.

## Upstream Compatibility Status

This provider uses unAgent's headless daemon binary (`unagent-daemon` with
`--version`) and the additive `session.options` RPC capability (ephemeral
per-session `systemPrompt`, isolated `mcpServers`, and `skillDirs` on
`session.create` / `session.resume`), shipped in `@unagent/cli@0.1.6+`
([unagent-dev/unagent#3](https://github.com/unagent-dev/unagent/pull/3)).

- **With `@unagent/cli@0.1.6+`**: `unagent-daemon` works headlessly on Linux,
  macOS, and Windows without launching or scraping the Rust TUI.
- **Older builds (`<= 0.1.5`)**: lack the `unagent-daemon` binary, `--version`,
  and the `session.options` capability. Running this provider against an older
  or unpatched daemon fails loudly at startup instead of silently dropping host
  prompt, skill, or MCP configuration.

## Configuration

```json
{
  "id": "unagent",
  "provider": "builtin:unagent",
  "config": {
    "bin": "unagent-daemon",
    "provider": null,
    "model": null,
    "effort": null,
    "data_dir": null,
    "settings": null,
    "profile": null,
    "auto_approve_injected_mcp": false,
    "auto_approve_agent_tools": true,
    "allowed_read_roots": [],
    "approval_mode": "allow-all",
    "extra_args": [],
    "extra_env": {}
  }
}
```

- `bin`: Headless `unagent-daemon` binary path (default `"unagent-daemon"`).
- `provider`: Optional unAgent provider endpoint name from `settings.toml`
  (`[providers.<name>]`, default `null`). Requires `model` to also be set; when
  both are set, the adapter forwards `{ provider, model }` on
  `session.create`/`session.resume` so one Dreamux agent profile can target a
  model across configured providers without editing `settings.toml`. Cross-provider
  selection resolves against the session's active model directory (filtered to
  the startup model plugin), so the target provider must be compatible with that
  plugin and present in the directory.
- `model`: Optional launch model name (default `null`). When `provider` is
  `null`, forwarded as a string choice name (matching `[models.<name>]` or a
  discovered choice, at most 128 characters); when `provider` is set, combined
  into `{ provider, model }`. Ephemeral launch default: does not write back to
  `settings.toml`, and on `session.resume` an existing `model/changed` event in
  the session log takes precedence over both launch `model` and `effort`.
- `effort`: Optional launch reasoning effort override (default `null`, at most
  64 characters), forwarded as `reasoningEffort` on
  `session.create`/`session.resume`. May be set independently of `model` (also
  ignored on `session.resume` if the session log already contains a
  `model/changed` event).
- `data_dir`: Optional `--data-dir` override (`null` uses `$UNAGENT_HOME` or
  `~/.unAgent`).
- `settings`: Optional `--settings` override (`null` uses
  `$UNAGENT_HOME/settings.toml`).
- `profile`: Optional `--profile` JSON path for explicit plugin profiles.
- `auto_approve_injected_mcp`: Opt-in boolean (default `false`). This flag only
  matters in `read-only`/`ask` approval modes; the default `allow-all` posture
  raises no tool approvals at all. In those tighter modes the adapter
  auto-answers unattended prompts so turns never stall waiting on interactive
  TUI input: `true` allows only Dreamux-injected MCP tools
  (`dreamux-<name>.*`), while the default `false` denies them and all other
  unapproved tools. Child/subagent prompts arriving via `agent.event` are
  answered with the child session id so they cannot deadlock the parent.
- `auto_approve_agent_tools`: Boolean (default `true`). Auto-answers `allow`
  (scope `once`) for the exact unAgent multi-agent / detached background
  coordination tool names — `subagent`, `start_agent`, `agent_send`,
  `agent_close`, `background_tasks`, `background_task_output`, and
  `background_task_kill` — so unAgent >= 0.2.0 coordination flows are not
  blocked by the unattended deny policy. These tools are kernel-bounded
  orchestration primitives (agent depth and background-task concurrency caps)
  and do not execute OS commands themselves; the child agents they spawn still
  face the normal approval policy for shell, file, and network tools. Set this
  to `false` to deny the whole set (strictest behavior), though this only
  causes the adapter to reply `deny` to `approval/requested` prompts it
  actually receives (that is, in `ask`/tight modes): under `allow-all` the
  daemon raises no approvals at all, and under `read-only` upstream may
  auto-allow low-risk read-only tools such as an ordinary `subagent` before
  any prompt is raised, so the adapter cannot block those specific calls via
  `approval.respond`. It is independent of `auto_approve_injected_mcp`.
- `allowed_read_roots`: Additional directories the unAgent session may read
  outside its working directory (default `[]`). Relative paths and `~` are
  resolved against the session cwd and empty entries are rejected. The adapter
  always adds the host cache directory `context.paths.cacheDir()` (which holds
  every dispatcher's downloaded channel attachments, such as Feishu
  `feishu-attachments/`), merges and de-duplicates the list, and caps it at the
  unAgent protocol limit of 32 entries. Requires unAgent >= 0.2.2.
- `approval_mode`: Session approval posture sent to unAgent as the ephemeral
  per-session approval policy (default `"allow-all"`). Every value replaces
  the `settings.toml` approval baseline for that session — including its
  `denyTools` list — rather than layering on top of it. `"allow-all"` also
  disables the OS sandbox, mirroring the unattended yolo posture of Claude
  Code (`--dangerously-skip-permissions`) and Codex (`danger-full-access`):
  the session allows all tool calls. Set to `"read-only"` or `"ask"` to
  tighten; in those modes the adapter continues to auto-answer the
  injected-MCP/agent-tool allow lists and denies everything else instead of
  stalling.
- `extra_args`: Trailing raw CLI flags passed verbatim to `unagent-daemon`.
- `extra_env`: Extra environment variables merged into the daemon environment.

## Behavior & Boundaries

- **Session continuity**: Fresh starts call `session.create`; non-null
  `identity.sessionId` calls `session.resume` and fails loudly on mismatch or
  missing session logs (never silently starting fresh).
- **Submission delivery**: When the daemon advertises `turn.steer`
  (`@unagent/cli` with mid-turn steering), a `user`/unlabeled `trigger` is sent
  as `turn.submit` with `delivery: "steer"` and folds into the active turn at
  the next loop boundary; scheduled/completion/agent-task/system triggers are
  sent as `delivery: "followUp"` (next turn). `turn/steered` input ids are folded
  into the active turn so both submissions settle on the single `turn/completed`.
  Older daemons without the capability fall back to plain `turn.submit`
  (follow-up queue).
- **Multi-agent and detached background agents (unAgent >= 0.2.0)**: The
  `subagent` / `start_agent` tools and the `background:true` detached mode,
  plus `background_tasks` / `background_task_output` /
  `background_task_kill`, run under unAgent's own depth and concurrency caps.
  When a background task finishes, unAgent re-injects its result into the parent
  session as a `peer` note, which opens a native turn with no Dreamux
  submission attached. The provider still publishes that turn as
  `turn.result` (with the captured assistant text, or an explicit
  `resultText` on the completion when present) and never settles a Dreamux
  submission for it. The coordination tool approvals are auto-allowed by
  default (see `auto_approve_agent_tools` above); approvals raised by the
  spawned children for shell/file tools keep the existing policy.
- **Image attachments (unAgent >= 0.2.0)**: unAgent 0.2.0 supports image
  attachments end to end (`attachment.put`, `turn.submit.attachments`,
  `image-attachments` capability). Dreamux's neutral runtime contract is
  text-only for now, so this provider does not map structured image input;
  images are not forwarded until the neutral contract gains an attachment
  shape.
- **Host customizations**:
  - `systemPrompt`, `mcpServers`, and `skillSources` (`skillDirs`) are passed
    ephemerally over RPC on `session.create` and re-supplied on `session.resume`
    without mutating `~/.unAgent/settings.toml`, copying skills into the
    workspace or `~/.unAgent/skills`, or persisting credentials into
    `events.jsonl`.
  - Core MCP servers are namespaced as `dreamux-<name>` and run inside
    unAgent's session-scoped `McpHub` (with OS sandbox confinement on Linux via
    `bubblewrap` and macOS via `sandbox-exec`).
  - Core `skillSources` are exposed per session via `skillDirs` (`host:<slug>`
    in unAgent's `# Skills` prompt section, session commands, and `skill` tool).
  - `outputSchema` is passed on `session.create`/`resume` and enforced by the
    daemon (unAgent >= 0.1.8, capability `turn.outputSchema`); older daemons
    fail loudly with `UnsupportedFeatureError`. The daemon validates the final
    JSON with AJV and retries; the adapter serializes the AJV-validated value
    from `turn/completed.outcome.output` as `resultText` (unAgent >= 0.2.2).
  - Ordinary text is emitted as ONE complete `assistant.message` per completed
    `model/message`, with a monotonic process-local unique `unagent-<instance>-msg-*` id. `session.delta` is
    intentionally ignored (its cumulative per-token snapshots flood card
    consumers until Dreamux defines a streaming-text contract);
    `session.compact` maps to `context.compacted` only when
    `progress.phase === 'done'`; private reasoning stays suppressed.
- **Privacy & turn settlement**:
  - Private reasoning (`session.reasoning` notifications and
    `model/message.message.reasoning`) is never forwarded as progress or final
    response text.
  - Submissions settle strictly on `turn/completed` (`completed`, `failed`, or
    `interrupted`), never on `turn.submit` admission or tool calls.
  - Unattended `user-input/requested` prompts are immediately cancelled
    (`unavailable`); child/ask_human prompts relayed via `agent.event` are
    cancelled using the prompt's own session id so they cannot deadlock the
    parent.
- **Cold activity reads**: `readRecentActivity` reads
  `<dataDir>/sessions/<sessionId>/events.jsonl` directly with bounded tail
  scanning and verified opaque cursors.

## Boundary

This package depends only on `@excitedjs/dreamux-types` and
`@excitedjs/dreamux-utils`. It never imports Dreamux Core.
