import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { setupTools } from "../src/tools"

type HookEvent = { agent: string; sessionID: string; tools: Record<string, unknown> }

async function setup(directory = "/tmp") {
  const added: Array<{
    name: string
    options?: { codemode?: boolean }
    execute: (input: unknown, ctx: unknown) => Promise<{ content: string }>
  }> = []
  let hookFn: ((event: HookEvent) => void) | undefined
  const ctx = {
    location: { directory },
    tool: { transform: async (fn: (editor: { add: (tool: never) => void }) => void) => fn({ add: (tool) => added.push(tool) }) },
    session: {
      hook: async (_name: string, fn: (event: HookEvent) => void) => {
        hookFn = fn
        return { dispose: () => {} }
      },
    },
  }
  await setupTools(ctx as never)
  const sbash = added.find((tool) => tool.name === "sbash")
  assert.ok(sbash, "sbash tool registered")
  assert.ok(hookFn, "context hook registered")
  return { sbash, hook: hookFn }
}

test("sbash is registered as a direct tool", async () => {
  const { sbash } = await setup()
  assert.equal(sbash.options?.codemode, false)
})

test("sbash rejects commands outside the whitelist", async () => {
  const { sbash } = await setup()
  const out = await sbash.execute({ command: "curl" }, {})
  assert.match(out.content, /command not allowed: curl/)
})

test("sbash ls rejects relative paths", async () => {
  const { sbash } = await setup()
  const out = await sbash.execute({ command: "ls", path: "etc" }, {})
  assert.match(out.content, /requires an absolute path/)
})

test("sbash ls executes with fixed flags", async () => {
  const { sbash } = await setup()
  const out = await sbash.execute({ command: "ls", path: "/tmp" }, {})
  assert.match(out.content, /total \d+/)
})

test("context hook hides shell for restricted agents", async () => {
  const { hook } = await setup()
  const event: HookEvent = { agent: "coder", sessionID: "s1", tools: { shell: {}, sbash: {}, read: {} } }
  hook(event)
  assert.deepEqual(Object.keys(event.tools), ["sbash", "read"])
})

test("context hook hides sbash for full-shell agents", async () => {
  const { hook } = await setup()
  const event: HookEvent = { agent: "main", sessionID: "s2", tools: { shell: {}, sbash: {} } }
  hook(event)
  assert.deepEqual(Object.keys(event.tools), ["shell"])
})

test("context hook hides shell and keeps sbash for review agent", async () => {
  const { hook } = await setup()
  const event: HookEvent = { agent: "review", sessionID: "s3", tools: { shell: {}, sbash: {}, read: {} } }
  hook(event)
  assert.deepEqual(Object.keys(event.tools), ["sbash", "read"])
})

test("sbash enforces read-only git and ls whitelist for review agent", async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "moc-review-git-"))
  try {
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repo,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Tester",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Tester",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
        stdio: "pipe",
      })
    git("init", "-q", "-b", "main")
    await fs.writeFile(path.join(repo, "a.txt"), "before\n")
    git("add", "a.txt")
    git("commit", "-qm", "base")
    await fs.writeFile(path.join(repo, "a.txt"), "after\n")
    git("commit", "-qam", "change")

    const { sbash } = await setup(repo)
    const reviewCtx = { agent: "review" }

    // Allowed read-only commands
    const diff = await sbash.execute({ command: "git", args: "diff HEAD~1 HEAD" }, reviewCtx)
    assert.match(diff.content, /-before/)
    assert.match(diff.content, /\+after/)

    const show = await sbash.execute({ command: "git", args: "show HEAD:a.txt" }, reviewCtx)
    assert.equal(show.content, "after")

    const ls = await sbash.execute({ command: "ls", path: repo }, reviewCtx)
    assert.match(ls.content, /a\.txt/)

    // Disallowed commands and write/bypass attempts
    for (const cmd of ["rm", "rmdir", "openspec"]) {
      const out = await sbash.execute({ command: cmd, path: path.join(repo, "a.txt") }, reviewCtx)
      assert.match(out.content, /command not allowed for review agent/)
    }
    for (const args of [
      "",
      "-c core.pager=cat diff",
      "-C /tmp status",
      "checkout HEAD~1",
      "reset --hard HEAD~1",
      "commit --allow-empty -m nope",
      "clean -fd",
      "diff --output=/tmp/out HEAD~1 HEAD",
      "diff --output /tmp/out HEAD~1 HEAD",
    ]) {
      const out = await sbash.execute({ command: "git", args }, reviewCtx)
      assert.match(out.content, /not allowed for review agent|requires a read-only subcommand/, `args="${args}" -> ${out.content}`)
    }
  } finally {
    await fs.rm(repo, { recursive: true, force: true })
  }
})
