# Change Log - @excitedjs/dreamux-utils

This log was last generated on Tue, 22 Dec 2026 18:15:09 GMT and should not be manually modified.

## 0.10.1
Tue, 22 Dec 2026 18:15:09 GMT

### Patches

- Canonicalize allowed roots inside openActivityFile and extract shared readJsonlTailWindow/scanJsonlTailWindow activity scan helpers.

## 0.10.0
Thu, 10 Dec 2026 03:19:17 GMT

### Minor changes

- Extend materializeSkillAddDir with optional materialization: 'copy' mode (dereferenced directory copies with manifest v3 SHA-256 tree digests, keeping 'symlink' v2 as the default) and export copySkillDirectories for validated per-runtime skill copying.
- Add shared manifest-validated --add-dir skill cache materialization (materializeSkillAddDir, readSkillAdapterManifest, validateSkillAdapter) parameterized by providerDir and skillsSubdir.

## 0.9.0
Sat, 28 Nov 2026 02:21:15 GMT

### Minor changes

- Add native Windows executable and npm shim launching with literal multiline arguments, launch-owned Job Object termination, and owner-only filesystem and pipe ACLs through native bindings. Process and file capabilities no longer invoke PowerShell, taskkill, icacls, or whoami.

### Patches

- Publish the current shared runtime utilities required by the Antigravity alpha provider.
- Match Node's Windows duplicate environment-key precedence during executable lookup and wait for large Job process trees without exceeding the native asynchronous-call limit.
- Load Koffi only on first Windows capability use, keeping utility and host imports free of unused native addon initialization.
- Apply Windows private-file permissions to namespaced paths so long state paths work consistently with Node filesystem operations.
- Allow Administrators-owned private paths to be adopted when Windows grants owner and DACL write permissions, without requiring an enabled administrator group. Retain foreign-owner refusal with the affected path, and support query-only Job observation independently of control access.
- Retain a verified Windows Job member process for bounded exit observation without requiring process control rights.
- Report child launch failure through the rejected start promise only; reserve onError notifications for errors emitted by an established child.
- Allow explicit-platform environment lookup and provide nonmutating environment overrides that replace Windows key aliases while preserving Unix case sensitivity and undefined values.

## 0.8.0
Tue, 27 Oct 2026 13:36:02 GMT

### Minor changes

- Add shared Markdown-safe quoting for literal values in model-facing text. Preserve literal backslashes in Markdown-rendered quoted values without double-escaping the JSON quoting.

## 0.7.0
Thu, 15 Oct 2026 10:58:00 GMT

### Minor changes

- Add shared activity file opening with canonical root and file identity checks.

## 0.6.0
Fri, 09 Oct 2026 03:05:18 GMT

### Minor changes

- Add the shared redaction capability: one list of secret key names, the text rules (secret shapes destroyed, host paths renamed), and redactJson, which redacts a JSON value by walking its structure instead of pattern-matching its serialization. The package now depends on no Dreamux package at all: @excitedjs/dreamux-types is the contract external providers compile against, so the JSON value and settled-invoke shapes are declared here instead of imported.
- Add `RuleViolation`, the error a validator throws for a value it checked and refused, and make the shared config validators throw it instead of a plain `Error`, so a host request reader can tell a refused value from a failure of its own. Messages are unchanged.
- Code organization refactor stage 8a, item 1: renamed config-validate's requireNonEmptyString/requireStringArray/requireStringRecord/requirePositiveInt to readNonEmptyString/readStringArray/readStringRecord/readPositiveInt, matching the existing readOptionalString/readOptionalBoolean/readProviderConfigObject naming. No behavior change: all four still throw on a missing or wrong-type field. These are re-exported from the package's index.ts, so an external provider could in principle have imported them directly under the old names.
- Removed the exported `rejectUnknownKeys` config-validation primitive: every in-repo caller (agent-runtime-codex, agent-runtime-claude-code, feishu-channel, and dreamux's plugin-entry reader) dropped its unknown-key allow-list in favor of the persisted-shape policy (R21), which tolerates unrecognized keys and rejects only wrong types and missing required fields. An external provider package that imported `rejectUnknownKeys` needs to drop that check the same way; every other `config-validate` export is unchanged.
- Code organization refactor stage 4a: added TransactionalStore<T> (a per-file, session-held, load-then-serialized-update primitive) and publishFileExclusive (a no-clobber atomic file publish helper) per issue #448's storage design. Removed writeAtomic, whose only in-repo callers (feishu-channel's routing store and access ledger) now write through TransactionalStore instead; writeAtomic was a public runtime export, so an external provider could in principle have imported it directly.
- Code organization refactor stage 4c item 2: added an optional replacement parameter to redactSecretKeyValues, defaulting to '<redacted>' so every existing caller is unaffected. Lets the Config Service project secret-named agents[] values as '' instead of writing a second recursive walker.
- Code organization refactor stage 5 item 12: added json-shape.ts (isPlainObject, moved out of config-validate.ts as a generic primitive; new asString/nonEmptyString) and error-info.ts (errorMessage/errorInfo/ErrorInfo, the canonical home for the copy every dreamux-internal package previously vendored). config-validate.ts now builds isPlainObject-dependent checks on top of json-shape.ts instead of defining its own.
- Code organization refactor stage 5 item 13: added writeFileAtomic(path, data, { mode? }) to fs.ts, the overwrite-and-replace counterpart to the existing create-only publishFileExclusive (same sibling-temp-file-then-swap shape, but rename() over an existing target instead of link() refusing one). TransactionalStore now calls it instead of its own inline write-tmp-then-rename sequence.
- Code organization refactor stage 5 item 14: added activity-error.ts (ActivityError, ActivityErrorDetail, ActivityErrorReason), the shared Activity-read error the Codex and Claude Code Agent Runtime providers each used to duplicate with identical shape and reason mapping; added activityQueryFingerprint to activity-scan.ts, the same fold for the cursor-fingerprint helper both providers also duplicated verbatim.

## 0.5.1
Thu, 10 Sep 2026 04:59:50 GMT

_Version update only_

## 0.5.0
Fri, 04 Sep 2026 10:24:24 GMT

### Minor changes

- BREAKING: Review: confirm no caller still reads a provider transcript or renders a turn through this package. No rebuild is needed. The `transcript` and `turn-render` modules are removed with their exports; such a caller must use the provider's own Activity Records instead. New shared helpers are exported for bounded activity scanning, the runtime state lease fence, and JSON invocation (`PublicInvokeFailure`, `settleJsonInvoke`).

## 0.4.0
Tue, 25 Aug 2026 11:45:34 GMT

### Minor changes

- Add a neutral SupervisedChild process-group lifecycle primitive.
- BREAKING: Review: callers of completion body preparation must stop supplying a public completion ID, and process supervisors must handle stop failures when process-group absence cannot be proved. Oversized completion spills now use opaque exclusive names; shared transcript helpers provide stable rendering, redaction, caps, and fixed-budget projection for provider-owned native readers. No rebuild is required: spill artifacts are rebuildable cache and the new transcript helpers persist no state.

### Patches

- Cap native transcript tool names at 256 Unicode code points and report page truncation only when returned content is clipped. No rebuild is required because transcript projection remains stateless.

## 0.3.4
Mon, 27 Jul 2026 08:35:50 GMT

_Version update only_

## 0.3.3
Sun, 26 Jul 2026 02:44:44 GMT

_Version update only_

## 0.3.2
Sun, 19 Jul 2026 03:45:02 GMT

_Version update only_

## 0.3.1
Wed, 15 Jul 2026 02:54:37 GMT

_Version update only_

## 0.3.0
Fri, 03 Jul 2026 04:51:35 GMT

### Minor changes

- BREAKING: Refine completion body resolution for core-owned plain text completion delivery; the helper now accepts the minimal source/id/result input shape instead of the provider-facing AgentRuntime completion envelope.
- Refine completion body resolution for core-owned plain text completion delivery; the helper now accepts the minimal source/id/result input shape instead of the provider-facing AgentRuntime completion envelope.

## 0.2.0
Sat, 27 Jun 2026 12:09:24 GMT

### Minor changes

- #209 shared leaf-package helpers (@excitedjs/dreamux-utils): pure, dependency-light primitives absorbed from byte-identical duplicates across core and the provider packages (config-validate primitives, owner-only-dir / process / fs helpers, completion-body + turn-render helpers, and the unix-socket-path budget primitives). Depends only on @excitedjs/dreamux-types; no third-party runtime deps.

### Patches

- Add `packages/dreamux-utils/src/fs.ts` with a shared `writeAtomic(dir, filename, data, mode?)` helper (tmpfile + O_CREAT|O_EXCL + rename, default mode 0o600) and re-export it from the package barrel index. Previously this helper lived inside `@excitedjs/feishu-channel` (v3 pairing-code access gate); hoisting it lets downstream packages share the same atomic-write primitive without copying. Future filesystem primitives (safe tmpdir, safe unlink) belong in this module rather than the sibling `os.ts` module (process/signal/directory-enforcement primitives).

