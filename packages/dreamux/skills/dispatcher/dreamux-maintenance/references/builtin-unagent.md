# Current `builtin:unagent` Config

Accepted `agents[].config` fields, defaults, and meanings. `builtin:unagent`
is implemented by `@excitedjs/agent-runtime-unagent`
(`createUnagentPlugin`) and is always loaded:

- `bin`: non-empty string, default `"unagent-daemon"`; headless daemon
  executable path or name looked up on `PATH`.
- `provider`: string or null, default `null`; optional unAgent provider
  endpoint name (`[providers.<name>]` in `settings.toml`) for cross-provider
  model selection. Requires `model` to also be set (`RuleViolation` if set
  without `model`); combined with `model` into `{ provider, model }` on
  `session.create`/`session.resume`. Resolves against the session's active
  model directory (filtered to the profile's startup model plugin), so the
  target provider must use a compatible model plugin.
- `model`: string or null, default `null`; optional launch model override
  forwarded on `session.create`/`session.resume` (string choice name <= 128
  chars when `provider` is `null`, or `{ provider, model }` when `provider`
  is set). Does not mutate `settings.toml`; on `session.resume`, an existing
  `model/changed` event in the session log takes precedence over both launch
  `model` and `effort`.
- `effort`: string or null, default `null`; optional launch reasoning effort
  override (<= 64 chars) forwarded as `reasoningEffort` on
  `session.create`/`session.resume`. May be set without `model` (also ignored
  on `session.resume` when the session log already records `model/changed`).
- `data_dir`: string or null, default `null`; maps to `--data-dir`; null
  uses `$UNAGENT_HOME` or `~/.unAgent`.
- `settings`: string or null, default `null`; maps to `--settings`; null
  uses `$UNAGENT_HOME/settings.toml`.
- `profile`: string or null, default `null`; maps to `--profile`, an
  explicit plugin-profile JSON path.
- `approval_mode`: `"allow-all"` | `"read-only"` | `"ask"`, default
  `"allow-all"`. An ephemeral per-session policy sent as a host control,
  so it REPLACES the unAgent `settings.toml` approval baseline for that
  session — including its `denyTools` list. `allow-all` also disables the
  OS sandbox and allows every tool call (the unattended yolo posture, like
  built-in Codex and Claude Code). `read-only` and `ask` tighten the
  session; the adapter auto-answers the injected-MCP/agent-tool allow
  lists and replies `deny` to every other `approval/requested` prompt so
  unattended turns never stall.
- `auto_approve_agent_tools`: boolean, default `true`. Auto-answers `allow`
  (scope `once`) for the exact coordination tool names `subagent`,
  `start_agent`, `agent_send`, `agent_close`, `background_tasks`,
  `background_task_output`, and `background_task_kill`. Caveat: setting
  this `false` only makes the adapter reply `deny` to `approval/requested`
  prompts it actually receives — that is, in `ask`/tight modes. Under
  `allow-all` the daemon never asks; under `read-only` the daemon may
  auto-allow low-risk read-only tools (for example an ordinary
  `subagent`) before any prompt is emitted, so the adapter cannot block
  those specific calls via `approval.respond`. Independent of
  `auto_approve_injected_mcp`.
- `auto_approve_injected_mcp`: boolean, default `false`; only relevant in
  `read-only`/`ask` modes (in `allow-all` no approvals are raised). When
  `true`, auto-allows only Dreamux-injected MCP tools
  (`dreamux-<name>.*`); when `false`, those and all other non-allowlisted
  prompts are denied.
- `allowed_read_roots`: string array, default `[]`; extra directories the
  unAgent session may read outside its working directory. Relative paths
  and `~` are resolved against the session cwd, and empty entries are
  rejected. The provider automatically adds
  `context.paths.cacheDir()` (the host cache holding downloaded channel
  attachments such as Feishu `feishu-attachments/`); the merged list is
  de-duplicated and capped at the protocol limit of 32 entries.
- `extra_args`: string array, default `[]`; raw flags passed verbatim to
  `unagent-daemon` after generated arguments.
- `extra_env`: string-to-string map, default `{}`; merged into the daemon
  environment.

## Daemon Version and Capability Requirements

The daemon must advertise the `session.hostControls` capability used for
`provider`/`model`, `effort`, `approval_mode`, and `allowed_read_roots`; older daemons fail startup loudly
with an upgrade diagnostic instead of silently dropping the policy.
Minimum `@unagent/cli` versions:

- `>= 0.2.2`: image-aware Read and `allowedReadRoots`.
- `>= 0.2.4`: image magic sniffing for images behind generic
  `.bin`/extensionless cache names.

An explicit `npm:@excitedjs/agent-runtime-unagent` provider ref uses the
package default factory; the builtin catalog selects
`createUnagentPlugin` for `builtin:unagent`.

## Streaming and Structured Output

`session.delta` is intentionally not forwarded: each completed
`model/message` produces one complete `assistant.message` with a per-instance
`unagent-<instance>-msg-*` id, and private reasoning stays suppressed.
`context.compacted` is emitted only when `progress.phase === 'done'` (using the
native `turnId` when present, or a per-instance `unagent-<instance>-compact-*`
fallback id).
Structured `outputSchema` turns serialize the AJV-validated value from
`turn/completed.outcome.output` as the result text (`@unagent/cli >= 0.2.2`).
