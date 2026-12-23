---
name: dreamux-maintenance
description: "Dreamux host operation notes. Load when diagnosing or operating dreamux serve, uninstall, daemon startup (including Windows user Scheduled Tasks), doctor/status results, Dispatcher health, missing replies, stuck turns, Workflow run state, cron job stores, restart behavior, current config/state/run/log paths, plugins, bundled-skill injection, Feishu access policy, runtime app-server readiness, a Dreamux upgrade, or post-restart recovery."
---

# Dreamux Maintenance

## Scope And Authorization

- Use Dreamux-owned surfaces first: `dreamux doctor`, `dreamux status`,
  Dispatcher status, admin socket behavior, and logs under `~/.dreamux/logs/`.
- Separate submit, execution, completion delivery, and visible Channel delivery.
  A submitted turn or inbound message does not prove that a final reply reached
  the operator.
- Before changing config, state, a service unit, PATH, environment, runtime
  auth, or the installed package, require explicit operator intent naming the
  target Dispatcher and exact operation. Load the routed owner before planning
  a file or field change.
- Run the self-upgrade procedure only for explicit upgrade intent. Its
  supported path installs the target, handles its changelog and config
  migrations, repairs doctor failures, and only then performs notification
  restart. Ordinary restart permission is not upgrade permission.

## Secret Safety

- Never print or relay an unredacted config, `app_secret`, `extra_env`, token,
  captured service environment, or complete provider config to a broad Channel.
- Report sanitized field names and outcomes. Keep private paths, ids,
  credentials, environment values, and incident details on an operator-private
  surface.
- Never guess a Dispatcher id, config path, state path, provider schema, or
  managed-service identity.

## Common Diagnostic Sequence

1. Confirm the target Dispatcher, the operator's requested outcome, and the
   available reply surface.
2. Identify the failing boundary: Channel ingress, Dispatcher acceptance,
   runtime execution, TeamMate completion delivery, visible Channel egress, or
   host/service lifecycle.
3. Read the single routed reference whose `Read when` condition matches. Load
   more than one only when the task genuinely crosses those owners.
4. Inspect Dreamux-owned status, doctor output, admin behavior, and narrowly
   relevant logs without exposing secrets. Treat logs as diagnostics, not
   durable state.
5. Before mutation, restate the exact authority, owner, verification step, and
   any recovery path the routed owner requires. Stop when a required identity or
   owner-required condition is unproven.

## Task Routing

| Task | Read when | Reference |
|---|---|---|
| Service lifecycle, Workflow run state, cron jobs, Team intent/dissolve, and reply diagnosis | Diagnosing `dreamux serve`, planning `dreamux uninstall`, daemon startup, Windows named-pipe IPC, the packaged Windows service entry and Task Data, forced Windows stop, doctor/status results, Dispatcher health, missing replies, stuck turns, Workflow run records or journals, cron job stores, restart behavior, Team intent from session titles, managed worktree creation or a refused existing worktree path, active or cleanup-pending Team dissolve and member worktree cleanup, current state/run/log paths, bundled-skill injection, or runtime app-server readiness. | [Service lifecycle](references/service-lifecycle.md) |
| Managed Dreamux self-upgrade | The operator explicitly requests a Dreamux upgrade, or an injected restart notice requires the resumed upgrade report. | [Self-upgrade](references/self-upgrade.md) |
| Host config envelope | Inspecting or safely editing the current `config.json` envelope, path authority, `plugins[]`, Dispatcher/agent/channel wiring, runtime descriptions, tags or developer instructions, or an opaque external provider or plugin config. | [Config envelope](references/config-envelope.md) |
| Built-in bootstrap plugin | Enabling `builtin:bootstrap`, or diagnosing its `.workspace/identity.md`, `user.md`, `memory.md`, and `bootstrap.md` files and what the Dispatcher receives from them. | [Built-in bootstrap](references/builtin-bootstrap.md) |
| Built-in Codex config | Inspecting or changing the current `builtin:codex` Agent Runtime provider config. | [Built-in Codex](references/builtin-codex.md) |
| Built-in Claude Code config | Inspecting or changing the current `builtin:claude-code` Agent Runtime provider config. | [Built-in Claude Code](references/builtin-claude-code.md) |
| Built-in unAgent config | Inspecting or changing the current `builtin:unagent` Agent Runtime provider config, approval modes, read roots, daemon version/capability requirements, or streaming behavior. | [Built-in unAgent](references/builtin-unagent.md) |
| Built-in Feishu configuration and state | Inspecting or changing `builtin:feishu` credentials or opt-in COT reasoning, or diagnosing Channel-owned routing, peer-bot trust, and extension state. | [Built-in Feishu](references/builtin-feishu.md) |
| Feishu access V3 | Diagnosing Feishu access policy or safely editing current V3 `access.json`, including trusted chats and `/introduce`. | [Feishu access V3](references/feishu-access-v3.md) |

## Reporting

- Report the exact interface, target Dispatcher/service, sanitized error,
  verified state, changes made, and whether retrying is safe.
- Use the provider reply tool when visible Channel delivery is required.
  Assistant text alone is not Channel delivery.
- Preserve logs unless the operator explicitly requests bounded cleanup.
- For an upgrade, follow the four-step flow and original-Channel reporting
  contract in the self-upgrade reference.
