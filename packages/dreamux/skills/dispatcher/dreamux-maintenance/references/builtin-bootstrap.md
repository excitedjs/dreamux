# Built-in Bootstrap Plugin

Enable it by listing it in the top-level `plugins[]` of `config.json`:

```json
{ "plugins": ["builtin:bootstrap"] }
```

It ships bundled with `@excitedjs/dreamux` as an opt-in plugin. It has no
`config` reader, so a `config` block on its `plugins[]` entry is ignored, not
rejected. It applies to every Dispatcher.

## Files

All four live in `<dispatcher cwd>/.workspace/`:

- `identity.md`: who the Dispatcher is when it works for this user. User-owned:
  create and edit freely, normally together with the user.
- `user.md`: who the user is. User-owned: create and edit freely.
- `memory.md`: optional concise cross-session personal notes maintained by the
  Dispatcher itself (and editable by the user). Missing `memory.md` never
  triggers `bootstrap.md`.
- `bootstrap.md`: plugin-owned. Written at each Dispatcher start while either
  `identity.md` or `user.md` is missing, deleted at the first Dispatcher start
  after both exist. Do not edit or delete it; its content is the guide the
  Dispatcher already received.

The plugin creates `.workspace/` when it is missing. It does not write a
`.gitignore`, so in a git-backed cwd the files can show as untracked until
Dreamux first creates a managed worktree there.

## What Each Agent Receives

- Dispatcher: while either `identity.md` or `user.md` is missing, the guide to
  create them with the user; once both exist, both profile files plus personal
  memory guidance. Whenever `memory.md` exists and is non-empty, its contents
  are injected on either branch.
- TeamLeader: nothing. TeamLeaders do not inherit `.workspace/identity.md`,
  `user.md`, or `memory.md` and rely on their runtime provider's own memory
  system.
- TeamMates: nothing.

## When Changes Take Effect

- The Dispatcher reads the files each time its Agent starts: a daemon or
  Dispatcher restart. Creating or editing the files does not change the prompt
  of a Dispatcher that is already running, though the Dispatcher may read and
  update the on-disk files directly during a session.

A read or write error other than a missing file is logged with
`plugin: bootstrap` and skipped; the agent starts without the plugin's text.
