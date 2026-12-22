import assert from "node:assert/strict"
import { existsSync, promises as fs, readdirSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { chromium } from "playwright-core"
import { parseDocsConfig } from "../src/docs/config"
import { InlineRenderExecutor } from "../src/docs/pool"
import { DocsHttpServer } from "../src/docs/server"
import { ASSET_VERSION } from "../src/docs/ui-assets"
import { packageRoot } from "../src/paths"

function findChromiumExecutable(): string | null {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH
  }
  const cacheDir = path.join(os.homedir(), ".cache", "ms-playwright")
  if (existsSync(cacheDir)) {
    const entries = readdirSync(cacheDir)
      .filter((name) => name.startsWith("chromium-"))
      .sort()
      .reverse()
    for (const dir of entries) {
      for (const rel of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
        const candidate = path.join(cacheDir, dir, rel)
        if (existsSync(candidate)) return candidate
      }
    }
  }
  for (const bin of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"]) {
    if (existsSync(bin)) return bin
  }
  return null
}

const CHROME_PATH = findChromiumExecutable()

test("Markdown navigation keeps the reader mounted and follows live edits to the new file", { skip: !CHROME_PATH }, async () => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "moc-nav-"))
  const docs = path.join(project, "docs")
  const file = "第二篇 100%.mdx"
  const rel = `guide/${file}`
  const initial = `---\ntags: [nav-tag]\n---\n# Target\n\n[Relative](./next.md)\n\n${"Paragraph\n\n".repeat(40)}## Needle\n`
  await fs.mkdir(path.join(docs, "guide"), { recursive: true })
  await fs.writeFile(path.join(docs, "README.md"), "# Entry\n")
  await fs.writeFile(path.join(docs, rel), initial)
  await fs.writeFile(path.join(docs, "last.md"), "# Last\n")
  const server = new DocsHttpServer({
    executor: new InlineRenderExecutor(),
    indexDebounceMs: 20,
    watcherOptions: { fileDebounceMs: 40, treeDebounceMs: 40, graceMs: 60 },
  })
  const browser = await chromium.launch({ executablePath: CHROME_PATH! })
  try {
    const bound = await server.start(1, parseDocsConfig({ enabled: true, port: 0, include: [project] }))
    const base = `http://${bound.host}:${bound.port}/p${project}/docs/`
    const target = `${base}guide/${encodeURIComponent(file)}`
    const page = await browser.newPage()
    page.setDefaultTimeout(6000)
    const errors: string[] = []
    page.on("pageerror", (err) => errors.push(err.message))
    await page.goto(base, { waitUntil: "networkidle" })
    await page.evaluate(() => { document.getElementById("docs-sidebar")!.dataset.mounted = "yes" })
    await page.fill("#sidebar-filter", "md")
    await page.click(`.tree-file-link[title="${rel}"]`)
    await page.waitForURL(target)
    assert.equal(await page.title(), "Target · Docs Center")
    assert.equal(await page.inputValue("#sidebar-filter"), "md")
    assert.equal(await page.getAttribute(".tree-file-link.active", "title"), rel)
    assert.equal(await page.textContent(".crumb-current"), file)
    assert.equal(await page.textContent(".fm-tag"), "nav-tag")
    assert.equal(await page.textContent(".pager-link.next .pager-title"), "Last")
    assert.equal(await page.getAttribute(".doc-actions a", "href"), `/raw${project}/docs/guide/${encodeURIComponent(file)}`)
    assert.equal(await page.locator('#doc-article-body a[href="./next.md"]').evaluate((a) => (a as HTMLAnchorElement).href), `${base}guide/next.md`)
    assert.match(await page.innerText("#doc-toc-list"), /Needle/)

    await page.goBack()
    await page.waitForSelector('.tree-file-link.active[title="README.md"]')
    assert.equal(page.url(), base)
    await page.goForward()
    await page.waitForSelector(`.tree-file-link.active[title="${rel}"]`)
    await page.click(".pager-link.next")
    await page.waitForURL(`${base}last.md`)
    await page.keyboard.press("Control+k")
    await page.fill("#search-modal-input", "Needle")
    await page.waitForSelector(".search-hit")
    await page.keyboard.press("Enter")
    await page.waitForURL(`${target}#needle`)
    assert.ok(await page.evaluate(() => window.scrollY > 0))
    assert.equal(await page.locator("#search-backdrop.open").count(), 0)

    // An old file's update must not overwrite the current one or unpause live sync.
    await page.click('[data-action="toggle-sync"]')
    await fs.writeFile(path.join(docs, rel), "# Pending\n")
    await page.waitForSelector("#banner-pending")
    await page.click('.tree-file-link[title="last.md"]')
    await page.waitForURL(`${base}last.md`)
    assert.equal(await page.locator("#banner-pending").count(), 0)
    assert.equal(await page.textContent(".sync-label"), "已暂停")
    await page.click('[data-action="toggle-sync"]')
    await fs.writeFile(path.join(docs, rel), "# OldFileEdited\n")
    await page.waitForSelector(`.tree-file-link[title="${rel}"]:has-text("OldFileEdited")`)
    assert.equal(await page.title(), "Last · Docs Center")
    await fs.writeFile(path.join(docs, "last.md"), "# ActiveFileEdited\n")
    await page.waitForSelector("#doc-article-body:has-text('ActiveFileEdited')")
    assert.equal(await page.getAttribute(".tree-file-link.active", "title"), "last.md")

    // Hold a navigation response until an edit to the target has already been broadcast.
    await page.route(
      (url) => url.pathname === "/_api/doc" && url.searchParams.has("navigation"),
      async (route) => {
        const response = await route.fetch()
        await fs.writeFile(path.join(docs, rel), "# EditedDuringSwitch\n")
        await page.waitForSelector(`.tree-file-link[title="${rel}"]:has-text("EditedDuringSwitch")`)
        await route.fulfill({ response })
      },
      { times: 1 },
    )
    await page.click(`.tree-file-link[title="${rel}"]`)
    await page.waitForSelector("#doc-article-body:has-text('EditedDuringSwitch')")
    assert.equal(page.url(), target)
    assert.equal(await page.getAttribute("#docs-sidebar", "data-mounted"), "yes")
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
    await server.shutdown()
    await fs.rm(project, { recursive: true, force: true })
  }
})

test("Frontend UI in real Chromium: layout geometry, line spacing, KaTeX, Mermaid, search, theme, and live SSE", { skip: !CHROME_PATH }, async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "moc-fe-"))
  const liveProj = path.join(tmpBase, "live-proj")
  await fs.mkdir(path.join(liveProj, "docs"), { recursive: true })
  const liveFile = path.join(liveProj, "docs", "live.md")
  await fs.writeFile(
    liveFile,
    `# Live Sync Initial\n\n第一版正文内容。\n\n\`\`\`mermaid\nsequenceDiagram\n    A->>B: hello\n\`\`\`\n`,
  )
  await fs.writeFile(
    path.join(liveProj, "docs", "frame.html"),
    `<!doctype html><html><title>Frame</title><body><h1>Embedded HTML</h1></body></html>`,
  )

  const server = new DocsHttpServer({
    executor: new InlineRenderExecutor(),
    indexDebounceMs: 20,
    watcherOptions: { fileDebounceMs: 40, treeDebounceMs: 40, graceMs: 60 },
  })

  const browser = await chromium.launch({ executablePath: CHROME_PATH! })
  try {
    const bound = await server.start(
      1,
      parseDocsConfig({
        enabled: true,
        host: "127.0.0.1",
        port: 0,
        title: "Docs Center",
        workers: 1,
        include: [packageRoot, liveProj],
      }),
    )
    const origin = `http://${bound.host}:${bound.port}`

    const page = await browser.newPage({ viewport: { width: 1600, height: 900 } })
    const errors: string[] = []
    page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`))
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`)
    })

    // 1. Homepage (/) check: wide container, full project_dir paths, zero errors
    await page.goto(`${origin}/`, { waitUntil: "networkidle" })
    const homeMetrics = await page.evaluate(() => {
      const container = document.querySelector(".home-container")!.getBoundingClientRect()
      const cards = Array.from(document.querySelectorAll("[data-project-card]"))
      return { containerW: container.width, cardCount: cards.length }
    })
    assert.ok(homeMetrics.containerW >= 1200, `expected wide homepage container, got ${homeMetrics.containerW}`)
    assert.equal(homeMetrics.cardCount, 2)

    // 2. Comprehensive example.md check: layout, code spacing, topbar alignment, TOC, KaTeX, Mermaid
    await page.goto(`${origin}/p${packageRoot}/docs/example.md`, { waitUntil: "networkidle" })
    await page.waitForFunction(() => document.querySelectorAll(".mermaid-stage svg").length >= 3, { timeout: 10_000 })

    const docMetrics = await page.evaluate(() => {
      const mainR = document.querySelector(".main-surface")!.getBoundingClientRect()
      const articleR = document.querySelector(".article-wrap")!.getBoundingClientRect()
      const proseR = document.querySelector(".prose")!.getBoundingClientRect()
      const tableR = document.querySelector(".prose table")!.getBoundingClientRect()
      const syncBtnR = document.querySelector(".sync-btn")!.getBoundingClientRect()
      const syncDot = document.querySelector(".sync-dot")!
      const syncLabel = document.querySelector(".sync-label")!
      const topbarChildren = Array.from(document.querySelectorAll(".topbar-right > *")).map((el) => {
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right, h: r.height }
      })
      const codeLines = Array.from(document.querySelectorAll(".code-block pre.shiki .code-line")).slice(0, 6).map((el) => {
        const r = el.getBoundingClientRect()
        return { top: r.top, bottom: r.bottom, h: r.height }
      })
      const tocAside = document.querySelector(".toc-aside")!
      return {
        mainSurface: { w: mainR.width, h: mainR.height },
        articleWrap: { w: articleR.width, h: articleR.height },
        prose: { w: proseR.width, h: proseR.height },
        table: { w: tableR.width, h: tableR.height },
        syncBtn: { w: syncBtnR.width, h: syncBtnR.height },
        syncDotRect: { width: syncDot.getBoundingClientRect().width, height: syncDot.getBoundingClientRect().height },
        syncDotText: syncDot.textContent ?? "",
        syncLabelRect: { width: syncLabel.getBoundingClientRect().width, height: syncLabel.getBoundingClientRect().height },
        syncLabelText: syncLabel.textContent ?? "",
        topbarChildren,
        codeLines,
        tocOverflow: tocAside.scrollWidth - tocAside.clientWidth,
        katexCount: document.querySelectorAll(".katex").length,
        katexErrors: document.querySelectorAll(".katex-error").length,
        mermaidSvgs: document.querySelectorAll(".mermaid-stage svg").length,
        copyIconViewBox: document.querySelector(".code-copy-btn svg")?.getAttribute("viewBox") ?? null,
        zoomIconViewBox: document.querySelector(".mermaid-zoom-btn svg")?.getAttribute("viewBox") ?? null,
      }
    })

    // Topbar & sync button alignment invariants
    assert.equal(docMetrics.syncDotText, "", "sync-dot must never contain text")
    assert.equal(Math.round(docMetrics.syncDotRect.width), 6)
    assert.equal(Math.round(docMetrics.syncDotRect.height), 6)
    assert.equal(docMetrics.syncLabelText, "实时")
    assert.ok(docMetrics.syncLabelRect.height <= 22, `sync-label wrapped: height=${docMetrics.syncLabelRect.height}`)
    assert.ok(docMetrics.syncBtn!.h <= 36)
    for (let i = 1; i < docMetrics.topbarChildren.length; i++) {
      assert.ok(
        docMetrics.topbarChildren[i]!.left >= docMetrics.topbarChildren[i - 1]!.right - 1,
        "topbar-right controls must not overlap",
      )
      assert.ok(docMetrics.topbarChildren[i]!.h <= 36)
    }

    // Code & ASCII block tight line spacing (no doubled <pre> newlines!)
    assert.ok(docMetrics.codeLines.length >= 4)
    for (let i = 1; i < docMetrics.codeLines.length; i++) {
      const gap = docMetrics.codeLines[i]!.top - docMetrics.codeLines[i - 1]!.bottom
      assert.ok(gap <= 1.5, `code block line gap too large (${gap}px)`)
      assert.ok(docMetrics.codeLines[i]!.h <= 24, `code line too tall (${docMetrics.codeLines[i]!.h}px)`)
    }

    // Wide center column filling (no giant wasted margins) + full-width table
    assert.match(ASSET_VERSION, /^[0-9a-f]{10}$/, "ASSET_VERSION must be a content hash to bust immutable cache on reload")
    assert.ok(
      docMetrics.articleWrap!.w >= docMetrics.mainSurface!.w * 0.99,
      `articleWrap (${docMetrics.articleWrap!.w}) should fill mainSurface (${docMetrics.mainSurface!.w})`,
    )
    assert.ok(
      docMetrics.table!.w >= docMetrics.prose!.w * 0.95,
      `table (${docMetrics.table!.w}) should fill prose (${docMetrics.prose!.w})`,
    )

    // Verify 1440px viewport has ZERO horizontal overflow on docs-server.md code/text blocks,
    // and 2560px ultrawide viewport STILL fills 100% of main-surface with 0 side whitespace!
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${origin}/p${packageRoot}/docs/docs-server.md`, { waitUntil: "networkidle" })
    const overflow1440 = await page.evaluate(() =>
      Array.from(document.querySelectorAll(".code-block pre.shiki"))
        .map((el) => el.scrollWidth - el.clientWidth)
        .filter((d) => d > 2),
    )
    assert.deepEqual(overflow1440, [], `expected zero horizontal code overflow at 1440px, got ${overflow1440}`)

    await page.setViewportSize({ width: 2560, height: 900 })
    const ultrawide = await page.evaluate(() => {
      const ms = document.querySelector(".main-surface")!.getBoundingClientRect()
      const aw = document.querySelector(".article-wrap")!.getBoundingClientRect()
      return { mainW: Math.round(ms.width), articleW: Math.round(aw.width) }
    })
    assert.equal(ultrawide.articleW, ultrawide.mainW, `expected 100% fill at 2560px, got ${JSON.stringify(ultrawide)}`)
    await page.setViewportSize({ width: 1600, height: 900 })
    await page.goto(`${origin}/p${packageRoot}/docs/example.md`, { waitUntil: "networkidle" })
    await page.waitForFunction(() => document.querySelectorAll(".mermaid-stage svg").length >= 3, { timeout: 10_000 })

    // Right TOC no horizontal overflow
    assert.ok(docMetrics.tocOverflow <= 2, `TOC overflowed horizontally by ${docMetrics.tocOverflow}px`)

    // KaTeX, Mermaid & SVG viewBox preservation in real DOM
    assert.ok(docMetrics.katexCount >= 5)
    assert.equal(docMetrics.katexErrors, 0)
    assert.equal(docMetrics.mermaidSvgs, 3)
    assert.equal(docMetrics.copyIconViewBox, "0 0 24 24")
    assert.equal(docMetrics.zoomIconViewBox, "0 0 24 24")

    // 3. Interactive UI checks: theme toggle, width toggle, lightbox, search modal, sidebar filter, sync toggle
    const initialTheme = await page.evaluate(() => document.documentElement.getAttribute("data-theme"))
    await page.click('[data-action="toggle-theme"]')
    const toggledTheme = await page.evaluate(() => document.documentElement.getAttribute("data-theme"))
    assert.notEqual(toggledTheme, initialTheme)

    const fullWidth = await page.evaluate(() => document.querySelector(".article-wrap")!.getBoundingClientRect().width)
    await page.click('[data-action="toggle-width"]')
    const compactWidth = await page.evaluate(() => document.querySelector(".article-wrap")!.getBoundingClientRect().width)
    assert.ok(compactWidth < fullWidth - 100, `width toggle should narrow article (${compactWidth} vs ${fullWidth})`)
    await page.click('[data-action="toggle-width"]')

    // Mermaid zoom lightbox
    await page.click(".mermaid-zoom-btn")
    assert.equal(await page.locator("#mermaid-lightbox.open").count(), 1)
    assert.ok((await page.locator("#lightbox-inner svg").count()) >= 1)
    await page.keyboard.press("Escape")
    assert.equal(await page.locator("#mermaid-lightbox.open").count(), 0)

    // Search modal (Ctrl+K)
    await page.keyboard.press("Control+k")
    assert.equal(await page.locator("#search-backdrop.open").count(), 1)
    await page.fill("#search-modal-input", "DocsWatcher")
    await page.waitForFunction(() => document.querySelectorAll(".search-hit").length >= 1, { timeout: 5000 })
    await page.keyboard.press("Escape")
    assert.equal(await page.locator("#search-backdrop.open").count(), 0)

    // Sidebar filter
    await page.fill("#sidebar-filter", "example.md")
    const visibleItems = await page.evaluate(
      () => Array.from(document.querySelectorAll(".tree-file-item")).filter((el) => (el as HTMLElement).style.display !== "none").length,
    )
    assert.equal(visibleItems, 1)
    await page.fill("#sidebar-filter", "")

    // Sync pause/resume button
    await page.click('[data-action="toggle-sync"]')
    assert.equal(await page.textContent(".sync-label"), "已暂停")
    await page.click('[data-action="toggle-sync"]')
    assert.equal(await page.textContent(".sync-label"), "实时")

    // 3b. Resizable sidebar & TOC: real mouse drag, clamp bounds, localStorage persistence, dblclick reset, and HTML iframe compatibility
    const sidebarBefore = await page.evaluate(() => {
      const sb = document.getElementById("docs-sidebar")!.getBoundingClientRect()
      const handle = document.getElementById("sidebar-resizer")!
      const hr = handle.getBoundingClientRect()
      return {
        w: Math.round(sb.width),
        hx: hr.left + hr.width / 2,
        hy: hr.top + hr.height / 2,
        cursor: getComputedStyle(handle).cursor,
      }
    })
    assert.equal(sidebarBefore.w, 224)
    assert.equal(sidebarBefore.cursor, "col-resize")

    // Drag sidebar handle +140px to the right
    await page.mouse.move(sidebarBefore.hx, sidebarBefore.hy)
    await page.mouse.down()
    await page.mouse.move(sidebarBefore.hx + 140, sidebarBefore.hy, { steps: 8 })
    const duringDrag = await page.evaluate(() => ({
      resizing: document.body.classList.contains("is-resizing"),
      w: Math.round(document.getElementById("docs-sidebar")!.getBoundingClientRect().width),
    }))
    assert.equal(duringDrag.resizing, true)
    assert.ok(Math.abs(duringDrag.w - 364) <= 2, `expected ~364px while dragging, got ${duringDrag.w}`)
    await page.mouse.up()

    const afterSidebarDrag = await page.evaluate(() => ({
      resizing: document.body.classList.contains("is-resizing"),
      w: Math.round(document.getElementById("docs-sidebar")!.getBoundingClientRect().width),
      saved: localStorage.getItem("docs.sidebarWidth"),
    }))
    assert.equal(afterSidebarDrag.resizing, false)
    assert.ok(Math.abs(afterSidebarDrag.w - 364) <= 2)
    assert.equal(afterSidebarDrag.saved, String(afterSidebarDrag.w))

    // Width survives full page reload
    await page.reload({ waitUntil: "networkidle" })
    const afterReloadW = await page.evaluate(() => Math.round(document.getElementById("docs-sidebar")!.getBoundingClientRect().width))
    assert.equal(afterReloadW, afterSidebarDrag.w)

    // Clamp to minimum (160px) and maximum (560px)
    const handleMid = await page.evaluate(() => {
      const r = document.getElementById("sidebar-resizer")!.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })
    await page.mouse.move(handleMid.x, handleMid.y)
    await page.mouse.down()
    await page.mouse.move(10, handleMid.y, { steps: 4 })
    await page.mouse.up()
    assert.equal(
      await page.evaluate(() => Math.round(document.getElementById("docs-sidebar")!.getBoundingClientRect().width)),
      160,
    )

    const handleMin = await page.evaluate(() => {
      const r = document.getElementById("sidebar-resizer")!.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })
    await page.mouse.move(handleMin.x, handleMin.y)
    await page.mouse.down()
    await page.mouse.move(900, handleMin.y, { steps: 6 })
    await page.mouse.up()
    assert.equal(
      await page.evaluate(() => Math.round(document.getElementById("docs-sidebar")!.getBoundingClientRect().width)),
      560,
    )

    // Double-click resets sidebar to default 224px
    await page.dblclick("#sidebar-resizer")
    const afterSidebarReset = await page.evaluate(() => ({
      w: Math.round(document.getElementById("docs-sidebar")!.getBoundingClientRect().width),
      saved: localStorage.getItem("docs.sidebarWidth"),
    }))
    assert.equal(afterSidebarReset.w, 224)
    assert.equal(afterSidebarReset.saved, null)

    // Right TOC resizer: drag left to widen by +80px, then double-click reset
    const tocBefore = await page.evaluate(() => {
      const r = document.getElementById("toc-resizer")!.getBoundingClientRect()
      return {
        w: Math.round(document.getElementById("docs-toc")!.getBoundingClientRect().width),
        hx: r.left + r.width / 2,
        hy: r.top + r.height / 2,
      }
    })
    assert.equal(tocBefore.w, 208)
    await page.mouse.move(tocBefore.hx, tocBefore.hy)
    await page.mouse.down()
    await page.mouse.move(tocBefore.hx - 80, tocBefore.hy, { steps: 6 })
    await page.mouse.up()
    const tocAfter = await page.evaluate(() => Math.round(document.getElementById("docs-toc")!.getBoundingClientRect().width))
    assert.ok(Math.abs(tocAfter - 288) <= 2, `expected ~288px TOC width, got ${tocAfter}`)
    await page.dblclick("#toc-resizer")
    assert.equal(
      await page.evaluate(() => Math.round(document.getElementById("docs-toc")!.getBoundingClientRect().width)),
      208,
    )

    // Dragging sidebar over an HTML iframe page must not lose pointer events
    await page.goto(`${origin}/p${liveProj}/docs/frame.html`, { waitUntil: "networkidle" })
    const frameHandle = await page.evaluate(() => {
      const r = document.getElementById("sidebar-resizer")!.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })
    await page.mouse.move(frameHandle.x, frameHandle.y)
    await page.mouse.down()
    await page.mouse.move(frameHandle.x + 120, frameHandle.y, { steps: 6 })
    await page.mouse.up()
    const frameSidebarW = await page.evaluate(() => Math.round(document.getElementById("docs-sidebar")!.getBoundingClientRect().width))
    assert.ok(Math.abs(frameSidebarW - 344) <= 2, `expected ~344px on HTML iframe page, got ${frameSidebarW}`)
    await page.dblclick("#sidebar-resizer")

    // 4. Live SSE DOM patching, incomplete Mermaid resilience, and deleted-file snapshot retention!
    await page.goto(`${origin}/p${liveProj}/docs/live.md`, { waitUntil: "networkidle" })
    await page.waitForFunction(() => document.querySelectorAll(".mermaid-stage svg").length === 1, { timeout: 8000 })
    await page.evaluate(() => {
      ;(window as unknown as Record<string, string>).__sentinel = "no-reload"
    })

    // AI edits live.md with updated body AND incomplete Mermaid syntax -> in-place update without full reload, preserves prior SVG!
    await fs.writeFile(
      liveFile,
      `# Live Sync Updated\n\n第二版无刷新正文。\n\n\`\`\`mermaid\nsequenceDiagram\n    A->>\n\`\`\`\n`,
    )
    await page.waitForFunction(
      () => (document.getElementById("doc-article-body")?.textContent ?? "").includes("第二版无刷新正文"),
      { timeout: 6000 },
    )
    const afterPatch = await page.evaluate(() => ({
      sentinel: (window as unknown as Record<string, string>).__sentinel,
      hasPreservedSvg: document.querySelectorAll(".mermaid-stage svg").length === 1,
      note: document.querySelector(".mermaid-note")?.textContent ?? "",
    }))
    assert.equal(afterPatch.sentinel, "no-reload", "SSE update must patch DOM in-place without reloading page")
    assert.equal(afterPatch.hasPreservedSvg, true, "incomplete Mermaid edit must retain previous valid SVG")
    assert.match(afterPatch.note, /暂保留上一版本/)

    // AI deletes live.md -> keeps last snapshot visible and shows calm deletion banner!
    await fs.unlink(liveFile)
    await page.waitForSelector("#banner-deleted", { timeout: 6000 })
    const afterDelete = await page.evaluate(() => ({
      bannerText: document.getElementById("banner-deleted")?.textContent ?? "",
      articleText: document.getElementById("doc-article-body")?.textContent ?? "",
    }))
    assert.match(afterDelete.bannerText, /该文件已从磁盘移除/)
    assert.match(afterDelete.articleText, /第二版无刷新正文/)

    // AI recreates live.md -> banner disappears automatically and fresh content appears!
    await fs.writeFile(liveFile, `---\ntags: [live-v3]\n---\n# Restored Doc\n\n重新创建后的内容。\n`)
    await page.waitForFunction(
      () =>
        !document.getElementById("banner-deleted") &&
        (document.getElementById("doc-article-body")?.textContent ?? "").includes("重新创建后的内容") &&
        (document.getElementById("doc-frontmatter-slot")?.textContent ?? "").includes("live-v3"),
      { timeout: 6000 },
    )

    // 5. Text selection defers live patch with sticky pending banner; clearing selection auto-applies!
    await page.evaluate(() => {
      const p = document.querySelector("#doc-article-body p")!
      const range = document.createRange()
      range.selectNodeContents(p)
      const sel = window.getSelection()!
      sel.removeAllRanges()
      sel.addRange(range)
    })
    await fs.writeFile(liveFile, `---\ntags: [live-v4]\n---\n# Selection Deferred\n\n取消选中后自动生效的内容。\n`)
    await page.waitForSelector("#banner-pending", { timeout: 6000 })
    const slotPosition = await page.evaluate(() => getComputedStyle(document.getElementById("live-banner-slot")!).position)
    assert.equal(slotPosition, "sticky")
    // Clear selection -> auto-applies without clicking the button or reloading!
    await page.evaluate(() => {
      window.getSelection()?.removeAllRanges()
    })
    await page.waitForFunction(
      () =>
        !document.getElementById("banner-pending") &&
        (document.getElementById("doc-article-body")?.textContent ?? "").includes("取消选中后自动生效的内容") &&
        (document.getElementById("doc-frontmatter-slot")?.textContent ?? "").includes("live-v4"),
      { timeout: 6000 },
    )

    // 6. Server restart / SSE disconnect while doc edits happen offline -> reconnect resyncs automatically!
    const fixedPort = bound.port
    await server.shutdown()
    await fs.writeFile(liveFile, `---\ntags: [after-reconnect]\n---\n# Reconnected Doc\n\n断线重连后自动补拉的内容。\n`)
    const server2 = new DocsHttpServer({
      executor: new InlineRenderExecutor(),
      indexDebounceMs: 20,
      watcherOptions: { fileDebounceMs: 40, treeDebounceMs: 40, graceMs: 60 },
    })
    try {
      await server2.start(
        2,
        parseDocsConfig({
          enabled: true,
          host: "127.0.0.1",
          port: fixedPort,
          title: "Docs Center",
          workers: 1,
          include: [packageRoot, liveProj],
        }),
      )
      await page.waitForFunction(
        () =>
          (document.getElementById("doc-article-body")?.textContent ?? "").includes("断线重连后自动补拉的内容") &&
          (document.getElementById("doc-frontmatter-slot")?.textContent ?? "").includes("after-reconnect") &&
          document.querySelector(".sync-label")?.textContent === "实时",
        { timeout: 10_000 },
      )
      assert.equal(
        await page.evaluate(() => (window as unknown as Record<string, string>).__sentinel),
        "no-reload",
        "SSE reconnect resync should patch DOM in-place without full reload",
      )

      // 7. Homepage (/) live-updates when a new doc is added to a project!
      await page.goto(`${origin}/`, { waitUntil: "networkidle" })
      await fs.writeFile(path.join(liveProj, "docs", "added-on-home.md"), "# Home Live\n")
      await page.waitForFunction(
        () => (document.body.textContent ?? "").includes("2 md · 1 html"),
        { timeout: 6000 },
      )
    } finally {
      await server2.shutdown()
    }

    assert.deepEqual(
      errors.filter((e) => !e.includes("ERR_CONNECTION_REFUSED")),
      [],
      `Browser console/page errors detected: ${errors.join("; ")}`,
    )
  } finally {
    await browser.close()
    await server.shutdown()
    await fs.rm(tmpBase, { recursive: true, force: true })
  }
})
