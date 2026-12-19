import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { DocsWatcher } from "../src/docs/watcher"

function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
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

test("DocsWatcher detects edits, ignores temp/symlink files, absorbs transient 0B/atomic replace, and detects confirmed deletions", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "moc-watch-"))
  const proj = path.join(base, "proj")
  const docs = path.join(proj, "docs")
  await fs.mkdir(docs, { recursive: true })
  const target = path.join(docs, "a.md")
  await fs.writeFile(target, "# v1\n")

  const changed: Array<{ relPath: string; kind: string }> = []
  const deleted: Array<{ relPath: string; isDir: boolean }> = []
  let treeDirtyCount = 0

  const watcher = new DocsWatcher(
    {
      onFileChanged: (_p, relPath, kind) => changed.push({ relPath, kind }),
      onFileDeleted: (_p, relPath, isDir) => deleted.push({ relPath, isDir }),
      onTreeDirty: () => {
        treeDirtyCount++
      },
      onProjectStatusChanged: () => {},
    },
    { fileDebounceMs: 40, maxWaitMs: 120, treeDebounceMs: 40, graceMs: 80 },
  )

  try {
    await watcher.syncProjects([{ projectDir: proj, status: "ready" }], [".*", "*.tmp", "*.swp"])
    assert.equal(watcher.watchedDirCount, 1)

    // Ignored temp file & symlink should NOT trigger change events.
    await fs.writeFile(path.join(docs, "a.md.tmp"), "temp")
    await fs.symlink(target, path.join(docs, "sym.md"))

    // Rapid burst AI writes -> debounced into update(s) without crashing.
    for (let i = 0; i < 4; i++) {
      await fs.writeFile(target, `# burst ${i}\n`)
      await new Promise((r) => setTimeout(r, 10))
    }
    await waitFor(() => changed.some((c) => c.relPath === "a.md" && c.kind === "doc"))
    assert.equal(changed.some((c) => c.relPath === "a.md.tmp" || c.relPath === "sym.md"), false)

    // Transient atomic delete+recreate within graceMs -> must NOT fire onFileDeleted!
    const beforeDeleted = deleted.length
    await fs.unlink(target)
    await new Promise((r) => setTimeout(r, 20))
    await fs.writeFile(target, "# recreated quickly\n")
    await new Promise((r) => setTimeout(r, 180))
    assert.equal(deleted.length, beforeDeleted)

    // Transient O_TRUNC (0 B) then write within graceMs -> settles to updated doc.
    const prevChangedLen = changed.length
    await fs.writeFile(target, "")
    await new Promise((r) => setTimeout(r, 20))
    await fs.writeFile(target, "# after trunc\n")
    await waitFor(() => changed.length > prevChangedLen)

    // Asset change emits kind === "asset"
    await fs.writeFile(path.join(docs, "pic.png"), Buffer.from([137, 80, 78, 71]))
    await waitFor(() => changed.some((c) => c.relPath === "pic.png" && c.kind === "asset"))

    // Create new nested dir -> automatically watched; then create file inside -> detected!
    const sub = path.join(docs, "sub")
    await fs.mkdir(sub)
    await waitFor(() => watcher.watchedDirCount >= 2)
    await fs.writeFile(path.join(sub, "deep.md"), "# deep\n")
    await waitFor(() => changed.some((c) => c.relPath === "sub/deep.md"))

    // Confirmed file deletion
    await fs.unlink(target)
    await waitFor(() => deleted.some((d) => d.relPath === "a.md" && d.isDir === false))

    // Confirmed directory deletion unwatches subdir
    await fs.rm(sub, { recursive: true })
    await waitFor(() => deleted.some((d) => d.relPath === "sub"))
    assert.ok(treeDirtyCount > 0)
  } finally {
    watcher.close()
    await fs.rm(base, { recursive: true, force: true })
  }
})

test("DocsWatcher detects missing_docs -> ready -> missing_docs transitions and enforces maxWatchDirs fallback", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "moc-watch-cap-"))
  const proj1 = path.join(base, "p1")
  const proj2 = path.join(base, "p2")
  await fs.mkdir(proj1, { recursive: true })
  await fs.mkdir(path.join(proj2, "docs", "d1", "d2"), { recursive: true })

  const statuses: Array<{ projectDir: string; status: string }> = []
  const watcher = new DocsWatcher(
    {
      onFileChanged: () => {},
      onFileDeleted: () => {},
      onTreeDirty: () => {},
      onProjectStatusChanged: (projectDir, status) => statuses.push({ projectDir, status }),
    },
    { fileDebounceMs: 30, treeDebounceMs: 30, graceMs: 40, maxWatchDirs: 2 },
  )

  try {
    // p1 has no docs yet; p2 has 3 dirs so maxWatchDirs=2 triggers polling fallback for p2!
    await watcher.syncProjects(
      [
        { projectDir: proj1, status: "missing_docs" },
        { projectDir: proj2, status: "ready" },
      ],
      [".*"],
    )
    assert.equal(watcher.isPollingFallback(proj2), true)

    // Drop p2 to free watcher quota, then create p1/docs -> transitions missing_docs -> ready.
    await watcher.syncProjects([{ projectDir: proj1, status: "missing_docs" }], [".*"])
    assert.equal(watcher.isPollingFallback(proj2), false)

    await fs.mkdir(path.join(proj1, "docs"))
    await waitFor(() => statuses.some((s) => s.projectDir === proj1 && s.status === "ready"))

    // Remove p1/docs -> transitions ready -> missing_docs.
    await fs.rm(path.join(proj1, "docs"), { recursive: true })
    await waitFor(() => statuses.some((s) => s.projectDir === proj1 && s.status === "missing_docs"))

    // Non-docs file in projectDir and regular file named "docs" do not trigger ready transition.
    const statusLen = statuses.length
    await fs.writeFile(path.join(proj1, "other.txt"), "hi")
    await fs.writeFile(path.join(proj1, "docs"), "not-a-dir")
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(statuses.length, statusLen)
    await fs.unlink(path.join(proj1, "docs"))

    // Re-syncing same unchanged project is a no-op; missing non-existent dir enters poll fallback.
    await watcher.syncProjects(
      [
        { projectDir: proj1, status: "missing_docs" },
        { projectDir: path.join(base, "nonexistent-proj"), status: "missing_docs" },
      ],
      [".*"],
    )
    assert.equal(watcher.isPollingFallback(path.join(base, "nonexistent-proj")), true)
  } finally {
    watcher.close()
    await fs.rm(base, { recursive: true, force: true })
  }

  // maxWatchDirs = 0 puts missing_docs parent watcher into polling fallback; unwatch clears pending timers.
  const zeroWatcher = new DocsWatcher(
    {
      onFileChanged: () => {},
      onFileDeleted: () => {},
      onTreeDirty: () => {},
      onProjectStatusChanged: () => {},
    },
    { fileDebounceMs: 500, treeDebounceMs: 500, maxWatchDirs: 0 },
  )
  const base2 = await fs.mkdtemp(path.join(os.tmpdir(), "moc-watch-zero-"))
  try {
    await zeroWatcher.syncProjects([{ projectDir: base2, status: "missing_docs" }], [])
    assert.equal(zeroWatcher.isPollingFallback(base2), true)
    await zeroWatcher.syncProjects([], [])
  } finally {
    zeroWatcher.close()
    await fs.rm(base2, { recursive: true, force: true })
  }

  // Dropping a project while file/tree debounce timers are active cancels them cleanly.
  const base3 = await fs.mkdtemp(path.join(os.tmpdir(), "moc-watch-cancel-"))
  await fs.mkdir(path.join(base3, "docs"), { recursive: true })
  let firedAfterUnwatch = false
  const cancelWatcher = new DocsWatcher(
    {
      onFileChanged: () => {
        firedAfterUnwatch = true
      },
      onFileDeleted: () => {},
      onTreeDirty: () => {
        firedAfterUnwatch = true
      },
      onProjectStatusChanged: () => {},
    },
    { fileDebounceMs: 200, treeDebounceMs: 200, graceMs: 20 },
  )
  try {
    await cancelWatcher.syncProjects([{ projectDir: base3, status: "ready" }], [])
    await fs.writeFile(path.join(base3, "docs", "x.md"), "# x\n")
    await new Promise((r) => setTimeout(r, 30))
    await cancelWatcher.syncProjects([], [])
    await new Promise((r) => setTimeout(r, 260))
    assert.equal(firedAfterUnwatch, false)
  } finally {
    cancelWatcher.close()
    await fs.rm(base3, { recursive: true, force: true })
  }
})
