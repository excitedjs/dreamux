# Change Log - @excitedjs/agent-runtime-pi

This log was last generated on Tue, 22 Dec 2026 18:15:09 GMT and should not be manually modified.

## 0.3.0
Tue, 22 Dec 2026 18:15:09 GMT

### Minor changes

- Populate cumulative prompt-cache counters (including synchronous startup stats seeding and entry_appended usage/compaction entries) and native AssistantMessage.durationMs generation speed counters on Pi token.usage.

### Patches

- Fix Feishu COT error termination and align provider turn.ended failure parity across all runtimes.
- Use shared readJsonlTailWindow from @excitedjs/dreamux-utils in cold activity reader.
- Publish beta prerelease after stable 0.2.0 and npm Trusted Publisher setup so the npm beta dist-tag is populated and resolves against published @excitedjs/dreamux-utils@0.10.0.

## 0.2.0
Thu, 10 Dec 2026 03:19:17 GMT

### Minor changes

- Add external @excitedjs/agent-runtime-pi provider driving resident pi --mode rpc subprocesses with additive MCP (dreamux- namespace), structured output (outputSchema terminating tool), skills, system-prompt append, exact session resume, live activity and cumulative token usage, and bounded cold activity reads.

