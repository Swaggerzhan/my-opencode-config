import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import test from "node:test"
import { LUMEN_TOOLS, parseLoopbackHttpOrigin, setupLumenReview } from "../src/lumen-review"

type RegisteredTool = {
  name: string
  options?: { codemode?: boolean }
  execute: (input: unknown, ctx: { sessionID: string; signal?: AbortSignal }) => Promise<{ content: string }>
}

async function setupHarness(sessions: Record<string, { metadata?: Record<string, unknown> }>) {
  const added = new Map<string, RegisteredTool>()
  let getCalls = 0
  let disposed = false
  const ctx = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        getCalls += 1
        return { id: sessionID, ...(sessions[sessionID] ?? {}) }
      },
    },
    tool: {
      transform: async (fn: (editor: { add: (tool: RegisteredTool) => void }) => void) => {
        fn({
          add: (tool) => {
            added.set(tool.name, tool)
          },
        })
        return {
          dispose: async () => {
            disposed = true
          },
        }
      },
    },
  }
  const cleanup = await setupLumenReview(ctx as never)
  return {
    tools: added,
    cleanup,
    getCalls: () => getCalls,
    disposed: () => disposed,
  }
}

async function startMockLumen() {
  const comments: Array<{
    id: string | null
    source: string
    author: string
    severity?: string
    path: string
    side: string
    line: number
    body: string
  }> = [
    {
      id: null,
      source: "human_published",
      author: "lin",
      path: "src/cache.rs",
      side: "new",
      line: 10,
      body: "Existing human comment",
    },
  ]
  let nextId = 1

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      const send = (status: number, body?: unknown) => {
        if (body === undefined) {
          res.writeHead(status, { "content-length": "0" })
          res.end()
          return
        }
        const json = JSON.stringify(body)
        res.writeHead(status, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(json)),
        })
        res.end(json)
      }

      if (req.method === "POST" && url.pathname === "/v1/comments") {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          path: string
          side: string
          line: number
          severity?: string
          body: string
        }
        if (payload.path === "missing.rs") {
          send(400, { error: "file not in review", valid_files: ["src/cache.rs"] })
          return
        }
        const id = `ai_${nextId++}`
        comments.push({
          id,
          source: "ai",
          author: "Review",
          severity: payload.severity,
          path: payload.path,
          side: payload.side,
          line: payload.line,
          body: payload.body,
        })
        send(201, { id, path: payload.path, side: payload.side, line: payload.line })
        return
      }

      if (req.method === "GET" && url.pathname === "/v1/comments") {
        const filterPath = url.searchParams.get("path")
        const list = filterPath ? comments.filter((c) => c.path === filterPath) : comments
        send(200, { comments: list })
        return
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/v1/comments/")) {
        const id = decodeURIComponent(url.pathname.slice("/v1/comments/".length))
        const idx = comments.findIndex((c) => c.source === "ai" && c.id === id)
        if (idx === -1) {
          send(404, { error: "comment not found" })
          return
        }
        comments.splice(idx, 1)
        send(204)
        return
      }

      send(404, { error: "not found" })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  const close = () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  return { url: `http://127.0.0.1:${port}`, close }
}

test("parseLoopbackHttpOrigin accepts only plain loopback HTTP origins", () => {
  assert.equal(parseLoopbackHttpOrigin("http://127.0.0.1:41234"), "http://127.0.0.1:41234")
  assert.equal(parseLoopbackHttpOrigin("http://127.0.0.1:41234/"), "http://127.0.0.1:41234")
  assert.equal(parseLoopbackHttpOrigin("http://[::1]:41234"), "http://[::1]:41234")

  for (const rejected of [
    "",
    "not-a-url",
    "https://127.0.0.1:41234",
    "http://0.0.0.0:41234",
    "http://192.0.2.1:41234",
    "http://localhost:41234",
    "http://127.0.0.1:41234/v1/comments",
    "http://127.0.0.1:41234/?token=1",
    "http://127.0.0.1:41234/#hash",
    "http://user:pass@127.0.0.1:41234",
  ]) {
    assert.equal(parseLoopbackHttpOrigin(rejected), null, `expected rejection for ${rejected}`)
  }
})

test("registers all three lumen_* tools with codemode disabled", async () => {
  const { tools, cleanup, disposed } = await setupHarness({})
  assert.deepEqual([...tools.keys()].sort(), [...LUMEN_TOOLS].sort())
  for (const name of LUMEN_TOOLS) {
    assert.equal(tools.get(name)?.options?.codemode, false)
  }
  await cleanup()
  assert.equal(disposed(), true)
})

test("lumen tools forward POST/GET/DELETE, surface 400 errors, cache endpoint, and degrade on disconnect", async () => {
  const server = await startMockLumen()
  const sessions: Record<string, { metadata?: Record<string, unknown> }> = {
    ses_live: { metadata: { lumen: { url: server.url } } },
    ses_plain: {},
    ses_bad: { metadata: { lumen: { url: "http://192.0.2.1:41234" } } },
  }
  const { tools, cleanup, getCalls } = await setupHarness(sessions)
  const add = tools.get("lumen_add_comment")!
  const list = tools.get("lumen_list_comments")!
  const del = tools.get("lumen_delete_comment")!

  try {
    // 1. Unattached manual review session degrades gracefully without throwing.
    const unattached = await list.execute({}, { sessionID: "ses_plain" })
    assert.match(unattached.content, /No Lumen review server is attached/)

    // 2. Non-loopback callback URL is rejected cleanly.
    const bad = await list.execute({}, { sessionID: "ses_bad" })
    assert.match(bad.content, /invalid non-loopback/)

    // 3. List existing human comments.
    const initial = await list.execute({}, { sessionID: "ses_live" })
    assert.match(initial.content, /\[human_published\] src\/cache\.rs \(new L10\) by @lin: Existing human comment/)
    const callsAfterFirst = getCalls()

    // 4. Add valid AI comment; endpoint is cached (no extra session.get call).
    const created = await add.execute(
      {
        path: "src/cache.rs",
        side: "new",
        line: 41,
        severity: "warning",
        body: "Prefer `remove(key)` over `clear()`.",
      },
      { sessionID: "ses_live" },
    )
    assert.match(created.content, /Added inline comment ai_1 at src\/cache\.rs \(new L41\)/)
    assert.equal(getCalls(), callsAfterFirst)

    // 5. Validation error (HTTP 400) is passed through verbatim for model self-correction.
    const invalidPath = await add.execute(
      { path: "missing.rs", side: "new", line: 1, body: "Oops" },
      { sessionID: "ses_live" },
    )
    assert.match(invalidPath.content, /HTTP 400/)
    assert.match(invalidPath.content, /valid_files/)

    // 6. Scalar input validation rejects malformed arguments locally.
    const badLine = await add.execute(
      { path: "src/cache.rs", side: "new", line: 0, body: "Oops" },
      { sessionID: "ses_live" },
    )
    assert.match(badLine.content, /positive integer/)

    // 7. Filtered GET returns both human and AI comments.
    const listed = await list.execute({ path: "src/cache.rs" }, { sessionID: "ses_live" })
    assert.match(listed.content, /\[ai ai_1 \| warning\] src\/cache\.rs \(new L41\) by Review/)

    // 8. DELETE removes AI comment (204) and reports 404 when already deleted.
    const removed = await del.execute({ id: "ai_1" }, { sessionID: "ses_live" })
    assert.match(removed.content, /Deleted AI comment ai_1/)
    const missing = await del.execute({ id: "ai_1" }, { sessionID: "ses_live" })
    assert.match(missing.content, /HTTP 404/)

    // 9. When Lumen closes, tool degrades gracefully and evicts cached endpoint.
    await server.close()
    const closed = await add.execute(
      { path: "src/cache.rs", side: "new", line: 41, body: "Late comment" },
      { sessionID: "ses_live" },
    )
    assert.match(closed.content, /unreachable or closed/)

    // Next call re-queries session.get because the dead endpoint was evicted.
    await list.execute({}, { sessionID: "ses_live" })
    assert.equal(getCalls(), callsAfterFirst + 1)
  } finally {
    await cleanup()
    await server.close().catch(() => {})
  }
})
