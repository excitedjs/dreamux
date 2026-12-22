# Change Log - @excitedjs/agent-runtime-unagent

This log was last generated on Tue, 22 Dec 2026 18:15:09 GMT and should not be manually modified.

## 0.2.0
Tue, 22 Dec 2026 18:15:09 GMT

### Minor changes

- Default approval_mode to allow-all and forward it to unAgent sessions, matching Claude Code/Codex unattended yolo posture; configurable to read-only or ask.
- Accumulate paired prompt-cache and decode-window generation speed counters from live and replayed unAgent model/usage events onto token.usage.
- Support unAgent 0.2.0 multi-agent and detached background agents: auto-allow the exact coordination tool names (subagent, start_agent, agent_send, agent_close, background_tasks, background_task_output, background_task_kill) under the new auto_approve_agent_tools config switch (default true; false restores strict deny), keep the dreamux- MCP prefix behavior unchanged, and observe unbound background-peer turns as turn.result without settling a Dreamux submission. Document that structured image attachments still require a Dreamux neutral-contract extension. Setting auto_approve_agent_tools to false only makes the adapter reply deny to approval/requested prompts it actually receives in ask/tight modes: under allow-all the daemon raises no approvals, and under read-only upstream may auto-allow low-risk read-only tools such as an ordinary subagent before any prompt, so the adapter cannot block those specific calls via approval.respond.
- Add allowed_read_roots config and pass allowedReadRoots on session.create/resume and automatically include the host cache directory (context.paths.cacheDir) so downloaded channel attachments such as Feishu images are readable outside the cwd (read-only). Paths are normalized and capped at 32 entries.
- Support per-agent provider, model, and effort config overrides: forward model (string choice name, or { provider, model } when provider is set) and reasoningEffort on session.create/session.resume under session.hostControls without mutating unAgent settings.toml.
- Support outputSchema structured output: pass the session-bound schema to unAgent session.create/resume and gate on the turn.outputSchema capability advertised by unAgent >= 0.1.8; older daemons keep the unsupportedFeatureError.
- Support mid-turn steering: map trigger user/unset to unAgent turn.submit delivery "steer" (others to "followUp") when the daemon advertises turn.steer, and fold turn/steered input ids into the active turn so steer submissions settle on the single turn/completed. Falls back to plain turn.submit on older daemons.
- Map unAgent session.compact to context.compacted only when progress.phase is 'done'. Ordinary assistant text is emitted as one complete assistant.message per completed model/message with a monotonic id; session.delta is intentionally not forwarded as per-token cumulative snapshots to avoid flooding card consumers until Dreamux defines a neutral streaming-text contract. Private reasoning remains suppressed.
- Add createUnagentPlugin() contributing the unagent provider for builtin registration.

### Patches

- Enable npm publishing (shouldPublish: true) for @excitedjs/agent-runtime-unagent now that the package is bootstrapped on npm and @unagent/cli@0.1.6 ships unagent-daemon and session.options.
- Fix Feishu COT error termination and align provider turn.ended failure parity across all runtimes.

