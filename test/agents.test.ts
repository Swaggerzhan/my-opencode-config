import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import path from "node:path"
import test from "node:test"
import { parse, type ParseError } from "jsonc-parser"
import { parseAgent } from "../src/agents"
import { LUMEN_TOOLS } from "../src/lumen-review"
import { packageRoot } from "../src/paths"

const SOURCE = `---
description: "Example: test"
mode: all
color: "#22C55E"
permissions:
  - action: "*"
    resource: "*"
    effect: deny
  - action: read
    resource: "src/**"
    effect: allow
---

First paragraph.
---
Second paragraph.
`

test("parseAgent uses the filename ID, ordered YAML rules and complete Markdown body", () => {
  const agent = parseAgent("example", SOURCE.replaceAll("\n", "\r\n"))
  assert.equal(agent.id, "example")
  assert.equal(agent.description, "Example: test")
  assert.equal(agent.mode, "all")
  assert.equal(agent.color, "#22C55E")
  assert.equal(agent.system, "First paragraph.\r\n---\r\nSecond paragraph.")
  assert.deepEqual(agent.permissions, [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "src/**", effect: "allow" },
  ])
})

test("parseAgent rejects broken templates instead of registering unrestricted defaults", () => {
  assert.throws(() => parseAgent("main", "no frontmatter"))
  assert.throws(() => parseAgent("main", SOURCE.replace("mode: all", "mode: unknown")))
  assert.throws(() => parseAgent("main", SOURCE.replace("effect: deny", "effect: typo")))
  assert.throws(() => parseAgent("main", SOURCE.split("First paragraph")[0]))
})

function matchGlob(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  return new RegExp(`^${escaped}$`).test(value)
}

function effectiveEffect(
  rules: ReadonlyArray<{ action: string; resource: string; effect: string }>,
  action: string,
  resource = "*",
): string | undefined {
  let matched: string | undefined
  for (const rule of rules) {
    if (!matchGlob(rule.resource, resource)) continue
    if (matchGlob(rule.action, action)) {
      matched = rule.effect
    }
  }
  return matched
}

test("only review agent allows lumen_* tools; global floor and all other agents deny them", async () => {
  const errors: ParseError[] = []
  const opencode = parse(await fs.readFile(path.join(packageRoot, "opencode.jsonc"), "utf8"), errors)
  assert.deepEqual(errors, [])
  const globalRules = opencode.permissions as Array<{ action: string; resource: string; effect: string }>

  for (const tool of LUMEN_TOOLS) {
    assert.equal(effectiveEffect(globalRules, tool), "deny", `opencode.jsonc must deny ${tool}`)
  }

  const agentsDir = path.join(packageRoot, "agents")
  const files = (await fs.readdir(agentsDir)).filter((f) => f.endsWith(".md")).sort()
  assert.ok(files.includes("review.md"))

  for (const file of files) {
    const id = file.slice(0, -3)
    const agent = parseAgent(id, await fs.readFile(path.join(agentsDir, file), "utf8"))
    const combined = [...globalRules, ...agent.permissions]
    const expected = id === "review" ? "allow" : "deny"
    for (const tool of LUMEN_TOOLS) {
      assert.equal(
        effectiveEffect(combined, tool),
        expected,
        `agent "${id}" expected ${expected} for ${tool}`,
      )
    }
    if (id === "review") {
      assert.equal(agent.mode, "primary")
      assert.equal(effectiveEffect(combined, "shell"), "allow")
      assert.equal(effectiveEffect(combined, "shell", "git diff HEAD~1 HEAD"), "allow")
      assert.equal(effectiveEffect(combined, "shell", "rm -rf /tmp/x"), "deny")
      assert.equal(effectiveEffect(combined, "shell", "git reset --hard HEAD"), "deny")
      assert.equal(effectiveEffect(combined, "read", "build/out.o"), "deny")
      for (const blocked of [
        "edit",
        "sbash",
        "subagent",
        "question",
        "webfetch",
        "websearch",
        "tavily_tavily_search",
        "dep_search_search_code",
      ]) {
        assert.equal(effectiveEffect(combined, blocked), "deny", `review must deny ${blocked}`)
      }
    }
  }
})
