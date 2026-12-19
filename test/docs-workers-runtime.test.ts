import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { DocsRuntime, setupDocs } from "../src/docs"
import { parseDocsConfig } from "../src/docs/config"
import { handleControl } from "../src/docs/http-worker"
import { WorkerRenderPool } from "../src/docs/pool"
import { userConfigFile } from "../src/config"
import { globalConfigDir } from "../src/paths"

function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = async () => {
      try {
        if (await predicate()) return resolve()
      } catch {}
      if (Date.now() - start > timeoutMs) return reject(new Error("waitFor timeout"))
      setTimeout(() => void tick(), 50)
    }
    void tick()
  })
}

async function getFreePort(): Promise<number> {
  const srv = http.createServer()
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r))
  const port = (srv.address() as AddressInfo).port
  await new Promise<void>((r) => srv.close(() => r()))
  return port
}

test("WorkerRenderPool renders and tokenizes in worker threads, resizes dynamically, and recycles timed-out workers", async () => {
  const pool = new WorkerRenderPool(1)
  try {
    assert.equal(pool.size, 1)
    const [md, tok] = await Promise.all([
      pool.renderMarkdown("# Worker Render\n\n$a + b$\n\n```ts\nconst x = 1\n```", "/p/docs/a.md", false),
      pool.tokenize("# 标题\n正文内容", "/p/docs/a.md", "md"),
    ])
    assert.equal(md.title, "Worker Render")
    assert.equal(md.hasMath, true)
    assert.match(md.html, /--shiki-light/)
    assert.equal(tok.title, "标题")
    assert.ok(tok.tokens.includes("正文"))

    await pool.resize(3)
    assert.equal(pool.size, 3)
    await pool.resize(1)
    assert.equal(pool.size, 1)
  } finally {
    await pool.close()
  }

  // Closed pool rejects immediately.
  await assert.rejects(() => pool.renderMarkdown("# x", "/a.md", false), /closed/)

  // Verify timeout isolation, crash respawn, and busy-slot draining using a tiny fixture worker.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "moc-pool-timeout-"))
  const slowWorker = path.join(tmpDir, "slow-worker.mjs")
  await fs.writeFile(
    slowWorker,
    `import { parentPort } from "node:worker_threads";
parentPort.on("message", (job) => {
  if (job.source === "HANG") return;
  if (job.source === "CRASH") process.exit(2);
  if (job.source === "SLOW") {
    setTimeout(() => {
      parentPort.postMessage({ id: job.id, ok: true, type: "render.md", result: { html: "<p>slow</p>", toc: [], frontmatter: {}, title: "slow", hasMermaid: false, hasMath: false, plainText: "slow" } });
    }, 60);
    return;
  }
  if (job.source === "FAIL") {
    parentPort.postMessage({ id: job.id, ok: false, error: "boom" });
    return;
  }
  parentPort.postMessage({ id: job.id, ok: true, type: "render.md", result: { html: "<p>ok</p>", toc: [], frontmatter: {}, title: "ok", hasMermaid: false, hasMath: false, plainText: "ok" } });
});`,
  )
  const timeoutPool = new WorkerRenderPool(2, {
    jobTimeoutMs: 300,
    workerUrl: new URL(`file://${slowWorker}`),
  })
  try {
    await assert.rejects(() => timeoutPool.renderMarkdown("FAIL", "/a.md", false), /boom/)
    await assert.rejects(() => timeoutPool.renderMarkdown("HANG", "/a.md", false), /timed out/)
    await assert.rejects(() => timeoutPool.renderMarkdown("CRASH", "/a.md", false), /exited with code 2/)
    // Draining a busy slot during scale-down completes in-flight work before terminating it.
    const slowA = timeoutPool.renderMarkdown("SLOW", "/a.md", false)
    const slowB = timeoutPool.renderMarkdown("SLOW", "/b.md", false)
    await timeoutPool.resize(1)
    const [resA, resB] = await Promise.all([slowA, slowB])
    assert.equal(resA.title, "slow")
    assert.equal(resB.title, "slow")
    // Respawned worker immediately serves new jobs cleanly!
    const ok = await timeoutPool.renderMarkdown("OK", "/a.md", false)
    assert.equal(ok.title, "ok")
  } finally {
    await timeoutPool.close()
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test("http-worker handleControl handles lifecycle, rebind errors, not-running, and unknown commands", async () => {
  const cfg = parseDocsConfig({ enabled: true, host: "127.0.0.1", port: 0, workers: 1, include: [] })
  const notRunning = await handleControl({ type: "config.update", revision: 1, config: cfg })
  assert.equal(notRunning.type, "error")
  const shutIdle = await handleControl({ type: "shutdown", revision: 2 })
  assert.equal(shutIdle.type, "ack")

  const started = await handleControl({ type: "start", revision: 3, config: cfg })
  assert.equal(started.type, "ack")
  try {
    // Re-starting while running cleanly replaces prior server.
    const restarted = await handleControl({ type: "start", revision: 4, config: cfg })
    assert.equal(restarted.type, "ack")
    const updated = await handleControl({ type: "config.update", revision: 5, config: { ...cfg, title: "T2" } })
    assert.equal(updated.type, "ack")
    const resized = await handleControl({ type: "pool.resize", revision: 6, workers: 1 })
    assert.equal(resized.type, "ack")
    const unknown = await handleControl({ type: "bogus", revision: 7 } as never)
    assert.equal(unknown.type, "error")

    // Rebind conflict keeps previous server running.
    const blocker = http.createServer()
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r))
    const blockedPort = (blocker.address() as AddressInfo).port
    try {
      const badRebind = await handleControl({
        type: "server.rebind",
        revision: 8,
        config: { ...cfg, port: blockedPort },
      })
      assert.equal(badRebind.type, "error")
      if (badRebind.type === "error") assert.equal(badRebind.keptPrevious, true)
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()))
    }
  } finally {
    const shut = await handleControl({ type: "shutdown", revision: 9 })
    assert.equal(shut.type, "ack")
  }
})

test("DocsRuntime + HttpWorker support full hot reload: start, update, resize, rebind, conflict rollback, codeGeneration reload, and shutdown", async () => {
  const xdg = await fs.mkdtemp(path.join(os.tmpdir(), "moc-runtime-xdg-"))
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "moc-runtime-proj-"))
  const projA = path.join(workspace, "proj-a")
  const projB = path.join(workspace, "proj-b")
  await fs.mkdir(path.join(projA, "docs"), { recursive: true })
  await fs.mkdir(path.join(projB, "docs"), { recursive: true })
  await fs.writeFile(path.join(projA, "docs", "README.md"), "# Project A\n")
  await fs.writeFile(path.join(projB, "docs", "README.md"), "# Project B\n")

  const savedXdg = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = xdg
  await fs.mkdir(globalConfigDir(), { recursive: true })
  await fs.writeFile(userConfigFile(), `{ "docs": { "enabled": false } }`)

  const runtime = new DocsRuntime({ controlTimeoutMs: 10_000, restartDelayMs: 100 })
  const port1 = await getFreePort()
  const port2 = await getFreePort()

  const warnings: string[] = []
  const origWarn = console.warn
  console.warn = (msg: unknown) => warnings.push(String(msg))

  let release1: (() => Promise<void>) | undefined
  let release2: (() => Promise<void>) | undefined

  try {
    // 1. Starts disabled -> no worker spawned
    release1 = await runtime.attach("gen-1")
    assert.equal(runtime.isRunning, false)

    // 2. Edit config -> enabled: true -> HttpWorker hot starts on port1!
    await fs.writeFile(
      userConfigFile(),
      JSON.stringify({ docs: { enabled: true, host: "127.0.0.1", port: port1, workers: 1, include: [projA] } }),
    )
    await waitFor(() => runtime.isRunning && runtime.boundAddress?.port === port1)

    const r1 = await fetch(`http://127.0.0.1:${port1}/p${projA}/docs/`)
    assert.equal(r1.status, 200)
    assert.match(await r1.text(), /Project A/)

    // 3. Hot config.update (add projB + title) + pool.resize (workers: 1 -> 2)
    await fs.writeFile(
      userConfigFile(),
      JSON.stringify({
        docs: { enabled: true, host: "127.0.0.1", port: port1, title: "Updated Title", workers: 2, include: [projA, projB] },
      }),
    )
    await waitFor(async () => {
      const h = (await (await fetch(`http://127.0.0.1:${port1}/_api/health`)).json()) as {
        projects: { total: number }
        workers: number
      }
      return h.projects.total === 2 && h.workers === 2
    })

    // 4. Invalid config edit is ignored while preserving running server
    await fs.writeFile(userConfigFile(), JSON.stringify({ docs: { enabled: true, port: 99999 } }))
    await waitFor(() => warnings.some((w) => w.includes("invalid docs configuration")))
    assert.equal((await fetch(`http://127.0.0.1:${port1}/_api/health`)).status, 200)

    // 5. Rebind to occupied port -> fails gracefully and keeps port1 alive!
    const blocker = http.createServer()
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r))
    const blockedPort = (blocker.address() as AddressInfo).port
    try {
      await fs.writeFile(
        userConfigFile(),
        JSON.stringify({ docs: { enabled: true, host: "127.0.0.1", port: blockedPort, workers: 2, include: [projA, projB] } }),
      )
      await waitFor(() => warnings.some((w) => w.includes("rebind failed")))
      assert.equal((await fetch(`http://127.0.0.1:${port1}/_api/health`)).status, 200)
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()))
    }

    // 6. Rebind to free port2 -> moves listener to port2 and releases port1!
    await fs.writeFile(
      userConfigFile(),
      JSON.stringify({ docs: { enabled: true, host: "127.0.0.1", port: port2, workers: 1, include: [projB] } }),
    )
    await waitFor(() => runtime.boundAddress?.port === port2)
    assert.equal((await fetch(`http://127.0.0.1:${port2}/p${projB}/docs/`)).status, 200)
    await assert.rejects(() => fetch(`http://127.0.0.1:${port1}/_api/health`))

    // 7. Second Location attaches with a NEW codeGeneration (simulates OpenCode /reload while refs > 0!)
    release2 = await runtime.attach("gen-2")
    assert.equal(runtime.refs, 2)
    assert.equal((await fetch(`http://127.0.0.1:${port2}/_api/health`)).status, 200)

    // Releasing first Location keeps server alive (refs: 2 -> 1)
    await release1()
    await release1() // idempotent
    release1 = undefined
    assert.equal(runtime.refs, 1)
    assert.equal((await fetch(`http://127.0.0.1:${port2}/_api/health`)).status, 200)

    // 8. Hot disable (enabled: false) shuts down HttpWorker and releases port2!
    await fs.writeFile(userConfigFile(), JSON.stringify({ docs: { enabled: false } }))
    await waitFor(() => !runtime.isRunning)
    await assert.rejects(() => fetch(`http://127.0.0.1:${port2}/_api/health`))

    // 9. Smoke-test global setupDocs entry with default disabled config
    const disposeGlobal = await setupDocs({} as never)
    await disposeGlobal()
  } finally {
    console.warn = origWarn
    if (release1) await release1()
    if (release2) await release2()
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = savedXdg
    await fs.rm(xdg, { recursive: true, force: true })
    await fs.rm(workspace, { recursive: true, force: true })
  }
})
