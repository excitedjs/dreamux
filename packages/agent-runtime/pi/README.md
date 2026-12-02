# @excitedjs/agent-runtime-pi

External [Dreamux](https://github.com/excitedjs/dreamux) Agent Runtime provider
for the Pi coding agent CLI (`@earendil-works/pi-coding-agent`, binary `pi`).
The default export is the neutral provider factory for
`npm:@excitedjs/agent-runtime-pi`.

Each agent runs in its own long-lived `pi --mode rpc` subprocess supervised via
strict LF JSONL framing over stdin/stdout. The provider requires Pi `1.1.0` or
later (the release introducing `agent_settled.aborted` on top of built-in MCP
and RPC `prompt` `disposition`). Authentication, model catalogs, and CLI
updates belong to the operator's `pi` installation (`~/.pi/agent/`).

## Configuration

```json
{
  "id": "pi",
  "provider": "npm:@excitedjs/agent-runtime-pi",
  "config": {
    "bin": "pi",
    "model": null,
    "effort": null,
    "extra_args": [],
    "extra_env": {}
  }
}
```

- `bin`: Pi CLI binary path (default `"pi"`).
- `model`: Optional non-empty string mapped to `--model` ahead of `extra_args`.
- `effort`: Optional non-empty string mapped to `--thinking` ahead of
  `extra_args`.
- `extra_args`: Raw trailing CLI arguments passed verbatim to `pi` (do not pass
  `--no-session`; Dreamux requires persistent sessions and rejects ephemeral
  startups).
- `extra_env`: Extra environment variables merged into the child environment.

Core-supplied customizations are applied additively without mutating the
workspace or `~/.pi/agent/`:

- **MCP servers** are registered for the live session with `exposure: "direct"`
  under the `dreamux-` server namespace (`dreamux-<name>`, for example
  `dreamux-teammate`, `dreamux-team`, `dreamux-cron`,
  `dreamux-channel-feishu`) through a static extension bundled in this package
  (`-e`), reading server descriptors from child environment
  (`DREAMUX_PI_MCP_SERVERS`) so lease tokens never touch disk and Core servers
  do not collide with user-configured `mcp.json` names such as `cron`.
- **Skills** are added via repeatable `--skill <path>` flags.
- **System prompt** uses `systemPrompt.append` (XML-escaped `<system-reminder>`
  blocks passed via `--append-system-prompt`), preserving Pi's native base
  prompt.
- **Structured output (`outputSchema`)** uses Pi's official terminating-tool
  extension pattern (`examples/extensions/structured-output.ts`): when
  `outputSchema` is supplied at runtime creation, the bundled extension
  registers `dreamux_structured_output` with
  `constrainedSampling: { type: "json_schema", strict: "prefer" }` and
  `terminate: true` (reading `DREAMUX_PI_OUTPUT_SCHEMA` from child env, wrapping
  non-object root schemas into `{ value: ... }` while hoisting `$defs` /
  `definitions` and unwrapping on execution). Pi validates tool arguments via
  `@earendil-works/pi-schema` before `execute()` runs; turns that end without a
  successful `dreamux_structured_output` call fail loudly.

Unattended extension UI dialogs (`select`, `confirm`, `input`, `editor`) are
cancelled immediately over RPC during live runs; a blocking dialog emitted
during `session_start` before RPC stdin becomes ready fails startup loudly.

## Known Limitations

- **Mid-session extension session switches**: Pi RPC does not emit a
  session-switch event when an optional custom extension calls
  `ctx.newSession()` or `ctx.switchSession()` (for example Pi's optional
  `/handoff` example extension). Dreamux retains the session identity captured
  at startup.
- **Background `entry_appended` token usage**: Live `token.usage` seeds
  cumulative totals from `get_session_stats` at startup and accumulates
  streamed `message_end` (assistant and `toolResult`) plus `compaction_end`
  usage. Standalone background `usage` entries forwarded by Pi via
  `entry_appended` (such as cache warming) are currently ignored during live
  runs and are reflected on the next restart via `get_session_stats`.
- **Custom extension queue/hook races during `interrupt()`**: Pi's RPC protocol
  does not clear pending queues atomically inside `abort` and does not assign
  message IDs to `prompt` / `clear_queue` queue entries. Under default Pi usage
  interrupts clear queued submissions reliably, but with custom Pi extensions
  two narrow protocol-boundary races remain: (1) an already-written prompt
  delayed inside a custom async `input` hook may enqueue after `abort` reaches
  Pi and be consumed if another custom extension immediately launches a
  continuation turn inside `agent_settled` before `abort` replies; and (2) an
  `input` hook that rewrites submitted text or an extension that injects an
  identical-text queue item after Dreamux's submission was already delivered
  cannot be distinguished unambiguously by `clear_queue`'s raw string arrays.

## Boundary

This package depends only on `@excitedjs/dreamux-types` and
`@excitedjs/dreamux-utils`. It never imports Dreamux Core.
