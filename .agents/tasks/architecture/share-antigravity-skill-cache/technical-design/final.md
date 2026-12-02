# Technical Solution: Shared Skill Add-Dir Cache for Claude Code and Antigravity

## Summary

Promote Claude Code's manifest-validated, content-keyed skill add-dir cache into
one shared primitive in `@excitedjs/dreamux-utils`, remove the Claude-private
copy from `@excitedjs/agent-runtime-claude-code`, and route Antigravity's
skills-only launches (all ACP sessions without `outputSchema`, plus any
`tmux`/`stream-json` session with no MCP servers and no prompt append) through
the same shared primitive.

## Entropy Accounting

- **Removed**:
  - `packages/agent-runtime/claude-code/src/skill-adapter.ts` (165 lines)
  - `packages/agent-runtime/claude-code/src/skill-materializer.ts` (142 lines)
  - Divergent per-`runtimeId` cache behavior for Antigravity ACP skills-only
    launches.
- **Added**:
  - One neutral module `packages/dreamux-utils/src/skill-add-dir.ts` exported
    from `@excitedjs/dreamux-utils` (same algorithm, zero new concepts,
    parameterized only by `providerDir` and `skillsSubdir`).
- **Net effect**: One shared mechanism across both CLI providers instead of two
  implementations; explaining skill caching for Dreamux CLI providers now takes
  one concept.

## Owning Components and Design

1. **`packages/dreamux-utils/src/skill-add-dir.ts`** (exported from `src/index.ts`)
   - Neutral source input (keeps `dreamux-utils` independent of `dreamux-types`):
     ```ts
     export interface SkillAddDirSource {
       readonly name: string;
       readonly path: string;
     }

     export interface MaterializeSkillAddDirOptions {
       readonly cacheDir: string;
       readonly providerDir: string;
       readonly skillsSubdir: readonly string[];
       readonly sources: readonly SkillAddDirSource[];
       readonly beforePublish?: (() => void | Promise<void>) | undefined;
     }
     ```
   - On-disk layout:
     - Root: `join(cacheDir, providerDir, 'skills', manifest.key)`
     - Skills dir: `join(root, ...skillsSubdir)`
     - Manifest: `join(root, '.dreamux-skill-adapter.json')` (`version: 2`,
       `key`, `sources: [{ name, path, skills: [{ name, path }] }]`)
   - Preserves every existing invariant from Claude Code's implementation:
     - Returns `null` when `sources.length === 0`.
     - Rejects relative source paths and unreadable roots with actionable errors.
     - Deduplicates identical resolved roots, sorts in code-point order, and
       keys solely by `(name, path)` root pairs so in-place skill inventory
       updates refresh the same directory rather than orphaning old keys.
     - Rejects duplicate skill names pointing to different paths.
     - Uses `'junction'` on Windows and `'dir'` on POSIX.
     - Validates existing root via `lstat` + manifest JSON equality; refuses a
       non-directory or symlink at `root`.
     - Serializes concurrent writes per `root` via an in-process `publications`
       map and swaps atomically via rename-aside + rename + cleanup (handling
       Windows `EPERM` on concurrent publish).

2. **`packages/agent-runtime/claude-code/`**
   - Delete `src/skill-adapter.ts` and `src/skill-materializer.ts`.
   - `src/runtime.ts`: call
     ```ts
     materializeSkillAddDir({
       cacheDir: this.deps.paths.cacheDir(),
       providerDir: 'claude-code',
       skillsSubdir: ['.claude', 'skills'],
       sources: this.deps.skillSources,
     })
     ```
   - Migrate `tests/skill-materializer.test.ts` coverage to
     `packages/dreamux-utils/tests/skill-add-dir.test.ts`, and keep a focused
     test in `packages/agent-runtime/claude-code/tests/` verifying Claude Code's
     `.claude/skills` wiring and path compatibility.

3. **`packages/agent-runtime/antigravity/src/native-customizations.ts`**
   - Compute `needsPerRuntimeFiles = (context.config.transport === 'tmux' || context.outputSchema !== undefined) && (context.mcpServers.length > 0 || promptAppend !== '')`.
   - If `!needsPerRuntimeFiles`:
     - Return `materializeSkillAddDir({ cacheDir: context.paths.cacheDir(), providerDir: 'antigravity', skillsSubdir: ['.agents', 'skills'], sources: context.skillSources })`.
     - Returns `null` when `skillSources.length === 0`, or the shared
       `<cacheDir>/antigravity/skills/<key>` directory when skills exist.
   - If `needsPerRuntimeFiles`:
     - Keep the existing per-runtime `<cacheDir>/antigravity/native-customizations/dreamux-<runtimeKey>/.agents/` build (skills + `mcp_config.json` + `rules/dreamux.md`) unchanged.
   - Zero changes to `AcpRuntime`, `TmuxSession`, `StreamJsonRuntime`,
     `AntigravityRuntimeOptions`, or `AntigravityConfig`.

4. **Documentation & Rush change files**
   - Update `.agents/domains/state-config-and-files.md`,
     `.agents/domains/provider-runtime.md`, `.agents/product/README.md`,
     `packages/dreamux-utils/README.md`,
     `packages/agent-runtime/claude-code/README.md`, and
     `packages/agent-runtime/antigravity/README.md`.
   - Add non-breaking Rush change files (0.x packages):
     - `@excitedjs/dreamux-utils`: `minor` (new exported `materializeSkillAddDir` primitive)
     - `@excitedjs/agent-runtime-claude-code`: `patch` (switch to shared `materializeSkillAddDir`, unchanged behavior)
     - `@excitedjs/agent-runtime-antigravity`: `patch` (reuse shared `<cacheDir>/antigravity/skills/<key>` for skills-only launches)

## Implementation Boundary and Non-Goals

- **In scope**:
  - `packages/dreamux-utils/src/skill-add-dir.ts`, `src/index.ts`, `tests/skill-add-dir.test.ts`, `README.md`
  - `packages/agent-runtime/claude-code/src/runtime.ts`, removal of `src/skill-adapter.ts` & `src/skill-materializer.ts`, `tests/`, `README.md`
  - `packages/agent-runtime/antigravity/src/native-customizations.ts`, `tests/native-customizations.test.ts`, `README.md`
  - Rush change files for the three touched packages and `.agents/` doc updates.
- **Out of scope**:
  - `packages/dreamux/**`, `packages/dreamux-types/**`, `packages/agent-runtime/codex/**`
  - `packages/agent-runtime/antigravity/src/acp/**`, `tmux/**`, `stream-json/**`, `config.ts`
  - Automatic deletion of legacy `<cacheDir>/antigravity/native-customizations/` directories.

## Compatibility and Upgrade Impact

- Fully backward-compatible: all affected files live under rebuildable
  `<cacheDir>`. Claude Code's cache path and manifest format (`version: 2`) are
  byte-for-byte compatible. Antigravity's old per-runtime cache directories are
  harmless rebuildable cache and do not block startup or upgrade. No `BREAKING:`
  or maintenance-skill update is required.

## Verification Plan

1. `packages/dreamux-utils/tests/skill-add-dir.test.ts`: full behavioral &
   concurrency coverage (manifest v2 key stability, cache hit without rewrite,
   in-place refresh on added/removed/renamed skills, concurrent publish
   serialization, duplicate skill name rejection, unreadable root / relative
   path / non-directory root refusal, both `.claude/skills` and `.agents/skills`
   layouts).
2. `packages/agent-runtime/antigravity/tests/native-customizations.test.ts`:
   - Two ACP runtimes with distinct `runtimeId`s and identical `skillSources`
     reuse the exact same `<cacheDir>/antigravity/skills/<key>` directory and
     create nothing under `native-customizations/`.
   - In-place skill inventory changes refresh the shared directory in place.
   - `tmux` and `outputSchema` launches with MCP/rules still write per-runtime
     `native-customizations/dreamux-<runtimeKey>/.agents/`.
   - `skillSources: []` without per-runtime files returns `null`.
3. Full monorepo Rush gates (`build`, `lint`, `test`, `typecheck:tests`),
   `rush change --verify --no-fetch --target-branch next`,
   `node .agents/scripts/check.mjs`, `git diff --check`, and independent PR
   review via Devbox.
