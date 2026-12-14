# my-agy-config

Personal Antigravity plugin mirroring the custom agents and per-agent permission
boundaries from `my-opencode-config`.

Model selection is intentionally omitted (`model` defaults to `inherit`), so
each session uses the model selected in the Antigravity UI or CLI. Global skills
in `~/.agents/skills/` are already discovered by Antigravity and are not bundled
here.

## Included Agents

| Agent | Role | Tools | Shell / Policy Hook |
| --- | --- | --- | --- |
| `main` | Primary | read, edit, write, shell, web, subagents, MCP | Full shell minus destructive denylist (`rm -r`, `git push --force`, `git reset --hard`, `git clean -f`, system commands) |
| `codeleader` | Primary | read, edit, write, shell, subagents, MCP | Strict whitelist (`git` safe, `openspec`, `ls`, non-recursive `rm`, `rmdir`, read-only search); denies `build/**` & `*.pb.*`; `invoke_subagent` limited to `coder`, `codebuilder` |
| `coder` | Primary & Subagent | read, edit, write, shell, MCP | Same shell whitelist and `build/**` / `*.pb.*` restrictions as `codeleader`; no subagents |
| `codebuilder` | Subagent | read, shell (no edit/write, no MCP) | Full shell minus destructive denylist |
| `insight` | Primary | read, edit, write, shell, web, subagents, MCP | Same shell whitelist as `codeleader`; `invoke_subagent` limited to `scout` |
| `scout` | Subagent | read, shell, web, MCP (no edit/write) | Strictly read-only search + read-only `git` inspection |
| `general` | Subagent | read, edit, write, shell, web (no MCP, no subagents) | Read-only search + read-only `git` inspection |

Every agent mounts its own isolated `PreToolUse` hook under
`scripts/hooks/<agent>.json`, backed by `scripts/policy.mjs`. Policy failures
fail closed (exit `0` with `{"decision":"deny"}`).

## Install

### Option 1: Install directly from GitHub via `agy` CLI

```bash
agy plugin install https://github.com/Swaggerzhan/my-opencode-config/tree/main/antigravity/my-agy-config
```

`agy` clones the repository temporarily and installs the `antigravity/my-agy-config`
subfolder into `~/.gemini/config/plugins/my-agy-config/`. Re-run the command to
pick up updates.

### Option 2: Point `plugins.json` at a local clone (updates on `git pull`)

Add the parent `antigravity/` directory to `~/.gemini/config/plugins.json`
(Antigravity scans `entries` one level deep):

```json
{
  "entries": [
    { "path": "/absolute/path/to/my-opencode-config/antigravity" }
  ]
}
```

### Option 3: Install from a local clone via `agy` CLI

```bash
agy plugin validate --strict /absolute/path/to/my-opencode-config/antigravity/my-agy-config
agy plugin install /absolute/path/to/my-opencode-config/antigravity/my-agy-config
```

## Usage

- **Antigravity App**: Pick `main`, `codeleader`, `coder`, or `insight` from the
  agent selector or **Customizations > Installed > Custom Agents**.
- **Antigravity CLI**:
  ```bash
  agy agents
  agy --agent codeleader
  ```
- **Switch in an active CLI session**: Run `/agents`.
