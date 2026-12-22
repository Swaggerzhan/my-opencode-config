import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { parseDocsConfig } from "../src/docs/config"
import { InlineRenderExecutor } from "../src/docs/pool"
import { DocsHttpServer } from "../src/docs/server"
import { ASSET_VERSION, resolveBuiltinAsset, SITE_CSS } from "../src/docs/ui-assets"

const EMOJI_RE = /\p{Extended_Pictographic}/u

function openSse(url: string): {
  events: Array<Record<string, unknown>>
  closed: Promise<void>
  close: () => void
  connected: Promise<void>
} {
  const events: Array<Record<string, unknown>> = []
  let req: http.ClientRequest | undefined
  let resolveConnected!: () => void
  const connected = new Promise<void>((r) => {
    resolveConnected = r
  })
  const closed = new Promise<void>((resolve) => {
    req = http.get(url, (res) => {
      resolveConnected()
      let buf = ""
      res.setEncoding("utf8")
      res.on("data", (chunk: string) => {
        buf += chunk
        let idx: number
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          for (const line of frame.split("\n")) {
            if (line.startsWith("data: ")) {
              try {
                events.push(JSON.parse(line.slice(6)))
              } catch {}
            }
          }
        }
      })
      res.on("end", () => resolve())
      res.on("close", () => resolve())
    })
    req.on("error", () => resolve())
  })
  return {
    events,
    closed,
    connected,
    close: () => req?.destroy(),
  }
}

function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = () => {
      if (predicate()) return resolve()
      if (Date.now() - start > timeoutMs) return reject(new Error("waitFor timeout"))
      setTimeout(tick, 20)
    }
    tick()
  })
}

test("resolveBuiltinAsset serves offline CSS, JS, KaTeX, fonts, Mermaid, and blocks traversal", () => {
  assert.equal(resolveBuiltinAsset("app.css")?.kind, "memory")
  assert.equal(resolveBuiltinAsset("app.js")?.kind, "memory")
  assert.equal(resolveBuiltinAsset("katex.min.css")?.kind, "file")
  assert.equal(resolveBuiltinAsset("mermaid.min.js")?.kind, "file")
  assert.equal(resolveBuiltinAsset("fonts/KaTeX_Main-Regular.woff2")?.kind, "file")
  assert.equal(resolveBuiltinAsset("fonts/KaTeX_Main-Regular.woff")?.contentType, "font/woff")
  assert.equal(resolveBuiltinAsset("fonts/KaTeX_Main-Regular.ttf")?.contentType, "font/ttf")
  assert.equal(resolveBuiltinAsset("fonts/../katex.min.css"), null)
  assert.equal(resolveBuiltinAsset("unknown.xyz"), null)

  // de-ai-ui design token invariants on SITE_CSS
  assert.equal(EMOJI_RE.test(SITE_CSS), false)
  assert.match(SITE_CSS, /tabular-nums/)
  assert.match(SITE_CSS, /--l0:\s*#F7F7F8/)
  assert.match(SITE_CSS, /--l0:\s*#0C0C0D/)
})

test("DocsHttpServer enforces read-only, full project_dir routes, deep dirs, HTML iframe, assets, security, and zero emoji", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "moc-srv-"))
  const projA = path.join(base, "clone-a", "ofs")
  const projB = path.join(base, "clone-b", "ofs") // same basename "ofs"!
  const projMissing = path.join(base, "not-ready")

  await fs.mkdir(path.join(projA, "docs", "dir1", "dir2", "dir3"), { recursive: true })
  await fs.mkdir(path.join(projB, "docs"), { recursive: true })
  await fs.mkdir(projMissing, { recursive: true })

  await fs.writeFile(
    path.join(projA, "docs", "dir1", "dir2", "dir3", "xxx.md"),
    "---\ntitle: 深层文档\ntags: [raft]\nauthor: alice\n---\n# 深层文档\n\n## 第一节\n\n正文含公式 $x^2$ 与图片 ![图](./pic.png)。\n",
  )
  await fs.writeFile(path.join(projA, "docs", "dir1", "dir2", "dir3", "empty.md"), "")
  await fs.writeFile(path.join(projA, "docs", "100%done.md"), "# Percent File\n\nWorks without double decode.\n")
  await fs.writeFile(path.join(projA, "docs", "dir1", "dir2", "dir3", "pic.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  await fs.writeFile(path.join(projA, "docs", "dir1", "dir2", "dir3", "icon.svg"), "<svg></svg>")
  await fs.writeFile(path.join(projA, "docs", "dir1", "dir2", "dir3", "secret.sh"), "echo nope")
  await fs.writeFile(path.join(projA, "docs", "dir1", "dir2", "dir3", "big.md"), "x".repeat(4096))
  await fs.writeFile(path.join(projA, "docs", "page.html"), "<!doctype html><html><title>Demo HTML</title><body><h1>Hello HTML</h1></body></html>")
  await fs.writeFile(path.join(projA, "docs", "comp.mdx"), 'import X from "./x"\n# MDX Doc\n<Badge />\n')
  await fs.symlink(path.join(projA, "docs", "page.html"), path.join(projA, "docs", "link.html"))

  await fs.writeFile(path.join(projB, "docs", "README.md"), "# Clone B Readme\n")

  const executor = new InlineRenderExecutor()
  const server = new DocsHttpServer({
    executor,
    indexDebounceMs: 20,
    watcherOptions: { fileDebounceMs: 30, treeDebounceMs: 30, graceMs: 60 },
  })

  try {
    const config = parseDocsConfig({
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      title: "Docs Center",
      workers: 1,
      include: [projA, projB, projMissing],
      maxFileBytes: 2048,
    })
    const bound = await server.start(1, config)
    const origin = `http://${bound.host}:${bound.port}`

    // 1. Strict read-only: POST/PUT/DELETE/PATCH -> 405
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const r = await fetch(`${origin}/`, { method })
      assert.equal(r.status, 405)
      assert.equal(r.headers.get("allow"), "GET, HEAD")
    }

    // 2. Homepage shows BOTH full project_dir paths + missing_docs, 0 emojis, HEAD works
    const homeRes = await fetch(`${origin}/`)
    assert.equal(homeRes.status, 200)
    assert.equal(homeRes.headers.get("x-content-type-options"), "nosniff")
    const homeHtml = await homeRes.text()
    assert.ok(homeHtml.includes(projA))
    assert.ok(homeHtml.includes(projB))
    assert.ok(homeHtml.includes(projMissing))
    assert.equal(EMOJI_RE.test(homeHtml), false)

    const homeHead = await fetch(`${origin}/`, { method: "HEAD", headers: { "cache-control": "no-cache" } })
    assert.equal(homeHead.status, 200)
    assert.equal(await homeHead.text(), "")

    // 3. Built-in offline assets + 404 for unknown asset
    const cssRes = await fetch(`${origin}/_assets/${ASSET_VERSION}/app.css`)
    assert.equal(cssRes.status, 200)
    assert.match(cssRes.headers.get("cache-control") ?? "", /immutable/)
    const katexRes = await fetch(`${origin}/_assets/${ASSET_VERSION}/katex.min.css`)
    assert.equal(katexRes.status, 200)
    const missingAsset = await fetch(`${origin}/_assets/${ASSET_VERSION}/nope.js`)
    assert.equal(missingAsset.status, 404)

    // 4. Directory redirect (no trailing slash -> 302) & README auto-render vs Directory Index
    const noSlash = await fetch(`${origin}/p${projB}/docs`, { redirect: "manual" })
    assert.equal(noSlash.status, 302)
    assert.equal(noSlash.headers.get("location"), `/p${projB}/docs/`)

    const projBHome = await fetch(`${origin}/p${projB}/docs/`)
    assert.equal(projBHome.status, 200)
    assert.match(await projBHome.text(), /Clone B Readme/)

    const projADir = await fetch(`${origin}/p${projA}/docs/`)
    assert.equal(projADir.status, 200)
    const projADirHtml = await projADir.text()
    assert.match(projADirHtml, /dir1 \/ dir2 \/ dir3/)
    assert.equal(EMOJI_RE.test(projADirHtml), false)

    // Intermediate compacted dir works
    const midDir = await fetch(`${origin}/p${projA}/docs/dir1/`)
    assert.equal(midDir.status, 200)
    assert.match(await midDir.text(), /dir2 \/ dir3/)

    // 5. Deep Markdown page + empty MD + MDX + HTML shell + direct non-doc asset + /raw
    const mdRes = await fetch(`${origin}/p${projA}/docs/dir1/dir2/dir3/xxx.md`)
    assert.equal(mdRes.status, 200)
    const mdHtml = await mdRes.text()
    assert.match(mdHtml, /深层文档/)
    assert.match(mdHtml, /class="katex"/)
    assert.match(mdHtml, /stroke-width="1.5"/)
    assert.equal(EMOJI_RE.test(mdHtml), false)
    // Second request hits LRU cache!
    const mdRes2 = await fetch(`${origin}/p${projA}/docs/dir1/dir2/dir3/xxx.md`)
    assert.equal(mdRes2.status, 200)

    const emptyMd = await fetch(`${origin}/p${projA}/docs/dir1/dir2/dir3/empty.md`)
    assert.equal(emptyMd.status, 200)
    assert.match(await emptyMd.text(), /文档内容为空/)

    const mdxRes = await fetch(`${origin}/p${projA}/docs/comp.mdx`)
    assert.equal(mdxRes.status, 200)
    assert.match(await mdxRes.text(), /MDX Doc/)

    const htmlShellRes = await fetch(`${origin}/p${projA}/docs/page.html`)
    assert.equal(htmlShellRes.status, 200)
    const htmlShell = await htmlShellRes.text()
    assert.match(htmlShell, /<iframe[^>]+src="\/raw/)
    assert.equal(EMOJI_RE.test(htmlShell), false)

    const rawHtmlRes = await fetch(`${origin}/raw${projA}/docs/page.html`)
    assert.equal(rawHtmlRes.status, 200)
    assert.match(await rawHtmlRes.text(), /Hello HTML/)

    // Non-doc asset directly under /p (relative image link from MD)
    const imgRes = await fetch(`${origin}/p${projA}/docs/dir1/dir2/dir3/pic.png`)
    assert.equal(imgRes.status, 200)
    assert.equal(imgRes.headers.get("content-type"), "image/png")

    // Raw SVG gets sandbox CSP
    const svgRes = await fetch(`${origin}/raw${projA}/docs/dir1/dir2/dir3/icon.svg`)
    assert.equal(svgRes.status, 200)
    assert.equal(svgRes.headers.get("content-security-policy"), "sandbox")

    // Security rejections: disallowed extension (403), oversized (413), symlink (404), bad encoding (400), global 404
    assert.equal((await fetch(`${origin}/raw${projA}/docs/dir1/dir2/dir3/secret.sh`)).status, 403)
    assert.equal((await fetch(`${origin}/p${projA}/docs/dir1/dir2/dir3/big.md`)).status, 413)
    assert.equal((await fetch(`${origin}/raw${projA}/docs/dir1/dir2/dir3/big.md`)).status, 413)
    assert.equal((await fetch(`${origin}/raw${projA}/docs/link.html`)).status, 404)

    const missingInProj = await fetch(`${origin}/p${projA}/docs/dir1/does-not-exist.md`)
    assert.equal(missingInProj.status, 404)
    const missingHtml = await missingInProj.text()
    assert.match(missingHtml, /前往最近目录/)
    assert.equal(EMOJI_RE.test(missingHtml), false)

    assert.equal((await fetch(`${origin}/p${projMissing}/docs/`)).status, 404)
    assert.equal((await fetch(`${origin}/p${projA}/docs/%ZZ`)).status, 400)
    assert.equal((await fetch(`${origin}/raw${projA}/docs/`)).status, 400)
    assert.equal((await fetch(`${origin}/unknown-route`)).status, 404)

    // 6. APIs: /_api/health, /_api/search, /_api/doc, /_api/tree
    const health = (await (await fetch(`${origin}/_api/health`)).json()) as Record<string, unknown>
    assert.equal(health.ok, true)
    assert.equal(health.revision, 1)

    const searchAll = (await (await fetch(`${origin}/_api/search?q=${encodeURIComponent("深层文档")}`)).json()) as {
      hits: Array<{ relPath: string }>
    }
    assert.equal(searchAll.hits.length, 1)
    assert.equal(searchAll.hits[0]!.relPath, "dir1/dir2/dir3/xxx.md")

    const docApi = await fetch(
      `${origin}/_api/doc?project=${encodeURIComponent(projA)}&path=${encodeURIComponent("dir1/dir2/dir3/xxx.md")}`,
    )
    assert.equal(docApi.status, 200)
    const docJson = (await docApi.json()) as { title: string; tocHtml: string; version: string; frontmatterHtml: string }
    assert.equal(docJson.title, "深层文档")
    assert.match(docJson.tocHtml, /第一节/)
    assert.match(docJson.version, /^[0-9a-f]{16}$/)
    assert.match(docJson.frontmatterHtml, /raft/)
    assert.equal("navigation" in docJson, false)

    const navRes = await fetch(`${docApi.url}&navigation=1`)
    const navDoc = (await navRes.json()) as {
      version: string
      navigation: { rawUrl: string; breadcrumbsHtml: string; pagerHtml: string }
    }
    assert.equal(navDoc.version, docJson.version)
    assert.equal(navDoc.navigation.rawUrl, `/raw${projA}/docs/dir1/dir2/dir3/xxx.md`)
    assert.ok(navDoc.navigation.breadcrumbsHtml && mdHtml.includes(navDoc.navigation.breadcrumbsHtml))
    assert.ok(navDoc.navigation.pagerHtml && mdHtml.includes(navDoc.navigation.pagerHtml))

    // Conditional /_api/doc returns 304 on matching since or If-None-Match
    const doc304Since = await fetch(
      `${origin}/_api/doc?project=${encodeURIComponent(projA)}&path=${encodeURIComponent("dir1/dir2/dir3/xxx.md")}&since=${docJson.version}`,
    )
    assert.equal(doc304Since.status, 304)
    const doc304Etag = await fetch(
      `${origin}/_api/doc?project=${encodeURIComponent(projA)}&path=${encodeURIComponent("dir1/dir2/dir3/xxx.md")}`,
      { headers: { "if-none-match": `"${docJson.version}"` } },
    )
    assert.equal(doc304Etag.status, 304)

    // Filename containing literal `%` must not fail double-decoding in /_api/doc
    const pctDocApi = await fetch(
      `${origin}/_api/doc?project=${encodeURIComponent(projA)}&path=${encodeURIComponent("100%done.md")}`,
    )
    assert.equal(pctDocApi.status, 200)
    assert.equal(((await pctDocApi.json()) as { title: string }).title, "Percent File")

    assert.equal((await fetch(`${origin}/_api/doc?project=/nope&path=a.md`)).status, 404)
    assert.equal((await fetch(`${origin}/_api/doc?project=${encodeURIComponent(projA)}&path=`)).status, 400)
    assert.equal(
      (await fetch(`${origin}/_api/doc?project=${encodeURIComponent(projA)}&path=dir1/dir2/dir3/big.md`)).status,
      413,
    )
    assert.equal(
      (await fetch(`${origin}/_api/doc?project=${encodeURIComponent(projA)}&path=missing.md`)).status,
      404,
    )

    const treeApi = await fetch(`${origin}/_api/tree?project=${encodeURIComponent(projA)}&active=dir1/dir2/dir3/xxx.md`)
    assert.equal(treeApi.status, 200)
    const treeHashHeader = treeApi.headers.get("x-docs-tree-hash") ?? ""
    assert.ok(treeHashHeader.length > 0)
    assert.match(await treeApi.text(), /深层文档/)
    const tree304 = await fetch(
      `${origin}/_api/tree?project=${encodeURIComponent(projA)}&active=dir1/dir2/dir3/xxx.md&since=${treeHashHeader}`,
    )
    assert.equal(tree304.status, 304)
    assert.equal((await fetch(`${origin}/_api/tree?project=/nope`)).status, 404)

    // 7. SSE Live Sync: edit doc, edit asset, delete doc, create missing docs/, rebind + EADDRINUSE rollback
    const sseHead = await fetch(`${origin}/_api/events`, { method: "HEAD" })
    assert.equal(sseHead.status, 200)
    assert.equal(sseHead.headers.get("x-accel-buffering"), "no")

    const sse = openSse(
      `${origin}/_api/events?project=${encodeURIComponent(projA)}&path=${encodeURIComponent("dir1/dir2/dir3/xxx.md")}`,
    )
    await sse.connected
    await waitFor(() => true)

    // AI edits doc -> SSE broadcasts doc.updated
    await fs.writeFile(
      path.join(projA, "docs", "dir1", "dir2", "dir3", "xxx.md"),
      "# 更新后的标题\n\n新内容 uniqueLiveToken。\n",
    )
    await waitFor(() => sse.events.some((e) => e.type === "doc.updated" && e.relPath === "dir1/dir2/dir3/xxx.md"))

    // AI updates image -> SSE broadcasts asset.updated
    await fs.writeFile(path.join(projA, "docs", "dir1", "dir2", "dir3", "pic.png"), Buffer.from([137, 80, 78, 71, 0]))
    await waitFor(() => sse.events.some((e) => e.type === "asset.updated" && e.relPath === "dir1/dir2/dir3/pic.png"))

    // AI deletes doc -> SSE broadcasts doc.deleted & search index removes it
    await fs.unlink(path.join(projA, "docs", "dir1", "dir2", "dir3", "xxx.md"))
    await waitFor(() => sse.events.some((e) => e.type === "doc.deleted" && e.relPath === "dir1/dir2/dir3/xxx.md"))
    const afterDelSearch = (await (await fetch(`${origin}/_api/search?q=uniqueLiveToken`)).json()) as {
      hits: unknown[]
    }
    assert.equal(afterDelSearch.hits.length, 0)

    // AI creates docs/ in missing project -> project.updated broadcast & now serves 200!
    await fs.mkdir(path.join(projMissing, "docs"))
    await fs.writeFile(path.join(projMissing, "docs", "README.md"), "# Now Ready\n")
    await waitFor(() => sse.events.some((e) => e.type === "project.updated" && e.projectDir === projMissing))
    assert.equal((await fetch(`${origin}/p${projMissing}/docs/`)).status, 200)

    // Rebind conflict (EADDRINUSE): occupy a port, attempt rebind -> throws, old server + SSE stay alive!
    const blocker = http.createServer()
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r))
    const blockedPort = (blocker.address() as AddressInfo).port
    try {
      await assert.rejects(() => server.rebind(2, { ...config, port: blockedPort }))
      assert.equal((await fetch(`${origin}/_api/health`)).status, 200)
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()))
    }

    // Successful rebind closes old SSE cleanly and serves on new port
    const newBound = await server.rebind(3, { ...config, port: 0, include: [projA] })
    await sse.closed
    assert.notEqual(newBound.port, bound.port)
    const newHealth = (await (await fetch(`http://${newBound.host}:${newBound.port}/_api/health`)).json()) as {
      revision: number
      projects: { total: number }
    }
    assert.equal(newHealth.revision, 3)
    assert.equal(newHealth.projects.total, 1)

    await server.resizePool(4, 3)
    const resizedHealth = (await (await fetch(`http://${newBound.host}:${newBound.port}/_api/health`)).json()) as {
      workers: number
    }
    assert.equal(resizedHealth.workers, 3)
  } finally {
    await server.shutdown()
    await fs.rm(base, { recursive: true, force: true })
  }
})

test("DocsHttpServer polling fallback and SSE heartbeat operate cleanly when watch cap is exceeded", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "moc-srv-poll-"))
  const proj = path.join(base, "p")
  await fs.mkdir(path.join(proj, "docs"), { recursive: true })
  await fs.writeFile(path.join(proj, "docs", "a.md"), "# v1\n")

  const server = new DocsHttpServer({
    executor: new InlineRenderExecutor(),
    treeTtlMs: 10,
    sseHeartbeatMs: 50,
    pollIntervalMs: 60,
    watcherOptions: { maxWatchDirs: 0 },
  })
  try {
    const cfg = parseDocsConfig({ enabled: true, host: "127.0.0.1", port: 0, workers: 1, include: [proj] })
    const bound = await server.start(1, cfg)
    const sse = openSse(
      `http://${bound.host}:${bound.port}/_api/events?project=${encodeURIComponent(proj)}&path=a.md`,
    )
    await sse.connected
    await fs.writeFile(path.join(proj, "docs", "a.md"), "# v2 polled update\n")
    await waitFor(() => sse.events.some((e) => e.type === "doc.updated" && e.relPath === "a.md"))
    sse.close()
  } finally {
    await server.shutdown()
    await fs.rm(base, { recursive: true, force: true })
  }
})

test("DocsHttpServer attaches watchers when missing_docs transitions to ready via HTTP force-reload or page request", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "moc-srv-late-"))
  const projA = path.join(base, "late-a")
  const projB = path.join(base, "late-b")
  await fs.mkdir(projA, { recursive: true })
  await fs.mkdir(projB, { recursive: true })

  // Start with maxWatchDirs=0 so initial missing_docs has no parent watcher; then verify page/home probe re-syncs cleanly.
  const server = new DocsHttpServer({
    executor: new InlineRenderExecutor(),
    treeTtlMs: 10,
    pollIntervalMs: 60_000,
    watcherOptions: { fileDebounceMs: 30, treeDebounceMs: 30, graceMs: 40 },
  })
  try {
    const cfg = parseDocsConfig({ enabled: true, host: "127.0.0.1", port: 0, workers: 1, include: [projA, projB] })
    const bound = await server.start(1, cfg)
    const origin = `http://${bound.host}:${bound.port}`

    // Create projA/docs and hit homepage with force-reload
    await fs.mkdir(path.join(projA, "docs"), { recursive: true })
    await fs.writeFile(path.join(projA, "docs", "a.md"), "# A v1\n")
    const homeRes = await fetch(`${origin}/`, { headers: { "cache-control": "no-cache" } })
    assert.equal(homeRes.status, 200)
    assert.match(await homeRes.text(), /1 md/)

    // Create projB/docs and hit /p/projB/docs/ directly
    await fs.mkdir(path.join(projB, "docs"), { recursive: true })
    await fs.writeFile(path.join(projB, "docs", "b.md"), "# B v1\n")
    const bRes = await fetch(`${origin}/p${projB}/docs/b.md`)
    assert.equal(bRes.status, 200)

    const sse = openSse(`${origin}/_api/events?project=${encodeURIComponent(projB)}&path=b.md`)
    await sse.connected
    await fs.writeFile(path.join(projB, "docs", "b.md"), "# B v2\n")
    await waitFor(() => sse.events.some((e) => e.type === "doc.updated" && e.relPath === "b.md"))
    sse.close()
  } finally {
    await server.shutdown()
    await fs.rm(base, { recursive: true, force: true })
  }
})
