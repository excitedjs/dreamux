# Change Log - @excitedjs/agent-runtime-antigravity

This log was last generated on Tue, 22 Dec 2026 18:15:09 GMT and should not be manually modified.

## 0.3.1
Tue, 22 Dec 2026 18:15:09 GMT

### Patches

- Fix Feishu COT error termination and align provider turn.ended failure parity across all runtimes.
- Republish beta prerelease after stable 0.3.0 so the npm beta dist-tag resolves against published @excitedjs/dreamux-utils@0.10.0 instead of the incomplete beta.334 publish.

## 0.3.0
Thu, 10 Dec 2026 03:19:17 GMT

### Minor changes

- Remove live transcript_full.jsonl polling and write-order matching from Antigravity ACP; settle turns purely from ACP wire events with an inactivity watchdog for stalled prompts.
- Support session-bound outputSchema via native agy resident stream-json (--json-schema) without changing transport configuration; require root type object, inject additive .agents customizations via --add-dir, publish native conversation ids before settling, and fail loud when structured_output is missing.

### Patches

- Materialize Antigravity --add-dir skill caches as dereferenced directory copies with SHA-256 content-fingerprinted manifest validation instead of external symlinks so agy workspace-root containment loads bundled and custom skills across ACP, tmux, and stream-json sessions.
- Opt Dreamux-injected MCP servers into eager tool loading in Antigravity ACP sessions via `_meta.antigravity.eagerMcpServers` on `session/new` and `session/load`, keeping Dreamux ACP tool discovery and calls working when another role overwrites `agy` 1.5.26+'s shared lazy MCP schema cache without forcing user-configured external MCP servers eager.
- Reuse one shared <cacheDir>/antigravity/skills/<key>/.agents/skills/ directory per skillSources root set for skills-only launches (including ACP) via @excitedjs/dreamux-utils materializeSkillAddDir, keeping per-runtime native-customizations/ only when per-runtime MCP config or role rules are written.

## 0.2.0
Sat, 28 Nov 2026 02:21:15 GMT

### Minor changes

- Align model/effort validation and unattended approval posture with codex and claude-code: remove the closed effort enum allowlist, reject blank model/effort strings with RuleViolation, and cancel unexpected ACP session/request_permission callbacks fail-fast instead of auto-allowing.
- Add the external Antigravity CLI provider with config-selected native tmux and resident ACP v1 transports, exact native conversation resume, bounded activity reads, and provider diagnostics.

### Patches

- Align Antigravity ACP live COT projection: show file basenames with raw paths in items, prefer toolSummary and plain-text outputs for run_command, classify MCP tools with action null and toolName · toolSummary, deduplicate tool start rows, keep structured failures on result for redaction, and stream reasoning and assistant messages with process-local live display block ids when ACP omits messageId.

