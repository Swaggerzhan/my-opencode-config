import { createHash } from "node:crypto"
import { createReadStream, promises as fs } from "node:fs"
import http, { type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { LruCache } from "./cache"
import type { DocsConfig } from "./config"
import type { RenderExecutor } from "./pool"
import type { HealthStatus, LiveEvent, RenderedMarkdown } from "./protocol"
import { SearchIndex } from "./search"
import {
  buildPrunedTree,
  decodePathSegments,
  encodeRelPath,
  findDirNodeByRelPath,
  findNearestExistingDir,
  findNeighbors,
  isHtmlExt,
  isMarkdownExt,
  RAW_MIME_TYPES,
  readConsistentFile,
  splitSafeRelPath,
  verifyPathNoSymlink,
  type DirNode,
  type FileNode,
} from "./tree"
import {
  computeDocVersion,
  renderDirectoryPage,
  renderFrontmatterTags,
  renderHomePage,
  renderHtmlShellPage,
  renderMarkdownNavigation,
  renderMarkdownPage,
  renderNotFoundPage,
  renderSidebarTreeHtml,
  renderTocListHtml,
  type ProjectSummary,
} from "./ui"
import { ASSET_VERSION, resolveBuiltinAsset } from "./ui-assets"
import { DocsWatcher, type DocsWatcherOptions } from "./watcher"

interface ProjectState {
  projectDir: string
  docsRoot: string
  status: "ready" | "missing_docs"
  tree?: DirNode
  files: FileNode[]
  docCount: { md: number; html: number }
  treeHash: string
  treeBuiltAt: number
}

interface SseClient {
  id: number
  server: http.Server
  res: ServerResponse
  projectDir?: string
  relPath?: string
}

export interface DocsHttpServerOptions {
  executor: RenderExecutor
  watcherOptions?: DocsWatcherOptions
  treeTtlMs?: number
  indexDebounceMs?: number
  sseHeartbeatMs?: number
  pollIntervalMs?: number
}

const APP_CSP = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "frame-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
].join("; ")

function setBaseSecurityHeaders(res: ServerResponse, isAppPage: boolean): void {
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader("Referrer-Policy", "no-referrer")
  if (isAppPage) res.setHeader("Content-Security-Policy", APP_CSP)
}

function sendText(res: ServerResponse, status: number, body: string, headOnly: boolean, contentType = "text/plain; charset=utf-8"): void {
  const buf = Buffer.from(body, "utf8")
  res.statusCode = status
  res.setHeader("Content-Type", contentType)
  res.setHeader("Content-Length", String(buf.byteLength))
  res.end(headOnly ? undefined : buf)
}

function sendJson(res: ServerResponse, status: number, payload: unknown, headOnly: boolean): void {
  res.setHeader("Cache-Control", "no-store")
  sendText(res, status, JSON.stringify(payload), headOnly, "application/json; charset=utf-8")
}

function isForceReload(req: IncomingMessage): boolean {
  const cc = String(req.headers["cache-control"] ?? "").toLowerCase()
  const pragma = String(req.headers["pragma"] ?? "").toLowerCase()
  return cc.includes("no-cache") || cc.includes("max-age=0") || pragma.includes("no-cache")
}

function matchesConditionalVersion(req: IncomingMessage, sinceParam: string | null, version: string): boolean {
  if (!version) return false
  if (sinceParam && sinceParam === version) return true
  const inm = req.headers["if-none-match"]
  if (typeof inm === "string") {
    const normalized = inm.replace(/^W\//, "").replace(/^"|"$/g, "")
    if (normalized === version) return true
  }
  return false
}

export class DocsHttpServer {
  private readonly executor: RenderExecutor
  private readonly treeTtlMs: number
  private readonly indexDebounceMs: number
  private readonly sseHeartbeatMs: number
  private readonly pollIntervalMs: number

  private config: DocsConfig | null = null
  private revision = 0
  private server: http.Server | null = null
  private bound: { host: string; port: number } | null = null
  private byDir = new Map<string, ProjectState>()
  private rootsByLengthDesc: ProjectState[] = []

  private readonly renderCache = new LruCache<RenderedMarkdown>({ maxEntries: 300, maxBytes: 64 * 1024 * 1024 })
  private readonly inflightRenders = new Map<string, Promise<RenderedMarkdown>>()
  private readonly searchIndex = new SearchIndex()
  private readonly watcher: DocsWatcher
  private readonly sseClients = new Set<SseClient>()
  private nextSseId = 1

  private readonly dirtyIndexPaths = new Map<string, Set<string>>()
  private indexTimer: NodeJS.Timeout | null = null
  private indexingRunning = false
  private heartbeatTimer: NodeJS.Timeout | null = null
  private pollTimer: NodeJS.Timeout | null = null
  private closed = false

  constructor(options: DocsHttpServerOptions) {
    this.executor = options.executor
    this.treeTtlMs = options.treeTtlMs ?? 2000
    this.indexDebounceMs = options.indexDebounceMs ?? 1500
    this.sseHeartbeatMs = options.sseHeartbeatMs ?? 25_000
    this.pollIntervalMs = options.pollIntervalMs ?? 2000

    this.watcher = new DocsWatcher(
      {
        onFileChanged: (projectDir, relPath, kind) => this.handleWatchedFileChanged(projectDir, relPath, kind),
        onFileDeleted: (projectDir, relPath, isDir) => void this.handleWatchedFileDeleted(projectDir, relPath, isDir),
        onTreeDirty: (projectDir) => void this.handleWatchedTreeDirty(projectDir),
        onProjectStatusChanged: (projectDir, status) => void this.handleWatchedProjectStatus(projectDir, status),
      },
      options.watcherOptions,
    )
  }

  get address(): { host: string; port: number } | null {
    return this.bound
  }

  async start(revision: number, config: DocsConfig): Promise<{ host: string; port: number }> {
    this.closed = false
    this.revision = revision
    this.config = config
    await this.rebuildRegistry(config)
    const { server, bound } = await this.bindServer(config.host, config.port)
    this.server = server
    this.bound = bound
    this.startBackgroundTimers()
    return bound
  }

  async updateConfig(revision: number, config: DocsConfig): Promise<void> {
    const prevDirs = new Set(this.byDir.keys())
    this.revision = revision
    this.config = config
    await this.rebuildRegistry(config)

    for (const oldDir of prevDirs) {
      if (!this.byDir.has(oldDir)) {
        this.renderCache.deleteByPrefix(`${oldDir}${path.sep}`)
        this.searchIndex.removeProject(oldDir)
        this.dirtyIndexPaths.delete(oldDir)
      }
    }
    this.broadcast({ type: "project.updated", projectDir: "*", status: "ready" })
  }

  async rebind(revision: number, config: DocsConfig): Promise<{ host: string; port: number }> {
    const { server: nextServer, bound: nextBound } = await this.bindServer(config.host, config.port)
    const prevServer = this.server
    this.server = nextServer
    this.bound = nextBound

    if (prevServer) {
      this.closeSseForServer(prevServer)
      await this.closeHttpServer(prevServer, false)
    }

    await this.updateConfig(revision, config)
    return nextBound
  }

  async resizePool(revision: number, workers: number): Promise<void> {
    this.revision = revision
    if (this.config) this.config = { ...this.config, workers }
    await this.executor.resize(workers)
  }

  async shutdown(): Promise<void> {
    this.closed = true
    if (this.indexTimer) {
      clearTimeout(this.indexTimer)
      this.indexTimer = null
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }

    this.watcher.close()
    for (const client of Array.from(this.sseClients)) {
      try {
        client.res.end()
      } catch {}
    }
    this.sseClients.clear()

    if (this.server) {
      const srv = this.server
      this.server = null
      this.bound = null
      await this.closeHttpServer(srv, true)
    }

    this.renderCache.clear()
    this.inflightRenders.clear()
    this.searchIndex.clear()
    this.dirtyIndexPaths.clear()
    this.byDir.clear()
    this.rootsByLengthDesc = []
    await this.executor.close()
  }

  private bindServer(host: string, port: number): Promise<{ server: http.Server; bound: { host: string; port: number } }> {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this.handleRequest(srv, req, res).catch((err) => {
          if (!res.headersSent) {
            setBaseSecurityHeaders(res, false)
            sendText(res, 500, `Internal error: ${err instanceof Error ? err.message : String(err)}`, req.method === "HEAD")
          } else {
            res.end()
          }
        })
      })
      // Disable requestTimeout (defaults to 5m in Bun/Node) so long-lived SSE streams are not terminated.
      srv.requestTimeout = 0
      const onError = (err: Error) => reject(err)
      srv.once("error", onError)
      srv.listen(port, host, () => {
        srv.removeListener("error", onError)
        const addr = srv.address() as AddressInfo | null
        resolve({
          server: srv,
          bound: { host: addr?.address ?? host, port: addr?.port ?? port },
        })
      })
    })
  }

  private closeHttpServer(srv: http.Server, forceAll: boolean): Promise<void> {
    return new Promise((resolve) => {
      if (forceAll && typeof srv.closeAllConnections === "function") {
        srv.closeAllConnections()
      } else if (typeof srv.closeIdleConnections === "function") {
        srv.closeIdleConnections()
      }
      srv.close(() => resolve())
    })
  }

  private closeSseForServer(srv: http.Server): void {
    for (const client of Array.from(this.sseClients)) {
      if (client.server === srv) {
        this.sseClients.delete(client)
        try {
          client.res.end()
        } catch {}
      }
    }
  }

  private startBackgroundTimers(): void {
    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        for (const client of Array.from(this.sseClients)) {
          if (client.res.writableEnded || client.res.destroyed) {
            this.sseClients.delete(client)
            continue
          }
          try {
            client.res.write(": ping\n\n")
          } catch {
            this.sseClients.delete(client)
          }
        }
      }, this.sseHeartbeatMs)
      this.heartbeatTimer.unref?.()
    }

    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        if (this.closed || this.sseClients.size === 0) return
        void this.watcher.verifyProjectRoots()
        for (const state of this.byDir.values()) {
          if (this.watcher.isPollingFallback(state.projectDir)) {
            void this.pollFallbackProject(state)
          }
        }
      }, this.pollIntervalMs)
      this.pollTimer.unref?.()
    }
  }

  private async pollFallbackProject(state: ProjectState): Promise<void> {
    const prevHash = state.treeHash
    const prevStatus = state.status
    const nextStatus = await this.probeProjectStatus(state.projectDir)
    if (nextStatus !== prevStatus) {
      await this.handleWatchedProjectStatus(state.projectDir, nextStatus)
      return
    }
    if (nextStatus === "ready") {
      await this.ensureTree(state, true)
      if (state.treeHash !== prevHash) {
        this.broadcast({ type: "tree.updated", projectDir: state.projectDir, treeHash: state.treeHash })
        for (const client of this.sseClients) {
          if (client.projectDir === state.projectDir && client.relPath) {
            this.broadcast({
              type: "doc.updated",
              projectDir: state.projectDir,
              relPath: client.relPath,
              version: state.treeHash,
            })
          }
        }
      }
    }
  }

  private async probeProjectStatus(projectDir: string): Promise<"ready" | "missing_docs"> {
    const verified = await verifyPathNoSymlink(projectDir, [], this.config?.ignore ?? [])
    return verified && verified.isDir ? "ready" : "missing_docs"
  }

  private async rebuildRegistry(config: DocsConfig): Promise<void> {
    const nextMap = new Map<string, ProjectState>()
    for (const projectDir of config.include) {
      const prev = this.byDir.get(projectDir)
      const status = await this.probeProjectStatus(projectDir)
      const state: ProjectState = {
        projectDir,
        docsRoot: path.join(projectDir, "docs"),
        status,
        tree: status === "ready" ? prev?.tree : undefined,
        files: status === "ready" ? (prev?.files ?? []) : [],
        docCount: status === "ready" ? (prev?.docCount ?? { md: 0, html: 0 }) : { md: 0, html: 0 },
        treeHash: status === "ready" ? (prev?.treeHash ?? "") : "",
        treeBuiltAt: 0,
      }
      if (status === "ready") {
        await this.ensureTree(state, true)
        this.scheduleIndexProject(projectDir, state.files.map((f) => f.relPath))
      }
      nextMap.set(projectDir, state)
    }

    this.byDir = nextMap
    this.rootsByLengthDesc = Array.from(nextMap.values()).sort((a, b) => b.projectDir.length - a.projectDir.length)

    await this.syncWatcherProjects()
  }

  private syncWatcherProjects(): Promise<void> {
    return this.watcher.syncProjects(
      Array.from(this.byDir.values()).map((p) => ({ projectDir: p.projectDir, status: p.status })),
      this.config?.ignore ?? [],
    )
  }

  private computeHomeHash(): string {
    const h = createHash("sha1")
    for (const state of this.byDir.values()) {
      h.update(`${state.projectDir}\0${state.status}\0${state.treeHash}\0${state.docCount.md}:${state.docCount.html}\n`)
    }
    return h.digest("hex").slice(0, 12)
  }

  private async ensureTree(state: ProjectState, force: boolean): Promise<DirNode> {
    const now = Date.now()
    if (!force && state.tree && now - state.treeBuiltAt < this.treeTtlMs) {
      return state.tree
    }
    const built = await buildPrunedTree(state.docsRoot, this.config?.ignore ?? [])
    state.tree = built.root
    state.files = built.files
    state.docCount = built.docCount
    state.treeHash = built.treeHash
    state.treeBuiltAt = Date.now()
    return built.root
  }

  private getProjectSummaries(): ProjectSummary[] {
    return Array.from(this.byDir.values()).map((state) => ({
      projectDir: state.projectDir,
      docsRoot: state.docsRoot,
      status: state.status,
      docCount: state.docCount,
      previewItems: (state.tree?.children ?? []).slice(0, 3).map((c) => c.name),
    }))
  }

  private broadcast(event: LiveEvent): void {
    if (this.sseClients.size === 0) return
    const payload = `data: ${JSON.stringify(event)}\n\n`
    for (const client of Array.from(this.sseClients)) {
      if (client.res.writableEnded || client.res.destroyed) {
        this.sseClients.delete(client)
        continue
      }
      const relevant =
        event.type === "project.updated" ||
        !client.projectDir ||
        client.projectDir === event.projectDir
      if (!relevant) continue
      try {
        client.res.write(payload)
      } catch {
        this.sseClients.delete(client)
      }
    }
  }

  private handleWatchedFileChanged(projectDir: string, relPath: string, kind: "doc" | "asset"): void {
    const state = this.byDir.get(projectDir)
    if (!state || state.status !== "ready") return
    const absPath = path.join(state.docsRoot, relPath)
    this.renderCache.deleteByPrefix(`${absPath}\0`)
    const version = String(Date.now())
    if (kind === "doc") {
      this.broadcast({ type: "doc.updated", projectDir, relPath, version })
      this.scheduleIndexProject(projectDir, [relPath])
    } else {
      this.broadcast({ type: "asset.updated", projectDir, relPath, version })
    }
  }

  private async handleWatchedFileDeleted(projectDir: string, relPath: string, isDir: boolean): Promise<void> {
    const state = this.byDir.get(projectDir)
    if (!state) return
    const absPath = path.join(state.docsRoot, relPath)
    if (isDir) {
      this.renderCache.deleteByPrefix(`${absPath}${path.sep}`)
      this.searchIndex.removePrefix(projectDir, relPath)
    } else {
      this.renderCache.deleteByPrefix(`${absPath}\0`)
      this.searchIndex.removeFile(projectDir, relPath)
    }
    const nearestDir = await findNearestExistingDir(projectDir, relPath.split("/"), this.config?.ignore ?? [])
    this.broadcast({ type: "doc.deleted", projectDir, relPath, nearestDir })
  }

  private async handleWatchedTreeDirty(projectDir: string): Promise<void> {
    const state = this.byDir.get(projectDir)
    if (!state || state.status !== "ready") return
    const prevHash = state.treeHash
    await this.ensureTree(state, true)
    if (state.treeHash !== prevHash) {
      this.broadcast({ type: "tree.updated", projectDir, treeHash: state.treeHash })
      this.scheduleIndexProject(projectDir, state.files.map((f) => f.relPath))
    }
  }

  private async handleWatchedProjectStatus(projectDir: string, status: "ready" | "missing_docs"): Promise<void> {
    const state = this.byDir.get(projectDir)
    if (!state) return
    state.status = status
    if (status === "missing_docs") {
      state.tree = undefined
      state.files = []
      state.docCount = { md: 0, html: 0 }
      state.treeHash = ""
      this.renderCache.deleteByPrefix(`${state.projectDir}${path.sep}`)
      this.searchIndex.removeProject(projectDir)
    } else {
      await this.ensureTree(state, true)
      this.scheduleIndexProject(projectDir, state.files.map((f) => f.relPath))
    }
    this.broadcast({ type: "project.updated", projectDir, status })
  }

  private scheduleIndexProject(projectDir: string, relPaths: string[]): void {
    if (this.closed || relPaths.length === 0) return
    let set = this.dirtyIndexPaths.get(projectDir)
    if (!set) {
      set = new Set<string>()
      this.dirtyIndexPaths.set(projectDir, set)
    }
    for (const p of relPaths) set.add(p)

    if (this.indexTimer) clearTimeout(this.indexTimer)
    this.indexTimer = setTimeout(() => {
      this.indexTimer = null
      void this.flushIndexQueue()
    }, this.indexDebounceMs)
    this.indexTimer.unref?.()
  }

  private async flushIndexQueue(): Promise<void> {
    if (this.indexingRunning || this.closed) return
    this.indexingRunning = true
    try {
      while (!this.closed && this.dirtyIndexPaths.size > 0) {
        const batch: Array<{ projectDir: string; relPath: string }> = []
        for (const [projectDir, paths] of Array.from(this.dirtyIndexPaths.entries())) {
          for (const relPath of Array.from(paths)) {
            paths.delete(relPath)
            batch.push({ projectDir, relPath })
            if (batch.length >= 8) break
          }
          if (paths.size === 0) this.dirtyIndexPaths.delete(projectDir)
          if (batch.length >= 8) break
        }
        for (const item of batch) {
          if (this.closed) break
          await this.indexSingleFile(item.projectDir, item.relPath)
        }
      }
    } finally {
      this.indexingRunning = false
    }
  }

  private async indexSingleFile(projectDir: string, relPath: string): Promise<void> {
    const config = this.config
    const state = this.byDir.get(projectDir)
    if (!config || !state || state.status !== "ready") return

    const segs = relPath.split("/").filter(Boolean)
    const verified = await verifyPathNoSymlink(projectDir, segs, config.ignore)
    if (!verified || !verified.isFile) {
      this.searchIndex.removeFile(projectDir, relPath)
      return
    }
    const format: "md" | "html" | null = isMarkdownExt(verified.ext) ? "md" : isHtmlExt(verified.ext) ? "html" : null
    if (!format) return
    if (verified.stat.size > config.maxFileBytes) return

    const existing = this.searchIndex.getDoc(projectDir, relPath)
    if (existing && existing.mtimeMs === verified.stat.mtimeMs && existing.size === verified.stat.size) {
      return
    }

    try {
      const snap = await readConsistentFile(verified.absPath, config.maxFileBytes, { retryDelayMs: 40, maxAttempts: 2 })
      if (this.closed) return
      const tokenized = await this.executor.tokenize(snap.raw.toString("utf8"), verified.absPath, format)
      if (this.closed || !this.byDir.has(projectDir)) return
      this.searchIndex.upsert(
        {
          projectDir,
          relPath,
          format,
          title: tokenized.title,
          headings: tokenized.headings,
          plainText: tokenized.plainText,
          mtimeMs: snap.stat.mtimeMs,
          size: snap.stat.size,
        },
        tokenized.tokens,
      )
    } catch {
      // Ignore transient read/delete errors while indexing in background.
    }
  }

  private matchProjectPrefix(pathname: string, prefix: "/p" | "/raw"): { state: ProjectState; rawRel: string } | null {
    if (!pathname.startsWith(prefix)) return null
    const rest = pathname.slice(prefix.length)
    for (const state of this.rootsByLengthDesc) {
      const docsPrefix = `${state.projectDir}/docs`
      if (rest === docsPrefix) return { state, rawRel: "" }
      if (rest.startsWith(`${docsPrefix}/`)) {
        return { state, rawRel: rest.slice(docsPrefix.length + 1) }
      }
    }
    return null
  }

  private async renderMarkdownCached(absPath: string, isMdx: boolean, maxFileBytes: number): Promise<RenderedMarkdown> {
    const snap = await readConsistentFile(absPath, maxFileBytes)
    const key = `${absPath}\0${snap.stat.ino}\0${snap.stat.mtimeMs}\0${snap.stat.ctimeMs}\0${snap.stat.size}`

    if (snap.cacheable) {
      const hit = this.renderCache.get(key)
      if (hit) return hit
    }

    const inflight = this.inflightRenders.get(key)
    if (inflight) return inflight

    const task = this.executor
      .renderMarkdown(snap.raw.toString("utf8"), absPath, isMdx)
      .then((rendered) => {
        if (snap.cacheable) {
          const approxBytes = Buffer.byteLength(rendered.html, "utf8") + Buffer.byteLength(rendered.plainText, "utf8") + 512
          this.renderCache.set(key, rendered, approxBytes)
        }
        return rendered
      })
      .finally(() => {
        this.inflightRenders.delete(key)
      })

    this.inflightRenders.set(key, task)
    return task
  }

  private async handleRequest(srv: http.Server, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase()
    if (method !== "GET" && method !== "HEAD") {
      setBaseSecurityHeaders(res, false)
      res.setHeader("Allow", "GET, HEAD")
      sendText(res, 405, "Method Not Allowed", false)
      return
    }
    const headOnly = method === "HEAD"
    const config = this.config
    if (!config) {
      sendText(res, 503, "Docs server not initialized", headOnly)
      return
    }

    const parsedUrl = new URL(req.url ?? "/", "http://localhost")
    const pathname = parsedUrl.pathname

    if (pathname === "/favicon.ico") {
      setBaseSecurityHeaders(res, false)
      res.statusCode = 204
      res.end()
      return
    }

    // 1. Homepage
    if (pathname === "/" || pathname === "") {
      if (isForceReload(req)) {
        let statusChanged = false
        await Promise.all(
          Array.from(this.byDir.values()).map(async (state) => {
            const prevStatus = state.status
            const nextStatus = await this.probeProjectStatus(state.projectDir)
            if (nextStatus !== prevStatus) statusChanged = true
            state.status = nextStatus
            if (nextStatus === "ready") {
              await this.ensureTree(state, true)
              if (prevStatus !== "ready") {
                this.scheduleIndexProject(state.projectDir, state.files.map((f) => f.relPath))
              }
            }
          }),
        )
        if (statusChanged) await this.syncWatcherProjects()
      }
      setBaseSecurityHeaders(res, true)
      res.setHeader("Cache-Control", "no-store")
      sendText(
        res,
        200,
        renderHomePage(config.title, this.getProjectSummaries(), this.computeHomeHash()),
        headOnly,
        "text/html; charset=utf-8",
      )
      return
    }

    // 2. Built-in offline assets (/_assets/<ver>/<file>)
    const assetPrefix = `/_assets/${ASSET_VERSION}/`
    if (pathname.startsWith(assetPrefix)) {
      const assetRel = pathname.slice(assetPrefix.length)
      const asset = resolveBuiltinAsset(assetRel)
      if (!asset) {
        setBaseSecurityHeaders(res, false)
        sendText(res, 404, "Asset not found", headOnly)
        return
      }
      setBaseSecurityHeaders(res, false)
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable")
      if (asset.kind === "memory") {
        sendText(res, 200, asset.body, headOnly, asset.contentType)
      } else {
        await this.streamVerifiedFile(asset.filePath, asset.contentType, res, headOnly)
      }
      return
    }

    // 3. Health endpoint
    if (pathname === "/_api/health") {
      setBaseSecurityHeaders(res, false)
      const all = Array.from(this.byDir.values())
      const ready = all.filter((p) => p.status === "ready").length
      const status: HealthStatus = {
        ok: true,
        revision: this.revision,
        host: this.bound?.host ?? config.host,
        port: this.bound?.port ?? config.port,
        projects: { total: all.length, ready, missingDocs: all.length - ready },
        workers: this.executor.size,
        sseClients: this.sseClients.size,
        watchedDirs: this.watcher.watchedDirCount,
        cacheEntries: this.renderCache.size,
        cacheBytes: this.renderCache.totalBytes,
        indexedDocs: this.searchIndex.size,
        homeHash: this.computeHomeHash(),
      }
      sendJson(res, 200, status, headOnly)
      return
    }

    // 4. Search endpoint
    if (pathname === "/_api/search") {
      setBaseSecurityHeaders(res, false)
      const q = parsedUrl.searchParams.get("q") ?? ""
      const project = parsedUrl.searchParams.get("project") ?? undefined
      if (this.dirtyIndexPaths.size > 0) await this.flushIndexQueue()
      const hits = this.searchIndex.query(q, project)
      sendJson(res, 200, { query: q, project: project ?? null, hits }, headOnly)
      return
    }

    // 5. SSE Live Events endpoint
    if (pathname === "/_api/events") {
      setBaseSecurityHeaders(res, false)
      res.statusCode = 200
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8")
      res.setHeader("Cache-Control", "no-cache, no-transform")
      res.setHeader("Connection", "keep-alive")
      res.setHeader("X-Accel-Buffering", "no")
      if (headOnly) {
        res.end()
        return
      }
      req.socket?.setTimeout?.(0)
      res.setTimeout?.(0)
      res.flushHeaders?.()
      const client: SseClient = {
        id: this.nextSseId++,
        server: srv,
        res,
        projectDir: parsedUrl.searchParams.get("project") ?? undefined,
        relPath: parsedUrl.searchParams.get("path") ?? undefined,
      }
      this.sseClients.add(client)
      const removeClient = () => {
        this.sseClients.delete(client)
      }
      req.on("close", removeClient)
      res.on("close", removeClient)
      res.on("error", removeClient)
      try {
        res.write(`: connected rev=${this.revision}\n\n`)
      } catch {
        removeClient()
      }
      return
    }

    // 6. Incremental Doc Fragment API (for zero-flicker live sync)
    if (pathname === "/_api/doc") {
      setBaseSecurityHeaders(res, false)
      const projectDir = parsedUrl.searchParams.get("project") ?? ""
      const relPath = parsedUrl.searchParams.get("path") ?? ""
      const state = this.byDir.get(projectDir)
      if (!state || state.status !== "ready") {
        sendJson(res, 404, { error: "project not found" }, headOnly)
        return
      }
      const segs = splitSafeRelPath(relPath)
      if (!segs || segs.length === 0) {
        sendJson(res, 400, { error: "invalid path" }, headOnly)
        return
      }
      const verified = await verifyPathNoSymlink(projectDir, segs, config.ignore)
      if (!verified || !verified.isFile || !isMarkdownExt(verified.ext)) {
        sendJson(res, 404, { error: "document not found" }, headOnly)
        return
      }
      try {
        const doc = await this.renderMarkdownCached(verified.absPath, verified.ext === ".mdx", config.maxFileBytes)
        const tocHtml = renderTocListHtml(doc.toc)
        const frontmatterHtml = renderFrontmatterTags(doc.frontmatter)
        const version = computeDocVersion(doc, tocHtml, frontmatterHtml)
        res.setHeader("ETag", `"${version}"`)
        res.setHeader("Cache-Control", "no-store")
        if (matchesConditionalVersion(req, parsedUrl.searchParams.get("since"), version)) {
          res.statusCode = 304
          res.end()
          return
        }
        sendJson(
          res,
          200,
          {
            title: doc.title,
            html: doc.html,
            tocHtml,
            frontmatterHtml,
            frontmatter: doc.frontmatter,
            hasMermaid: doc.hasMermaid,
            hasMath: doc.hasMath,
            version,
            navigation:
              parsedUrl.searchParams.get("navigation") === "1"
                ? renderMarkdownNavigation(projectDir, relPath, findNeighbors(state.files, relPath))
                : undefined,
          },
          headOnly,
        )
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === "EFBIG") sendJson(res, 413, { error: "file too large" }, headOnly)
        else if (code === "ENOENT") sendJson(res, 404, { error: "document not found" }, headOnly)
        else sendJson(res, 503, { error: "render unavailable" }, headOnly)
      }
      return
    }

    // 7. Incremental Sidebar Tree HTML API
    if (pathname === "/_api/tree") {
      setBaseSecurityHeaders(res, false)
      const projectDir = parsedUrl.searchParams.get("project") ?? ""
      const active = parsedUrl.searchParams.get("active") ?? ""
      const state = this.byDir.get(projectDir)
      if (!state || state.status !== "ready") {
        sendText(res, 404, "Project not found", headOnly)
        return
      }
      const tree = await this.ensureTree(state, true)
      res.setHeader("Cache-Control", "no-store")
      res.setHeader("ETag", `"${state.treeHash}"`)
      res.setHeader("X-Docs-Tree-Hash", state.treeHash)
      if (matchesConditionalVersion(req, parsedUrl.searchParams.get("since"), state.treeHash)) {
        res.statusCode = 304
        res.end()
        return
      }
      sendText(res, 200, renderSidebarTreeHtml(projectDir, tree, active), headOnly, "text/html; charset=utf-8")
      return
    }

    // 8. Raw file streaming (/raw<project_dir>/docs/<rel>)
    const rawMatch = this.matchProjectPrefix(pathname, "/raw")
    if (rawMatch) {
      const segs = decodePathSegments(rawMatch.rawRel)
      if (!segs || segs.length === 0) {
        setBaseSecurityHeaders(res, false)
        sendText(res, 400, "Invalid path", headOnly)
        return
      }
      const verified = await verifyPathNoSymlink(rawMatch.state.projectDir, segs, config.ignore)
      if (!verified || !verified.isFile) {
        setBaseSecurityHeaders(res, false)
        sendText(res, 404, "Not Found", headOnly)
        return
      }
      await this.serveRawFile(verified.absPath, verified.ext, verified.stat.size, config.maxFileBytes, res, headOnly)
      return
    }

    // 9. Document & Asset pages (/p<project_dir>/docs/...)
    const pageMatch = this.matchProjectPrefix(pathname, "/p")
    if (pageMatch) {
      const { state, rawRel } = pageMatch
      const segs = decodePathSegments(rawRel)
      if (!segs) {
        setBaseSecurityHeaders(res, false)
        sendText(res, 400, "Invalid path encoding", headOnly)
        return
      }

      if (state.status !== "ready") {
        const recheck = await this.probeProjectStatus(state.projectDir)
        if (recheck === "ready") {
          state.status = "ready"
          await this.ensureTree(state, true)
          this.scheduleIndexProject(state.projectDir, state.files.map((f) => f.relPath))
          await this.syncWatcherProjects()
        } else {
          setBaseSecurityHeaders(res, true)
          sendText(
            res,
            404,
            renderNotFoundPage({ siteTitle: config.title, projects: this.getProjectSummaries(), requestedPath: pathname }),
            headOnly,
            "text/html; charset=utf-8",
          )
          return
        }
      }

      const verified = await verifyPathNoSymlink(state.projectDir, segs, config.ignore)
      if (!verified) {
        const tree = await this.ensureTree(state, isForceReload(req))
        const nearestDir = await findNearestExistingDir(state.projectDir, segs, config.ignore)
        setBaseSecurityHeaders(res, true)
        res.setHeader("Cache-Control", "no-store")
        sendText(
          res,
          404,
          renderNotFoundPage({
            siteTitle: config.title,
            projects: this.getProjectSummaries(),
            projectDir: state.projectDir,
            tree,
            requestedPath: pathname,
            nearestDir,
          }),
          headOnly,
          "text/html; charset=utf-8",
        )
        return
      }

      // Stream allowlisted non-doc static assets directly so relative Markdown ./img.png works natively.
      if (verified.isFile && !isMarkdownExt(verified.ext) && !isHtmlExt(verified.ext)) {
        await this.serveRawFile(verified.absPath, verified.ext, verified.stat.size, config.maxFileBytes, res, headOnly)
        return
      }

      const tree = await this.ensureTree(state, isForceReload(req))

      // Directory view (enforce trailing slash so relative asset URLs resolve inside the directory).
      if (verified.isDir) {
        if (!pathname.endsWith("/")) {
          res.statusCode = 302
          res.setHeader("Location", `${pathname}/${parsedUrl.search}`)
          res.end()
          return
        }
        const relDir = segs.join("/")
        const dirNode = findDirNodeByRelPath(tree, relDir)
        if (dirNode?.indexFile) {
          const indexSegs = dirNode.indexFile.split("/")
          const indexVerified = await verifyPathNoSymlink(state.projectDir, indexSegs, config.ignore)
          if (indexVerified && indexVerified.isFile) {
            await this.serveMarkdownPage(state, tree, dirNode.indexFile, indexVerified.absPath, indexVerified.ext === ".mdx", config, res, headOnly)
            return
          }
        }
        const fallbackNode: DirNode = dirNode ?? {
          kind: "dir",
          name: segs[segs.length - 1] ?? "docs",
          relPath: relDir,
          segments: segs,
          hasIndexMd: false,
          children: [],
        }
        setBaseSecurityHeaders(res, true)
        res.setHeader("Cache-Control", "no-store")
        sendText(
          res,
          200,
          renderDirectoryPage({
            siteTitle: config.title,
            projects: this.getProjectSummaries(),
            projectDir: state.projectDir,
            tree,
            treeHash: state.treeHash,
            dirNode: fallbackNode,
          }),
          headOnly,
          "text/html; charset=utf-8",
        )
        return
      }

      const relPath = segs.join("/")
      if (isHtmlExt(verified.ext)) {
        setBaseSecurityHeaders(res, true)
        res.setHeader("Cache-Control", "no-store")
        sendText(
          res,
          200,
          renderHtmlShellPage({
            siteTitle: config.title,
            projects: this.getProjectSummaries(),
            projectDir: state.projectDir,
            relPath,
            tree,
            treeHash: state.treeHash,
          }),
          headOnly,
          "text/html; charset=utf-8",
        )
        return
      }

      await this.serveMarkdownPage(state, tree, relPath, verified.absPath, verified.ext === ".mdx", config, res, headOnly)
      return
    }

    // 10. Global 404
    setBaseSecurityHeaders(res, true)
    sendText(
      res,
      404,
      renderNotFoundPage({ siteTitle: config.title, projects: this.getProjectSummaries(), requestedPath: pathname }),
      headOnly,
      "text/html; charset=utf-8",
    )
  }

  private async serveMarkdownPage(
    state: ProjectState,
    tree: DirNode,
    relPath: string,
    absPath: string,
    isMdx: boolean,
    config: DocsConfig,
    res: ServerResponse,
    headOnly: boolean,
  ): Promise<void> {
    try {
      const doc = await this.renderMarkdownCached(absPath, isMdx, config.maxFileBytes)
      const neighbors = findNeighbors(state.files, relPath)
      setBaseSecurityHeaders(res, true)
      res.setHeader("Cache-Control", "no-store")
      sendText(
        res,
        200,
        renderMarkdownPage({
          siteTitle: config.title,
          projects: this.getProjectSummaries(),
          projectDir: state.projectDir,
          relPath,
          tree,
          treeHash: state.treeHash,
          doc,
          neighbors,
        }),
        headOnly,
        "text/html; charset=utf-8",
      )
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      setBaseSecurityHeaders(res, false)
      if (code === "EFBIG") sendText(res, 413, "Document exceeds maxFileBytes limit", headOnly)
      else if (code === "ENOENT") {
        const nearestDir = await findNearestExistingDir(state.projectDir, relPath.split("/"), config.ignore)
        setBaseSecurityHeaders(res, true)
        sendText(
          res,
          404,
          renderNotFoundPage({
            siteTitle: config.title,
            projects: this.getProjectSummaries(),
            projectDir: state.projectDir,
            tree,
            requestedPath: `/p${state.projectDir}/docs/${encodeRelPath(relPath)}`,
            nearestDir,
          }),
          headOnly,
          "text/html; charset=utf-8",
        )
      } else {
        sendText(res, 503, "Markdown render worker unavailable", headOnly)
      }
    }
  }

  private async serveRawFile(
    absPath: string,
    ext: string,
    size: number,
    maxFileBytes: number,
    res: ServerResponse,
    headOnly: boolean,
  ): Promise<void> {
    const mime = RAW_MIME_TYPES[ext]
    if (!mime) {
      setBaseSecurityHeaders(res, false)
      sendText(res, 403, "File extension is not allowed", headOnly)
      return
    }
    if (size > maxFileBytes) {
      setBaseSecurityHeaders(res, false)
      sendText(res, 413, "File exceeds maxFileBytes limit", headOnly)
      return
    }
    setBaseSecurityHeaders(res, false)
    if (ext === ".svg") {
      res.setHeader("Content-Security-Policy", "sandbox")
    }
    res.setHeader("Cache-Control", "no-cache")
    await this.streamVerifiedFile(absPath, mime, res, headOnly)
  }

  private async streamVerifiedFile(
    absPath: string,
    contentType: string,
    res: ServerResponse,
    headOnly: boolean,
  ): Promise<void> {
    let stat
    try {
      stat = await fs.stat(absPath)
    } catch {
      sendText(res, 404, "Not Found", headOnly)
      return
    }
    res.statusCode = 200
    res.setHeader("Content-Type", contentType)
    res.setHeader("Content-Length", String(stat.size))
    if (headOnly) {
      res.end()
      return
    }
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(absPath)
      stream.on("error", reject)
      res.on("close", resolve)
      res.on("finish", resolve)
      stream.pipe(res)
    })
  }
}
