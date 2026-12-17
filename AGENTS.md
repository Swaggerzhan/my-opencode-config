# Repository Guide

This repository is an OpenCode V2 plugin package, installed through
`opencode plugin add github:...`. Everything takes effect through the plugin
entry (`index.ts`); do not add install scripts that write to user
configuration. Setup first calls `initializeConfig` to copy bundled `cli.json`
and `my-opencode-config.jsonc` into `globalConfigDir` only when absent. Existing
files are never modified or merged on disk; upgrades do not overwrite them,
uninstall retains them, and users update them manually. The directory defaults
to `~/.config/opencode/` and honors `$XDG_CONFIG_HOME/opencode/`. Initialization
only writes to the server's local environment, not remote client configuration.
`src/agents.ts` also generates `agents/*.md` into the global `agents/` directory
(with the model mapping injected) because the plugin API cannot register agents.

Layout:

- `index.ts`, `src/` — plugin code (Promise API, `@opencode/plugin`);
  `src/paths.ts` holds the shared filesystem locations.
- `tui.ts`, `src/tui-session-list.ts` — TUI plugin entry (`./tui` export,
  `@opencode/plugin/tui`, auto-loaded by OpenCode TUI whenever the server
  plugin is active). Replaces `session.list` so "current directory" mode
  queries `{ directory }` strictly instead of `{ project, subpath }`, keeping
  `ctrl+a` all-projects toggle behavior intact.
- `agents/` — agent definitions (V2 frontmatter: `permissions` list; no
  `name` field, the filename is the ID; no `model` field, models are injected
  from the mapping during materialization)
- `my-opencode-config.jsonc` — bundled provider definitions and agent→model
  mapping; the global copy supplies user overrides. `src/config.ts` merges
  agents per agent and provider objects recursively; arrays and scalars replace
  defaults. Provider and agent mapping edits both hot-reload.
- `src/providers.ts` — reads `package`, `name`, `settings`, `headers`, `body`,
  and `models`, recursively resolves `{env:...}`, and registers providers through
  `ctx.provider.transform` / `editor.add` only when trimmed `settings.baseURL`
  is nonempty. Defaults use `M-OpenAI`, `M-xAI`, `M-DeepSeek`, `M-Kimi` and
  `MY_OPENCODE_*_ENDPOINT` / `MY_OPENCODE_*_KEY`; code does not enforce these
  prefixes. Environment variables must be present in the service process;
  terminal changes require restarting the service with the updated environment.
- Agent mappings may reference models from the plugin config, `opencode.jsonc`,
  or OpenCode built-ins. Defaults: main/codeleader use `M-Kimi/kimi-k3#max`,
  other agents use `M-Kimi/kimi-k3`, and title uses
  `M-DeepSeek/deepseek-v4-flash#max`. The Kimi template includes a `max` variant.
- `opencode.jsonc` — optional global config template with plugins, MCP,
  permissions, etc., but no providers or root `model`; users copy or merge it
  manually. The plugin never creates or loads this template.
- `AGENTS_.md` — global instructions injected by `src/instructions.ts`. The
  trailing underscore keeps it from loading as project guidance.
- `cli.json` — bundled TUI configuration, copied into `globalConfigDir` only
  when absent; existing files and remote clients require manual edits. V2 uses
  `cli.json`, not `cli.jsonc`.
- `antigravity/` — companion Antigravity setup:
  - `antigravity/README.md` — installation and usage guide (plugin + CLI
    keybindings).
  - `antigravity/keybindings.json` — optional `agy` CLI TUI keybindings template
    mirroring `cli.json` where supported; users copy it manually to
    `~/.gemini/antigravity-cli/keybindings.json`.
  - `antigravity/my-agy-config/` — Antigravity plugin mirroring the agents and
    per-agent permission boundaries (`plugin.json`, `README.md`, `agents/*.md`,
    `scripts/policy.mjs`, `scripts/hooks/*.json`). No `model` fields (models are
    chosen per session in Antigravity) and no bundled `skills/` (Antigravity
    reads `~/.agents/skills/` directly). The OpenCode plugin entry ignores this
    directory.
- `test/` — unit tests (`npm test`, tsx + node:test; dev-only, not part of
  the plugin runtime), including Antigravity policy and OpenCode↔Antigravity
  agent-sync tests
- `docs/` — reference material

**Agent synchronization rule**: Whenever you add, remove, rename, or modify any
OpenCode agent in `agents/*.md` (description, `mode`, `permissions`, subagent
delegation rules, or system prompt) or update the `sbash` command whitelist in
`src/tools.ts`, update the corresponding files in
`antigravity/my-agy-config/agents/*.md`, `antigravity/my-agy-config/scripts/policy.mjs`,
and `antigravity/my-agy-config/scripts/hooks/*.json` in the same change so
OpenCode and Antigravity definitions stay in sync. Do not add `model` fields to
Antigravity agents.

Development: `npm install` once (runtime deps are installed by OpenCode for
managed installs, but local path loading does not install them), then
`npx tsc --noEmit` to typecheck and `npm test`. When modifying
`antigravity/my-agy-config/`, also run
`agy plugin validate --strict antigravity/my-agy-config` if `agy` is installed.
Do not name a script `build`/`prepare`/`prepack`/`install`: pacote runs git-dep
preparation when any of those exist, and OpenCode's bundled npm-cli fails that
step ("git dep preparation failed").

Local verification without touching the real environment:

```bash
mkdir -p /tmp/oc/config/opencode /tmp/oc/data /tmp/oc/cache /tmp/oc/proj
printf '{ "plugins": ["%s"] }\n' "$PWD" > /tmp/oc/config/opencode/opencode.json
cd /tmp/oc/proj && env XDG_CONFIG_HOME=/tmp/oc/config XDG_DATA_HOME=/tmp/oc/data \
  XDG_CACHE_HOME=/tmp/oc/cache opencode serve --hostname 127.0.0.1 --port 18999
```

Then query `http://127.0.0.1:18999/api/agent` (and `command`, `provider`,
`mcp`, `plugin`) with basic auth `opencode:<password from the server log>`.
Do not use `opencode api` here: it discovers the shared background service
regardless of the XDG overrides.
