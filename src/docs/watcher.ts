import { promises as fs, watch, type FSWatcher } from "node:fs"
import path from "node:path"
import { isDocExt, matchesIgnore } from "./tree"

export interface DocsWatcherCallbacks {
  onFileChanged: (projectDir: string, relPath: string, kind: "doc" | "asset") => void
  onFileDeleted: (projectDir: string, relPath: string, isDir: boolean) => void
  onTreeDirty: (projectDir: string) => void
  onProjectStatusChanged: (projectDir: string, status: "ready" | "missing_docs") => void
}

export interface DocsWatcherOptions {
  fileDebounceMs?: number
  maxWaitMs?: number
  treeDebounceMs?: number
  graceMs?: number
  maxWatchDirs?: number
}

interface FileTimerState {
  timer: NodeJS.Timeout
  firstSeenAt: number
}

export class DocsWatcher {
  private readonly fileDebounceMs: number
  private readonly maxWaitMs: number
  private readonly treeDebounceMs: number
  private readonly graceMs: number
  private readonly maxWatchDirs: number

  private ignorePatterns: string[] = []
  private projects = new Map<string, "ready" | "missing_docs">()
  // absDir -> { watcher, projectDir, isProjectParent }
  private watchers = new Map<string, { watcher: FSWatcher; projectDir: string; isProjectParent: boolean }>()
  private pollFallbackProjects = new Set<string>()
  private fileTimers = new Map<string, FileTimerState>()
  private treeTimers = new Map<string, NodeJS.Timeout>()
  private graceTimers = new Set<NodeJS.Timeout>()
  private closed = false

  constructor(
    private readonly callbacks: DocsWatcherCallbacks,
    options?: DocsWatcherOptions,
  ) {
    this.fileDebounceMs = options?.fileDebounceMs ?? 350
    this.maxWaitMs = options?.maxWaitMs ?? 2000
    this.treeDebounceMs = options?.treeDebounceMs ?? 400
    this.graceMs = options?.graceMs ?? 400
    this.maxWatchDirs = options?.maxWatchDirs ?? 512
  }

  get watchedDirCount(): number {
    return this.watchers.size
  }

  isPollingFallback(projectDir: string): boolean {
    return this.pollFallbackProjects.has(projectDir)
  }

  async syncProjects(
    entries: Array<{ projectDir: string; status: "ready" | "missing_docs" }>,
    ignorePatterns: string[],
  ): Promise<void> {
    this.ignorePatterns = [...ignorePatterns]
    const nextMap = new Map(entries.map((e) => [e.projectDir, e.status]))

    // Remove watchers for dropped projects or projects whose status flipped.
    for (const [projectDir, prevStatus] of Array.from(this.projects.entries())) {
      const nextStatus = nextMap.get(projectDir)
      if (!nextStatus || nextStatus !== prevStatus) {
        this.unwatchProject(projectDir)
      }
    }

    for (const entry of entries) {
      const prevStatus = this.projects.get(entry.projectDir)
      if (prevStatus === entry.status && this.hasProjectWatcher(entry.projectDir)) continue
      this.projects.set(entry.projectDir, entry.status)
      if (entry.status === "ready") {
        await this.watchDocsTree(entry.projectDir, path.join(entry.projectDir, "docs"), 0)
      } else {
        this.watchProjectParentForDocs(entry.projectDir)
      }
    }
  }

  close(): void {
    this.closed = true
    for (const { watcher } of this.watchers.values()) {
      try {
        watcher.close()
      } catch {}
    }
    this.watchers.clear()
    this.projects.clear()
    this.pollFallbackProjects.clear()
    for (const state of this.fileTimers.values()) clearTimeout(state.timer)
    this.fileTimers.clear()
    for (const timer of this.treeTimers.values()) clearTimeout(timer)
    this.treeTimers.clear()
    for (const timer of this.graceTimers) clearTimeout(timer)
    this.graceTimers.clear()
  }

  private hasProjectWatcher(projectDir: string): boolean {
    for (const item of this.watchers.values()) {
      if (item.projectDir === projectDir) return true
    }
    return this.pollFallbackProjects.has(projectDir)
  }

  private unwatchProject(projectDir: string): void {
    this.projects.delete(projectDir)
    this.pollFallbackProjects.delete(projectDir)
    for (const [dir, item] of Array.from(this.watchers.entries())) {
      if (item.projectDir === projectDir) {
        try {
          item.watcher.close()
        } catch {}
        this.watchers.delete(dir)
      }
    }
    const prefix = `${projectDir}\0`
    for (const [key, state] of Array.from(this.fileTimers.entries())) {
      if (key.startsWith(prefix)) {
        clearTimeout(state.timer)
        this.fileTimers.delete(key)
      }
    }
    const treeTimer = this.treeTimers.get(projectDir)
    if (treeTimer) {
      clearTimeout(treeTimer)
      this.treeTimers.delete(projectDir)
    }
  }

  private unwatchDirPrefix(absDir: string): void {
    const prefix = `${absDir}${path.sep}`
    for (const [dir, item] of Array.from(this.watchers.entries())) {
      if (dir === absDir || dir.startsWith(prefix)) {
        try {
          item.watcher.close()
        } catch {}
        this.watchers.delete(dir)
      }
    }
  }

  private watchProjectParentForDocs(projectDir: string): void {
    if (this.closed || this.watchers.has(projectDir)) return
    if (this.watchers.size >= this.maxWatchDirs) {
      this.pollFallbackProjects.add(projectDir)
      return
    }
    try {
      const watcher = watch(projectDir, (_event, filename) => {
        if (this.closed) return
        if (filename && filename.toString() !== "docs") return
        void this.checkDocsCreated(projectDir)
      })
      watcher.on("error", () => {
        this.watchers.delete(projectDir)
        this.pollFallbackProjects.add(projectDir)
      })
      this.watchers.set(projectDir, { watcher, projectDir, isProjectParent: true })
    } catch {
      this.pollFallbackProjects.add(projectDir)
    }
  }

  private async checkDocsCreated(projectDir: string): Promise<void> {
    if (this.closed || this.projects.get(projectDir) !== "missing_docs") return
    const docsRoot = path.join(projectDir, "docs")
    try {
      const st = await fs.lstat(docsRoot)
      if (!st.isDirectory() || st.isSymbolicLink()) return
    } catch {
      return
    }
    this.unwatchProject(projectDir)
    this.projects.set(projectDir, "ready")
    await this.watchDocsTree(projectDir, docsRoot, 0)
    this.callbacks.onProjectStatusChanged(projectDir, "ready")
    this.scheduleTreeDirty(projectDir)
  }

  private async watchDocsTree(projectDir: string, absDir: string, depth: number): Promise<void> {
    if (this.closed || depth > 16 || this.watchers.has(absDir)) return
    let st
    try {
      st = await fs.lstat(absDir)
    } catch {
      return
    }
    if (!st.isDirectory() || st.isSymbolicLink()) return

    if (this.watchers.size >= this.maxWatchDirs) {
      this.pollFallbackProjects.add(projectDir)
      return
    }

    try {
      const watcher = watch(absDir, (_event, filename) => {
        if (this.closed) return
        const name = filename ? filename.toString() : ""
        this.handleRawEvent(projectDir, absDir, name)
      })
      watcher.on("error", () => {
        this.unwatchDirPrefix(absDir)
        if (absDir === path.join(projectDir, "docs")) {
          void this.checkDocsDeleted(projectDir)
        } else {
          this.pollFallbackProjects.add(projectDir)
        }
      })
      this.watchers.set(absDir, { watcher, projectDir, isProjectParent: false })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === "ENOSPC" || code === "EMFILE" || code === "EACCES" || code === "ENOENT") {
        this.pollFallbackProjects.add(projectDir)
      }
      return
    }

    let entries
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      if (matchesIgnore(entry.name, this.ignorePatterns)) continue
      await this.watchDocsTree(projectDir, path.join(absDir, entry.name), depth + 1)
    }
  }

  private async checkDocsDeleted(projectDir: string): Promise<void> {
    if (this.closed || this.projects.get(projectDir) !== "ready") return
    const docsRoot = path.join(projectDir, "docs")
    try {
      const st = await fs.lstat(docsRoot)
      if (st.isDirectory() && !st.isSymbolicLink()) return
    } catch {}
    this.unwatchProject(projectDir)
    this.projects.set(projectDir, "missing_docs")
    this.watchProjectParentForDocs(projectDir)
    this.callbacks.onProjectStatusChanged(projectDir, "missing_docs")
  }

  private handleRawEvent(projectDir: string, absDir: string, name: string): void {
    const docsRoot = path.join(projectDir, "docs")
    if (!name) {
      this.scheduleTreeDirty(projectDir)
      return
    }
    if (matchesIgnore(name, this.ignorePatterns)) return

    const absTarget = path.join(absDir, name)
    const relPath = path.relative(docsRoot, absTarget).split(path.sep).join("/")
    if (!relPath || relPath.startsWith("..")) return

    this.scheduleFileSettle(projectDir, absTarget, relPath)
  }

  private scheduleTreeDirty(projectDir: string): void {
    if (this.closed) return
    const prev = this.treeTimers.get(projectDir)
    if (prev) clearTimeout(prev)
    const timer = setTimeout(() => {
      this.treeTimers.delete(projectDir)
      if (!this.closed && this.projects.has(projectDir)) {
        this.callbacks.onTreeDirty(projectDir)
      }
    }, this.treeDebounceMs)
    this.treeTimers.set(projectDir, timer)
  }

  private scheduleFileSettle(projectDir: string, absTarget: string, relPath: string): void {
    const key = `${projectDir}\0${relPath}`
    const now = Date.now()
    const existing = this.fileTimers.get(key)
    const firstSeenAt = existing ? existing.firstSeenAt : now
    if (existing) clearTimeout(existing.timer)

    const elapsed = now - firstSeenAt
    const delay = elapsed >= this.maxWaitMs ? 0 : Math.min(this.fileDebounceMs, Math.max(0, this.maxWaitMs - elapsed))

    const timer = setTimeout(() => {
      this.fileTimers.delete(key)
      void this.settleTarget(projectDir, absTarget, relPath)
    }, delay)
    this.fileTimers.set(key, { timer, firstSeenAt })
  }

  private async settleTarget(projectDir: string, absTarget: string, relPath: string): Promise<void> {
    if (this.closed || !this.projects.has(projectDir)) return

    let st: Awaited<ReturnType<typeof fs.lstat>> | null = null
    try {
      st = await fs.lstat(absTarget)
    } catch {
      st = null
    }

    // Transient ENOENT (atomic rename gap) or 0-byte file (O_TRUNC before write): wait grace period and re-check.
    if ((!st || (st.isFile() && st.size === 0)) && this.graceMs > 0) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          this.graceTimers.delete(t)
          resolve()
        }, this.graceMs)
        this.graceTimers.add(t)
      })
      if (this.closed || !this.projects.has(projectDir)) return
      try {
        st = await fs.lstat(absTarget)
      } catch {
        st = null
      }
    }

    if (!st) {
      const wasDir = this.watchers.has(absTarget)
      if (wasDir) this.unwatchDirPrefix(absTarget)
      this.callbacks.onFileDeleted(projectDir, relPath, wasDir)
      this.scheduleTreeDirty(projectDir)
      await this.checkDocsDeleted(projectDir)
      return
    }

    if (st.isSymbolicLink()) return

    if (st.isDirectory()) {
      await this.watchDocsTree(projectDir, absTarget, relPath.split("/").length)
      this.scheduleTreeDirty(projectDir)
      return
    }

    if (st.isFile()) {
      const ext = path.extname(relPath).toLowerCase()
      const kind = isDocExt(ext) ? "doc" : "asset"
      this.callbacks.onFileChanged(projectDir, relPath, kind)
      if (kind === "doc") this.scheduleTreeDirty(projectDir)
    }
  }
}
