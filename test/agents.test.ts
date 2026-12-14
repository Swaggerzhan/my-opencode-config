import assert from "node:assert/strict"
import test from "node:test"
import { parseAgent } from "../src/agents"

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
