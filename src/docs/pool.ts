import { Worker } from "node:worker_threads"
import type { RenderJob, RenderedMarkdown, RenderWorkerMessage, TokenizedDocument } from "./protocol"
import { MarkdownRenderer, tokenizeDocument } from "./renderer"

export interface RenderExecutor {
  readonly size: number
  renderMarkdown(source: string, absPath: string, isMdx: boolean): Promise<RenderedMarkdown>
  tokenize(source: string, absPath: string, format: "md" | "html"): Promise<TokenizedDocument>
  resize(targetCount: number): Promise<void>
  close(): Promise<void>
}

export class InlineRenderExecutor implements RenderExecutor {
  private readonly renderer = new MarkdownRenderer()
  private count = 1

  get size(): number {
    return this.count
  }

  async renderMarkdown(source: string, absPath: string, isMdx: boolean): Promise<RenderedMarkdown> {
    return this.renderer.renderMarkdown(source, absPath, isMdx)
  }

  async tokenize(source: string, absPath: string, format: "md" | "html"): Promise<TokenizedDocument> {
    return tokenizeDocument(source, absPath, format)
  }

  async resize(targetCount: number): Promise<void> {
    this.count = Math.max(1, targetCount)
  }

  async close(): Promise<void> {
    this.renderer.dispose()
  }
}

interface PendingJob {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

interface WorkerSlot {
  worker: Worker
  pending: Map<number, PendingJob>
  draining: boolean
}

export interface WorkerRenderPoolOptions {
  jobTimeoutMs?: number
  workerUrl?: URL
}

export class WorkerRenderPool implements RenderExecutor {
  private readonly jobTimeoutMs: number
  private readonly workerUrl: URL
  private slots: WorkerSlot[] = []
  private drainingSlots = new Set<WorkerSlot>()
  private targetSize: number
  private nextJobId = 1
  private closed = false

  constructor(initialSize: number, options?: WorkerRenderPoolOptions) {
    this.targetSize = Math.max(1, initialSize)
    this.jobTimeoutMs = options?.jobTimeoutMs ?? 15_000
    this.workerUrl = options?.workerUrl ?? new URL("./render-worker.ts", import.meta.url)
    for (let i = 0; i < this.targetSize; i++) {
      this.spawnSlot()
    }
  }

  get size(): number {
    return this.slots.length
  }

  async renderMarkdown(source: string, absPath: string, isMdx: boolean): Promise<RenderedMarkdown> {
    return this.dispatch({
      id: this.nextJobId++,
      type: "render.md",
      absPath,
      source,
      isMdx,
    }) as Promise<RenderedMarkdown>
  }

  async tokenize(source: string, absPath: string, format: "md" | "html"): Promise<TokenizedDocument> {
    return this.dispatch({
      id: this.nextJobId++,
      type: "tokenize",
      absPath,
      format,
      source,
    }) as Promise<TokenizedDocument>
  }

  async resize(targetCount: number): Promise<void> {
    if (this.closed) return
    const next = Math.max(1, targetCount)
    this.targetSize = next
    while (this.slots.length < next) {
      this.spawnSlot()
    }
    const terminations: Array<Promise<number>> = []
    while (this.slots.length > next) {
      const slot = this.slots.pop()!
      slot.draining = true
      if (slot.pending.size === 0) {
        terminations.push(slot.worker.terminate())
      } else {
        this.drainingSlots.add(slot)
      }
    }
    await Promise.allSettled(terminations)
  }

  async close(): Promise<void> {
    this.closed = true
    const allSlots = [...this.slots, ...this.drainingSlots]
    this.slots = []
    this.drainingSlots.clear()

    const terminations: Array<Promise<number>> = []
    for (const slot of allSlots) {
      this.failSlotPending(slot, new Error("Render pool shut down"))
      terminations.push(slot.worker.terminate())
    }
    await Promise.allSettled(terminations)
  }

  private spawnSlot(): WorkerSlot {
    const worker = new Worker(this.workerUrl)
    const slot: WorkerSlot = { worker, pending: new Map(), draining: false }

    worker.on("message", (msg: RenderWorkerMessage) => {
      const entry = slot.pending.get(msg.id)
      if (!entry) return
      slot.pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.ok) entry.resolve(msg.result)
      else entry.reject(new Error(msg.error))

      if (slot.draining && slot.pending.size === 0) {
        this.drainingSlots.delete(slot)
        void slot.worker.terminate()
      }
    })

    const onCrash = (reason: string) => {
      this.failSlotPending(slot, new Error(reason))
      const idx = this.slots.indexOf(slot)
      if (idx !== -1) this.slots.splice(idx, 1)
      this.drainingSlots.delete(slot)
      if (!this.closed && !slot.draining && this.slots.length < this.targetSize) {
        this.spawnSlot()
      }
    }

    worker.on("error", (err) => onCrash(`Render worker error: ${err instanceof Error ? err.message : String(err)}`))
    worker.on("exit", (code) => {
      if (!this.closed && !slot.draining && code !== 0) {
        onCrash(`Render worker exited with code ${code}`)
      }
    })

    this.slots.push(slot)
    return slot
  }

  private pickLeastBusySlot(): WorkerSlot {
    if (this.slots.length === 0) this.spawnSlot()
    let best = this.slots[0]!
    for (let i = 1; i < this.slots.length; i++) {
      if (this.slots[i]!.pending.size < best.pending.size) {
        best = this.slots[i]!
      }
    }
    return best
  }

  private dispatch(job: RenderJob): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("Render pool is closed"))
    const slot = this.pickLeastBusySlot()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!slot.pending.has(job.id)) return
        slot.pending.delete(job.id)
        reject(new Error(`Render job timed out after ${this.jobTimeoutMs}ms`))
        // Isolate wedged render worker by terminating and respawning it.
        const idx = this.slots.indexOf(slot)
        if (idx !== -1) this.slots.splice(idx, 1)
        this.failSlotPending(slot, new Error("Render worker recycled after timeout"))
        void slot.worker.terminate()
        if (!this.closed && this.slots.length < this.targetSize) {
          this.spawnSlot()
        }
      }, this.jobTimeoutMs)

      slot.pending.set(job.id, { resolve, reject, timer })
      slot.worker.postMessage(job)
    })
  }

  private failSlotPending(slot: WorkerSlot, err: Error): void {
    for (const [id, entry] of Array.from(slot.pending.entries())) {
      slot.pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(err)
    }
  }
}
