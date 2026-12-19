import { parentPort } from "node:worker_threads"
import type { RenderJob, RenderWorkerMessage } from "./protocol"
import { MarkdownRenderer, tokenizeDocument } from "./renderer"

const renderer = new MarkdownRenderer()

if (parentPort) {
  parentPort.on("message", (job: RenderJob) => {
    void (async () => {
      try {
        if (job.type === "render.md") {
          const result = await renderer.renderMarkdown(job.source, job.absPath, job.isMdx)
          const msg: RenderWorkerMessage = { id: job.id, ok: true, type: "render.md", result }
          parentPort!.postMessage(msg)
        } else {
          const result = tokenizeDocument(job.source, job.absPath, job.format)
          const msg: RenderWorkerMessage = { id: job.id, ok: true, type: "tokenize", result }
          parentPort!.postMessage(msg)
        }
      } catch (err) {
        const msg: RenderWorkerMessage = {
          id: job.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }
        parentPort!.postMessage(msg)
      }
    })()
  })

  parentPort.on("close", () => {
    renderer.dispose()
  })
}
