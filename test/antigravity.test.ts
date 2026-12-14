import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import YAML from "yaml"
import { parseAgent } from "../src/agents"

const REPO_ROOT = path.resolve(new URL("..", import.meta.url).pathname)
const OPENCODE_AGENTS_DIR = path.join(REPO_ROOT, "agents")
const AGY_PLUGIN_ROOT = path.join(REPO_ROOT, "antigravity", "my-agy-config")
const AGY_AGENTS_DIR = path.join(AGY_PLUGIN_ROOT, "agents")
const POLICY_SCRIPT = path.join(AGY_PLUGIN_ROOT, "scripts", "policy.mjs")

const VALID_AGY_TOOLS = new Set([
  "read_file",
  "edit_file",
  "write_file",
  "run_command",
  "manage_task",
  "search_web",
  "invoke_subagent",
  "manage_subagents",
  "send_message",
  "ask_question",
])

interface HookDecision {
  decision?: string
  reason?: string
}

function runPolicy(agent: string, payload: unknown): HookDecision {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload)
  const out = execFileSync(process.execPath, [POLICY_SCRIPT, agent], {
    input: raw,
    encoding: "utf8",
  })
  return JSON.parse(out) as HookDecision
}

function cmdPayload(CommandLine: string, cwd = "/workspace/repo") {
  return {
    hookEventName: "PreToolUse",
    cwd,
    workspacePaths: [cwd],
    toolCall: { name: "run_command", args: { CommandLine } },
  }
}

function filePayload(toolName: "read_file" | "edit_file" | "write_file", Path: string, cwd = "/workspace/repo") {
  return {
    hookEventName: "PreToolUse",
    cwd,
    workspacePaths: [cwd],
    toolCall: { name: toolName, args: { Path } },
  }
}

function subagentPayload(TypeName: string) {
  return {
    hookEventName: "PreToolUse",
    cwd: "/workspace/repo",
    workspacePaths: ["/workspace/repo"],
    toolCall: { name: "invoke_subagent", args: { TypeName, Role: "Test", Prompt: "Test" } },
  }
}

function splitFrontmatter(text: string): { frontmatter: Record<string, unknown>; body: string } {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/)
  assert.ok(m, "expected YAML frontmatter delimited by ---")
  return { frontmatter: YAML.parse(m[1]) as Record<string, unknown>, body: m[2].trim() }
}

test("Antigravity plugin manifest and agent files stay in sync with OpenCode agents", () => {
  const manifest = JSON.parse(readFileSync(path.join(AGY_PLUGIN_ROOT, "plugin.json"), "utf8")) as Record<
    string,
    unknown
  >
  assert.equal(manifest.name, "my-agy-config")
  assert.equal(typeof manifest.version, "string")
  assert.equal(typeof manifest.description, "string")

  const ocFiles = readdirSync(OPENCODE_AGENTS_DIR)
    .filter((f) => f.endsWith(".md"))
    .sort()
  const agyFiles = readdirSync(AGY_AGENTS_DIR)
    .filter((f) => f.endsWith(".md"))
    .sort()
  assert.deepEqual(agyFiles, ocFiles, "Antigravity agents must mirror OpenCode agents")

  for (const file of ocFiles) {
    const id = file.slice(0, -3)
    const oc = parseAgent(id, readFileSync(path.join(OPENCODE_AGENTS_DIR, file), "utf8"))
    const agyRaw = readFileSync(path.join(AGY_AGENTS_DIR, file), "utf8")
    const { frontmatter, body } = splitFrontmatter(agyRaw)

    assert.equal(frontmatter.name, id, `${file}: name must match filename`)
    assert.equal(typeof frontmatter.description, "string", `${file}: description required`)
    assert.ok((frontmatter.description as string).length > 0, `${file}: description must be non-empty`)
    assert.equal(frontmatter.model, undefined, `${file}: model must be omitted in Antigravity agents`)

    const expectedMain = oc.mode === "primary" || oc.mode === "all"
    const expectedSub = oc.mode === "subagent" || oc.mode === "all"
    assert.equal(frontmatter.mainAgent, expectedMain, `${file}: mainAgent must match OpenCode mode=${oc.mode}`)
    assert.equal(frontmatter.subagent, expectedSub, `${file}: subagent must match OpenCode mode=${oc.mode}`)

    assert.ok(Array.isArray(frontmatter.tools) && frontmatter.tools.length > 0, `${file}: tools allowlist required`)
    for (const tool of frontmatter.tools as string[]) {
      assert.ok(VALID_AGY_TOOLS.has(tool), `${file}: unverified tool '${tool}'`)
    }

    assert.ok(Array.isArray(frontmatter.hooks) && frontmatter.hooks.length === 1, `${file}: expected 1 hook file`)
    const hookRel = (frontmatter.hooks as string[])[0]
    const hookPath = path.resolve(AGY_AGENTS_DIR, hookRel)
    assert.ok(existsSync(hookPath), `${file}: hook file missing at ${hookPath}`)

    const hookJson = JSON.parse(readFileSync(hookPath, "utf8")) as Record<
      string,
      { enabled?: boolean; PreToolUse?: Array<{ matcher: string; hooks: Array<{ command: string }> }> }
    >
    const group = Object.values(hookJson)[0]
    assert.equal(group.enabled, true, `${file}: hook group must be enabled`)
    const cmd = group.PreToolUse?.[0]?.hooks?.[0]?.command ?? ""
    assert.equal(cmd, `node ../policy.mjs ${id}`, `${file}: hook command must target policy.mjs ${id}`)
    assert.ok(existsSync(path.resolve(path.dirname(hookPath), "../policy.mjs")))

    assert.ok(!/\brunning in OpenCode\b/i.test(body), `${file}: prompt still references OpenCode`)
    assert.ok(!/\b(webfetch|websearch)\b/i.test(body), `${file}: prompt still references OpenCode web tools`)
  }
})

test("sbash-whitelist agents (codeleader, coder, insight) allow whitelisted commands and deny others", () => {
  for (const agent of ["codeleader", "coder", "insight"]) {
    for (const allowed of [
      "git status",
      "git diff --stat",
      'git commit -m "fix: a & b"',
      "git -C /workspace/repo log -n 5",
      "git --no-pager show HEAD",
      "git config --get user.name",
      "openspec validate change-1",
      "ls -la src",
      "rm -f /tmp/temp.txt",
      "rmdir /tmp/empty-dir",
      'rg "foo|bar" src/ 2>/dev/null | head -n 20',
      'find src -name "*.ts" 2>&1 | sort | uniq',
      "cd /workspace/repo && git status",
      "LC_ALL=C sort file.txt",
    ]) {
      const res = runPolicy(agent, cmdPayload(allowed))
      assert.equal(res.decision, undefined, `${agent} should allow: ${allowed} (got: ${res.reason})`)
    }

    for (const denied of [
      "npm test",
      "go build ./...",
      "curl https://example.com",
      'python3 -c "print(1)"',
      "rm -rf /tmp/dir",
      "rm /tmp/dir -r",
      "rm --recursive /tmp/dir",
      "git push --force origin main",
      "git push origin main -f",
      "git reset --hard HEAD~1",
      "git clean -fd",
      "git -c core.pager=sh log",
      "git config user.name evil",
      "git rebase -x 'touch /tmp/pwn' HEAD~1",
      "git submodule foreach 'id'",
      "find . -exec rm {} \\;",
      "find . -delete",
      "rg --pre sh pattern",
      "fd -x sh",
      "sort -o out.txt in.txt",
      "git status > /tmp/out",
      "cat a.txt >> b.txt",
      "git status $(id)",
      "git status `id`",
      "git commit -m \"$(id)\"",
      "PATH=/tmp git status",
      "/usr/bin/git status",
      "(git status)",
      "git status &",
    ]) {
      const res = runPolicy(agent, cmdPayload(denied))
      assert.equal(res.decision, "deny", `${agent} should deny: ${denied}`)
    }
  }
})

test("codeleader and coder enforce build/** and *.pb.* file restrictions without false positives", () => {
  for (const agent of ["codeleader", "coder"]) {
    assert.equal(runPolicy(agent, filePayload("read_file", "/workspace/repo/build/out.txt")).decision, "deny")
    assert.equal(runPolicy(agent, filePayload("read_file", "build/CMakeCache.txt")).decision, "deny")
    assert.equal(runPolicy(agent, filePayload("read_file", "/workspace/repo/src/api.pb.h")).decision, "deny")
    assert.equal(runPolicy(agent, filePayload("read_file", "proto/service.pb.go")).decision, "deny")
    assert.equal(runPolicy(agent, filePayload("edit_file", "/workspace/repo/build/gen.cc")).decision, "deny")
    assert.equal(runPolicy(agent, filePayload("write_file", "build/gen.cc")).decision, "deny")

    assert.equal(runPolicy(agent, filePayload("read_file", "/workspace/repo/CMakeLists.txt")).decision, undefined)
    assert.equal(runPolicy(agent, filePayload("read_file", "/workspace/repo/src/main.cc")).decision, undefined)
    assert.equal(runPolicy(agent, filePayload("edit_file", "/workspace/repo/src/main.cc")).decision, undefined)
    // Workspace directory itself containing `build` must not falsely trigger `build/**`
    assert.equal(
      runPolicy(agent, filePayload("read_file", "/home/build/myproj/src/main.cc", "/home/build/myproj")).decision,
      undefined,
    )
  }
})

test("codeleader and insight enforce subagent allowlists", () => {
  assert.equal(runPolicy("codeleader", subagentPayload("coder")).decision, undefined)
  assert.equal(runPolicy("codeleader", subagentPayload("codebuilder")).decision, undefined)
  assert.equal(runPolicy("codeleader", subagentPayload("scout")).decision, "deny")
  assert.equal(runPolicy("codeleader", subagentPayload("general")).decision, "deny")
  assert.equal(runPolicy("codeleader", subagentPayload("browser")).decision, "deny")

  assert.equal(runPolicy("insight", subagentPayload("scout")).decision, undefined)
  assert.equal(runPolicy("insight", subagentPayload("coder")).decision, "deny")
  assert.equal(runPolicy("insight", subagentPayload("codebuilder")).decision, "deny")
  assert.equal(runPolicy("insight", subagentPayload("browser")).decision, "deny")
})

test("readonly agents (scout, general) allow only read-only search and read-only git inspection", () => {
  for (const agent of ["scout", "general"]) {
    for (const allowed of [
      "ls -la",
      "rg TODO src/ 2>/dev/null | head -n 50",
      "git status --short",
      "git diff HEAD~1",
      "git log --oneline -n 10",
      "git show HEAD",
      "git blame src/index.ts",
      "git branch --show-current",
      "git rev-parse HEAD",
      "git ls-files",
      "git -C /workspace/repo ls-tree HEAD",
    ]) {
      const res = runPolicy(agent, cmdPayload(allowed))
      assert.equal(res.decision, undefined, `${agent} should allow: ${allowed} (got: ${res.reason})`)
    }

    for (const denied of [
      "git commit -m test",
      "git add .",
      "git checkout main",
      "git branch new-branch",
      "git branch -D old",
      "git push origin main",
      "git -c core.pager=sh log",
      "openspec list",
      "rm -f /tmp/a.txt",
      "rmdir /tmp/empty",
      "npm test",
      "cat a.txt > b.txt",
    ]) {
      const res = runPolicy(agent, cmdPayload(denied))
      assert.equal(res.decision, "deny", `${agent} should deny: ${denied}`)
    }
  }
})

test("denylist agents (main, codebuilder) allow normal dev commands and block destructive commands", () => {
  for (const agent of ["main", "codebuilder"]) {
    for (const allowed of [
      "go build ./...",
      "go test -v ./...",
      "npm test",
      "protoc --go_out=. api.proto",
      "rm -f /tmp/a.txt",
      "git push origin main",
      "git clean -n",
      "echo 'rm -rf is quoted text'",
    ]) {
      const res = runPolicy(agent, cmdPayload(allowed))
      assert.equal(res.decision, undefined, `${agent} should allow: ${allowed} (got: ${res.reason})`)
    }

    for (const denied of [
      "rm -rf /tmp/x",
      "cd /tmp && rm -r x",
      "sudo rm -Rf /tmp/x",
      "echo $(rm -rf /tmp/x)",
      'bash -c "rm -rf /tmp/x"',
      "git push --force origin main",
      "git -c color.ui=always push -f",
      "git reset --hard HEAD~1",
      "git clean -fd",
      "shutdown -h now",
      "reboot",
      "poweroff",
      "halt",
      "init 0",
      "su root",
      "dd if=/dev/zero of=/dev/sda",
      "mkfs.ext4 /dev/sdb",
      "fdisk /dev/sdb",
      "parted /dev/sdb",
      "iptables -F",
    ]) {
      const res = runPolicy(agent, cmdPayload(denied))
      assert.equal(res.decision, "deny", `${agent} should deny: ${denied}`)
    }
  }
})

test("policy hook fails closed on unknown profile or malformed stdin", () => {
  assert.equal(runPolicy("nonexistent", cmdPayload("ls")).decision, "deny")
  assert.equal(runPolicy("coder", "{not valid json").decision, "deny")
})

test("antigravity/keybindings.json is valid strict JSON using recognized agy CLI actions", () => {
  const kbPath = path.join(REPO_ROOT, "antigravity", "keybindings.json")
  const parsed = JSON.parse(readFileSync(kbPath, "utf8")) as Record<string, unknown>
  assert.equal(typeof parsed, "object")
  assert.ok(parsed !== null && !Array.isArray(parsed))

  const knownActions = new Set([
    "cli.clear_screen",
    "cli.cycle_mode",
    "cli.enter",
    "cli.escape",
    "cli.exit",
    "cli.suspend",
    "confirm.no",
    "confirm.yes",
    "edit.open_editor",
    "edit.paste",
    "edit.redo",
    "edit.undo",
    "edit.yank",
    "item.delete",
    "item.rename",
    "live.mute",
    "live.stop",
    "live.toggle",
    "navigation.down",
    "navigation.go_to_bottom",
    "navigation.go_to_top",
    "navigation.half_page_down",
    "navigation.half_page_up",
    "navigation.left",
    "navigation.page_down",
    "navigation.page_up",
    "navigation.right",
    "navigation.tab",
    "navigation.up",
    "prompt.insert_newline",
    "prompt.submit_alternate",
    "subagent.approve_fast",
    "subagent.jump_to_waiting",
    "swarm.board",
    "swarm.dismiss",
    "view.review_artifact",
    "view.toggle_trajectory",
    "vim.insert.insert_newline",
    "vim.insert.submit",
    "vim.normal.submit",
    "voice.start_dictation",
  ])
  const protectedActions = new Set(["cli.exit", "cli.escape", "cli.enter"])

  for (const [action, keys] of Object.entries(parsed)) {
    assert.ok(knownActions.has(action), `unknown agy keybinding action: ${action}`)
    assert.ok(Array.isArray(keys), `${action} must map to a string array`)
    for (const k of keys) {
      assert.equal(typeof k, "string")
      assert.ok(k.length > 0 && !/\s/.test(k), `invalid key sequence '${k}' for ${action}`)
    }
    if (protectedActions.has(action)) {
      assert.ok(keys.length > 0, `protected action ${action} must keep at least one binding`)
    }
  }
})
