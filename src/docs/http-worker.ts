import { parentPort } from "node:worker_threads"
import { WorkerRenderPool } from "./pool"
import type { ControlRequest, ControlResponse } from "./protocol"
import { DocsHttpServer } from "./server"

let server: DocsHttpServer | null = null

export async function handleControl(msg: ControlRequest): Promise<ControlResponse> {
  if (msg.type === "start") {
    if (server) await server.shutdown()
    const pool = new WorkerRenderPool(msg.config.workers)
    server = new DocsHttpServer({ executor: pool })
    const bound = await server.start(msg.revision, msg.config)
    return { type: "ack", revision: msg.revision, bound }
  }

  if (msg.type === "shutdown") {
    if (server) {
      await server.shutdown()
      server = null
    }
    return { type: "ack", revision: msg.revision }
  }

  if (!server) {
    return { type: "error", revision: msg.revision, message: "Docs server is not running", keptPrevious: false }
  }

  if (msg.type === "config.update") {
    await server.updateConfig(msg.revision, msg.config)
    return { type: "ack", revision: msg.revision, bound: server.address ?? undefined }
  }

  if (msg.type === "server.rebind") {
    try {
      const bound = await server.rebind(msg.revision, msg.config)
      return { type: "ack", revision: msg.revision, bound }
    } catch (err) {
      return {
        type: "error",
        revision: msg.revision,
        message: err instanceof Error ? err.message : String(err),
        keptPrevious: true,
      }
    }
  }

  if (msg.type === "pool.resize") {
    await server.resizePool(msg.revision, msg.workers)
    return { type: "ack", revision: msg.revision, bound: server.address ?? undefined }
  }

  return { type: "error", revision: (msg as { revision: number }).revision, message: "Unknown control command", keptPrevious: true }
}

if (parentPort) {
  parentPort.on("message", (msg: ControlRequest) => {
    void handleControl(msg)
      .then((reply) => parentPort!.postMessage(reply))
      .catch((err) => {
        const reply: ControlResponse = {
          type: "error",
          revision: msg.revision,
          message: err instanceof Error ? err.message : String(err),
          keptPrevious: msg.type !== "start",
        }
        parentPort!.postMessage(reply)
      })
  })
}
