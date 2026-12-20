import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Worker } from "node:worker_threads"
import type { Plugin } from "@opencode/plugin"
import { loadConfig, watchConfig } from "../config"
import { diffDocsConfig, parseDocsConfig, type DocsConfig } from "./config"
import type { ControlRequest, ControlResponse } from "./protocol"

type Context = Parameters<NonNullable<Parameters<typeof Plugin.define>[0]["setup"]>>[0]

const RUNTIME_KEY = Symbol.for("my-opencode-config.docsRuntime")
const DOCS_SOURCE_DIR = path.dirname(fileURLToPath(import.meta.url))

// Content fingerprint of bundled src/docs runtime sources.
// Works identically for local-path dev installs and GitHub installs updated via `opencode plugin update`:
// - Unchanged code across multi-location boots/evictions -> identical hash -> zero spurious worker restarts.
// - Actual code changes on /reload or plugin update -> new hash -> cleanly restarts HttpWorker once.
export function computeDocsCodeFingerprint(docsDir = DOCS_SOURCE_DIR): string {
  try {
    const files = readdirSync(docsDir)
      .filter((name) => /\.(ts|js|mjs|cjs)$/.test(name) && !name.endsWith(".d.ts"))
      .sort()
    const hash = createHash("sha1")
    for (const name of files) {
      hash.update(name)
      hash.update("\0")
      hash.update(readFileSync(path.join(docsDir, name)))
      hash.update("\0")
    }
    return hash.digest("hex").slice(0, 16)
  } catch {
    return import.meta.url
  }
}

export interface DocsRuntimeOptions {
  workerUrl?: URL
  controlTimeoutMs?: number
  restartDelayMs?: number
}

interface PendingControl {
  resolve: (resp: ControlResponse) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export class DocsRuntime {
  private workerUrl: URL
  private readonly controlTimeoutMs: number
  private readonly restartDelayMs: number

  readonly supportsWorkerUrlUpdate = true
  refs = 0
  codeGeneration: string = computeDocsCodeFingerprint()

  private worker: Worker | null = null
  private watcher: { close(): void } | undefined
  private currentConfig: DocsConfig | null = null
  private lastBound: { host: string; port: number } | null = null
  private revision = 0
  private pendingControls = new Map<number, PendingControl>()
  private queue: Promise<void> = Promise.resolve()
  private restartTimer: NodeJS.Timeout | null = null
  private stoppingWorker = false

  constructor(options?: DocsRuntimeOptions) {
    this.workerUrl = options?.workerUrl ?? new URL("./http-worker.ts", import.meta.url)
    this.controlTimeoutMs = options?.controlTimeoutMs ?? 15_000
    this.restartDelayMs = options?.restartDelayMs ?? 1000
  }

  get boundAddress(): { host: string; port: number } | null {
    return this.lastBound
  }

  get activeConfig(): DocsConfig | null {
    return this.currentConfig
  }

  get isRunning(): boolean {
    return this.worker !== null
  }

  get activeWorkerUrl(): URL {
    return this.workerUrl
  }

  async attach(generation = computeDocsCodeFingerprint(), workerUrl?: URL): Promise<() => Promise<void>> {
    this.refs++
    const codeReloaded = this.codeGeneration !== generation
    this.codeGeneration = generation
    if (workerUrl) {
      this.workerUrl = workerUrl
    }

    await this.enqueue(async () => {
      if (!this.watcher) {
        this.watcher = watchConfig(async (pluginCfg) => {
          await this.applyRawConfig(pluginCfg.docs, true)
        })
      }
      const pluginCfg = await loadConfig()
      await this.applyRawConfigUnlocked(pluginCfg.docs, false, codeReloaded)
    })

    let released = false
    return async () => {
      if (released) return
      released = true
      await this.enqueue(async () => {
        this.refs = Math.max(0, this.refs - 1)
        if (this.refs === 0) {
          this.watcher?.close()
          this.watcher = undefined
          if (this.restartTimer) {
            clearTimeout(this.restartTimer)
            this.restartTimer = null
          }
          await this.stopWorkerUnlocked()
          this.currentConfig = null
        }
      })
    }
  }

  async applyRawConfig(rawDocs: Record<string, unknown> | undefined, reloading: boolean): Promise<void> {
    await this.enqueue(async () => {
      await this.applyRawConfigUnlocked(rawDocs, reloading, false)
    })
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const next = this.queue.then(fn, fn)
    this.queue = next.catch(() => {})
    return next
  }

  private async applyRawConfigUnlocked(
    rawDocs: Record<string, unknown> | undefined,
    reloading: boolean,
    forceRestart: boolean,
  ): Promise<void> {
    let nextConfig: DocsConfig
    try {
      nextConfig = parseDocsConfig(rawDocs)
    } catch (err) {
      console.warn(`[my-opencode-config] invalid docs configuration, keeping previous state: ${err}`)
      return
    }

    if (forceRestart && this.worker && nextConfig.enabled) {
      await this.stopWorkerUnlocked()
      this.currentConfig = null
    }

    const actions = diffDocsConfig(this.currentConfig, nextConfig)
    for (const action of actions) {
      if (action === "noop") continue
      if (action === "start") {
        await this.startWorkerUnlocked(nextConfig)
      } else if (action === "shutdown") {
        await this.stopWorkerUnlocked()
        this.currentConfig = nextConfig
      } else if (action === "rebind") {
        const resp = await this.sendControlUnlocked({
          type: "server.rebind",
          revision: ++this.revision,
          config: nextConfig,
        })
        if (resp.type === "ack") {
          this.lastBound = resp.bound ?? this.lastBound
          this.currentConfig = nextConfig
        } else {
          console.warn(`[my-opencode-config] docs server rebind failed (kept previous listener): ${resp.message}`)
          // Preserve previous host/port if rebind failed and kept previous listener.
          if (resp.keptPrevious && this.currentConfig) {
            nextConfig = { ...nextConfig, host: this.currentConfig.host, port: this.currentConfig.port }
          }
        }
      } else if (action === "update") {
        const resp = await this.sendControlUnlocked({
          type: "config.update",
          revision: ++this.revision,
          config: nextConfig,
        })
        if (resp.type === "ack") {
          this.currentConfig = nextConfig
        } else if (reloading) {
          console.warn(`[my-opencode-config] docs server config update failed: ${resp.message}`)
        }
      } else if (action === "resize") {
        const resp = await this.sendControlUnlocked({
          type: "pool.resize",
          revision: ++this.revision,
          workers: nextConfig.workers,
        })
        if (resp.type === "ack" && this.currentConfig) {
          this.currentConfig = { ...this.currentConfig, workers: nextConfig.workers }
        }
      }
    }

    if (!nextConfig.enabled) {
      this.currentConfig = nextConfig
    }
  }

  private async startWorkerUnlocked(config: DocsConfig): Promise<void> {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.stoppingWorker = false
    const worker = new Worker(this.workerUrl)
    this.worker = worker

    worker.on("message", (resp: ControlResponse) => {
      const pending = this.pendingControls.get(resp.revision)
      if (!pending) return
      this.pendingControls.delete(resp.revision)
      clearTimeout(pending.timer)
      pending.resolve(resp)
    })

    worker.on("error", (err) => {
      console.warn(`[my-opencode-config] docs worker error: ${err instanceof Error ? err.message : String(err)}`)
    })

    worker.on("exit", (code) => {
      if (this.worker !== worker) return
      this.worker = null
      this.lastBound = null
      this.failPendingControls(new Error(`Docs worker exited with code ${code}`))
      if (!this.stoppingWorker && this.refs > 0 && this.currentConfig?.enabled) {
        console.warn(`[my-opencode-config] docs worker exited unexpectedly (code ${code}), restarting...`)
        const cfg = this.currentConfig
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null
          void this.enqueue(async () => {
            if (this.refs > 0 && !this.worker && this.currentConfig?.enabled) {
              await this.startWorkerUnlocked(cfg)
            }
          })
        }, this.restartDelayMs)
        this.restartTimer.unref?.()
      }
    })

    try {
      const resp = await this.sendControlUnlocked({
        type: "start",
        revision: ++this.revision,
        config,
      })
      if (resp.type === "ack") {
        this.lastBound = resp.bound ?? { host: config.host, port: config.port }
        this.currentConfig = config
      } else {
        console.warn(`[my-opencode-config] docs server failed to start: ${resp.message}`)
        await this.stopWorkerUnlocked()
      }
    } catch (err) {
      console.warn(`[my-opencode-config] docs server failed to start: ${err}`)
      await this.stopWorkerUnlocked()
    }
  }

  private async stopWorkerUnlocked(): Promise<void> {
    const worker = this.worker
    if (!worker) return
    this.stoppingWorker = true
    try {
      await this.sendControlUnlocked({ type: "shutdown", revision: ++this.revision })
    } catch {}
    this.worker = null
    this.lastBound = null
    this.failPendingControls(new Error("Docs worker stopped"))
    await worker.terminate().catch(() => {})
    this.stoppingWorker = false
  }

  private sendControlUnlocked(req: ControlRequest): Promise<ControlResponse> {
    const worker = this.worker
    if (!worker) {
      return Promise.reject(new Error("Docs worker is not active"))
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingControls.delete(req.revision)
        reject(new Error(`Docs control request ${req.type} timed out`))
      }, this.controlTimeoutMs)
      this.pendingControls.set(req.revision, { resolve, reject, timer })
      worker.postMessage(req)
    })
  }

  private failPendingControls(err: Error): void {
    for (const [rev, pending] of Array.from(this.pendingControls.entries())) {
      this.pendingControls.delete(rev)
      clearTimeout(pending.timer)
      pending.reject(err)
    }
  }
}

function getGlobalRuntime(): DocsRuntime {
  const g = globalThis as Record<PropertyKey, unknown>
  let runtime = g[RUNTIME_KEY] as DocsRuntime | undefined
  if (!runtime) {
    runtime = new DocsRuntime()
    g[RUNTIME_KEY] = runtime
  }
  return runtime
}

export async function setupDocs(_ctx: Context): Promise<() => Promise<void>> {
  const runtime = getGlobalRuntime()
  const workerUrl = new URL("./http-worker.ts", import.meta.url)
  if (!runtime.supportsWorkerUrlUpdate) {
    ;(runtime as unknown as { workerUrl: URL }).workerUrl = workerUrl
  }
  return runtime.attach(computeDocsCodeFingerprint(), workerUrl)
}
