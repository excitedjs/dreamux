# Requirement

## Initial request

- While reviewing how Antigravity ACP injects skills under `~/.dreamux/cache`,
  the operator noticed that Antigravity creates a per-runtime directory rather
  than reusing one shared directory per skill set like Claude Code, and asked
  to open a follow-up PR after PR #501 merged to fix this.

## Current alignment

- Status: Confirmed and approved on 2026-12-01.
- Confirmed current behavior and evidence:
  - Claude Code (`packages/agent-runtime/claude-code/src/skill-adapter.ts`,
    `skill-materializer.ts`) caches skills at
    `<cacheDir>/claude-code/skills/<sourceRootsKey>/.claude/skills/<name>` with
    a `.dreamux-skill-adapter.json` (version 2) manifest. All agents receiving
    the same set of skill roots reuse the exact same directory without creating
    per-agent folders, and in-place skill inventory changes refresh that same
    directory atomically with per-root concurrency serialization.
  - Antigravity (`packages/agent-runtime/antigravity/src/native-customizations.ts`)
    currently keys every `.agents` customization directory by
    `antigravityRuntimeKey(context)` (`sha256(cacheDir + '\0' + runtimeId)`),
    writing `<cacheDir>/antigravity/native-customizations/dreamux-<runtimeKey>/.agents/`.
  - In ACP mode (without `outputSchema`), Antigravity passes MCP descriptors
    and `systemPrompt.append` natively via ACP `session/new` / `session/load`,
    so the `.agents` directory contains **only** skill symlinks. Keying it by
    `runtimeId` causes every new Antigravity ACP Dispatcher, TeamLeader, or
    TeamMate to create and leave behind a distinct cache directory even when
    they share identical `skillSources`.
  - In `tmux` mode and structured-output `stream-json` mode, when Core supplies
    `mcpServers` or non-empty `systemPrompt.append`, the `.agents` directory
    holds per-runtime `mcp_config.json` (carrying per-agent MCP lease tokens)
    and/or `rules/dreamux.md` (carrying per-agent identity/role instructions),
    which cannot be shared across distinct `runtimeId`s.
- Desired outcome:
  - Antigravity launches that inject only skills (all ACP sessions without
    `outputSchema`, plus any `tmux`/`stream-json` launch with no MCP servers
    and no prompt append) reuse one shared cache directory per `skillSources`
    root set under `<cacheDir>/antigravity/skills/<key>/.agents/skills/`,
    matching Claude Code's manifest validation, atomic in-place refresh, and
    concurrent-start safety.
  - Unify the shared skill-view cache mechanism in `@excitedjs/dreamux-utils`
    so Claude Code and Antigravity use one single implementation instead of two
    divergent copies.
- Scope:
  - `@excitedjs/dreamux-utils`: add one shared `materializeSkillAddDir`
    primitive (plus `readSkillAdapterManifest` / `validateSkillAdapter`)
    parameterized by `providerDir` and `skillsSubdir`, with full unit and
    concurrency tests.
  - `@excitedjs/agent-runtime-claude-code`: delete `src/skill-adapter.ts` and
    `src/skill-materializer.ts`, calling the shared primitive from `runtime.ts`
    with identical on-disk path (`claude-code/skills/<key>/.claude/skills`),
    manifest format, and behavior.
  - `@excitedjs/agent-runtime-antigravity`: use the shared primitive in
    `native-customizations.ts` whenever no per-runtime `mcp_config.json` or
    `rules/dreamux.md` is needed; keep per-runtime
    `native-customizations/dreamux-<runtimeKey>` only when per-runtime MCP or
    rules files are written.
  - Package READMEs, Rush change files (`patch`/`minor` plain notes,
    non-breaking), and `.agents/` domain/product docs.
- Non-goals:
  - Changing Claude Code's on-disk cache path, manifest schema, or behavior.
  - Sharing per-runtime `mcp_config.json` (which contains per-agent lease
    tokens) or per-runtime `rules/dreamux.md` across agents.
  - Adding background cache garbage collection or changing `AntigravityConfig`
    or Dreamux Core.
  - Migrating or deleting pre-existing `<cacheDir>/antigravity/native-customizations/`
    directories created by earlier releases (rebuildable cache only).
- Constraints and invariants:
  - `@excitedjs/dreamux-utils` remains independent of `@excitedjs/dreamux-types`
    and Dreamux Core (accepting a minimal `{ readonly name: string; readonly path: string }`
    source shape).
  - Preserve no-sync-IO lint rules, Windows directory junctions (`'junction'`),
    duplicate-skill-name rejection, and atomic stale-view replacement.

## Acceptance criteria

1. Two Antigravity ACP runtimes with different `runtimeId`s and identical
   `skillSources` return the exact same `skillAddDir` under
   `<cacheDir>/antigravity/skills/<key>` (containing `.agents/skills/<name>`
   and `.dreamux-skill-adapter.json`), without creating any directory under
   `native-customizations/`.
2. When skills under a source root are added, removed, or renamed, the next
   Antigravity start refreshes that same `<cacheDir>/antigravity/skills/<key>`
   directory in place atomically, and concurrent starts on the same key
   converge cleanly without error.
3. Antigravity `tmux` or `outputSchema` (`stream-json`) launches that require
   `mcp_config.json` or `rules/dreamux.md` continue writing per-runtime
   `<cacheDir>/antigravity/native-customizations/dreamux-<runtimeKey>/.agents/`.
4. Claude Code continues producing the exact same
   `<cacheDir>/claude-code/skills/<key>/.claude/skills/` layout and manifest
   version `2` while deleting `packages/agent-runtime/claude-code/src/skill-adapter.ts`
   and `skill-materializer.ts`.
5. Full Rush gates (`build`, `lint`, `test`, `typecheck:tests`),
   `rush change --verify`, `node .agents/scripts/check.mjs`, and
   `git diff --check` pass.

## Decisions and unknowns

- Confirmed operator decisions:
  - 2026-12-01: After noting Antigravity ACP creates per-runtime skill cache
    directories instead of reusing by skill set like Claude Code, operator
    instructed to merge PR #501 first and then open a new PR to fix this.
- Assumptions: None.
- Blocking unknowns: None.
