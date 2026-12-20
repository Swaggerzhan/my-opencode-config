import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { tokenizeDocument } from "../src/docs/renderer"
import { SearchIndex } from "../src/docs/search"
import {
  buildPrunedTree,
  decodePathSegments,
  encodeRelPath,
  extractQuickTitle,
  findDirNodeByRelPath,
  findNearestExistingDir,
  findNeighbors,
  isDocExt,
  isHtmlExt,
  isMarkdownExt,
  matchesIgnore,
  matchGlob,
  readConsistentFile,
  splitSafeRelPath,
  verifyPathNoSymlink,
} from "../src/docs/tree"

test("glob matching, extension helpers, and path segment encoding/decoding", () => {
  assert.equal(matchGlob(".git", ".*"), true)
  assert.equal(matchGlob("foo.tmp", "*.tmp"), true)
  assert.equal(matchGlob("a_b.md", "a?b.md"), true)
  assert.equal(matchGlob("abbbbc", "a*b*c"), true)
  assert.equal(matchGlob("abbbbd", "a*b*c"), false)
  assert.equal(matchGlob("file.md", "node_modules"), false)
  assert.equal(matchesIgnore("swap.swp", [".*", "*.swp"]), true)
  assert.equal(matchesIgnore("readme.md", [".*", "*.swp"]), false)

  assert.equal(isMarkdownExt(".MD"), true)
  assert.equal(isMarkdownExt(".mdx"), true)
  assert.equal(isHtmlExt(".HTM"), true)
  assert.equal(isDocExt(".html"), true)
  assert.equal(isDocExt(".png"), false)

  assert.deepEqual(decodePathSegments(""), [])
  assert.deepEqual(decodePathSegments("dir1/%E4%B8%AD%E6%96%87/a%20b.md"), ["dir1", "中文", "a b.md"])
  assert.equal(decodePathSegments("%E0%A4%A"), null)
  assert.equal(decodePathSegments("dir/../secret"), null)
  assert.equal(decodePathSegments("./a.md"), null)
  assert.equal(decodePathSegments("a%5Cb.md"), null)
  assert.equal(decodePathSegments("a%00b.md"), null)
  assert.equal(decodePathSegments("a%2Fb.md"), null)

  assert.equal(encodeRelPath(""), "")
  assert.equal(encodeRelPath("dir1/中文 路径/a.md"), "dir1/%E4%B8%AD%E6%96%87%20%E8%B7%AF%E5%BE%84/a.md")

  assert.deepEqual(splitSafeRelPath(""), [])
  assert.deepEqual(splitSafeRelPath("dir1/100%coverage.md"), ["dir1", "100%coverage.md"])
  assert.deepEqual(splitSafeRelPath("/a//b/"), ["a", "b"])
  assert.equal(splitSafeRelPath("dir/../secret.md"), null)
  assert.equal(splitSafeRelPath("./a.md"), null)
  assert.equal(splitSafeRelPath("a\\b.md"), null)
  assert.equal(splitSafeRelPath("a\0b.md"), null)
})

test("verifyPathNoSymlink rejects symlinks at every level, ignored names, and traversal", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "moc-tree-sec-"))
  try {
    const project = path.join(base, "proj")
    const docs = path.join(project, "docs")
    const outside = path.join(base, "secret.md")
    await fs.mkdir(path.join(docs, "sub"), { recursive: true })
    await fs.writeFile(path.join(docs, "sub", "ok.md"), "# OK\n")
    await fs.writeFile(path.join(docs, ".hidden.md"), "# Hidden\n")
    await fs.writeFile(outside, "top secret")

    await fs.symlink(outside, path.join(docs, "link.md"))
    await fs.symlink(base, path.join(docs, "linkdir"))
    const symProject = path.join(base, "sym-proj")
    await fs.symlink(project, symProject)

    const symDocsProj = path.join(base, "sym-docs-proj")
    await fs.mkdir(symDocsProj)
    await fs.symlink(docs, path.join(symDocsProj, "docs"))

    const ignore = [".*", "*.tmp"]
    const ok = await verifyPathNoSymlink(project, ["sub", "ok.md"], ignore)
    assert.ok(ok && ok.isFile && ok.ext === ".md")

    const rootDir = await verifyPathNoSymlink(project, [], ignore)
    assert.ok(rootDir && rootDir.isDir)

    assert.equal(await verifyPathNoSymlink(path.join(base, "nope"), [], ignore), null)
    assert.equal(await verifyPathNoSymlink(outside, [], ignore), null)
    assert.equal(await verifyPathNoSymlink(symProject, [], ignore), null)
    assert.equal(await verifyPathNoSymlink(symDocsProj, ["sub", "ok.md"], ignore), null)
    assert.equal(await verifyPathNoSymlink(project, ["link.md"], ignore), null)
    assert.equal(await verifyPathNoSymlink(project, ["linkdir", "secret.md"], ignore), null)
    assert.equal(await verifyPathNoSymlink(project, [".hidden.md"], ignore), null)
    assert.equal(await verifyPathNoSymlink(project, ["sub", "..", "ok.md"], ignore), null)
    assert.equal(await verifyPathNoSymlink(project, ["sub", "ok.md", "extra"], ignore), null)

    assert.equal(await findNearestExistingDir(project, ["sub", "deleted", "x.md"], ignore), "sub")
    assert.equal(await findNearestExistingDir(project, ["gone", "x.md"], ignore), "")
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test("readConsistentFile validates metadata stability, rejects symlinks/EFBIG, and flags moving files uncacheable", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "moc-snap-"))
  try {
    const file = path.join(base, "doc.md")
    const link = path.join(base, "link.md")
    await fs.writeFile(file, "hello world")
    await fs.symlink(file, link)

    const snap = await readConsistentFile(file, 1024)
    assert.equal(snap.cacheable, true)
    assert.equal(snap.raw.toString("utf8"), "hello world")

    await assert.rejects(() => readConsistentFile(link, 1024), { code: "ENOENT" })
    await assert.rejects(() => readConsistentFile(file, 4), { code: "EFBIG" })

    // Simulate continuous writes during readConsistentFile -> retries and eventually returns cacheable: false or valid snap.
    let n = 0
    const writer = setInterval(() => {
      n++
      void fs.writeFile(file, `chunk-${n}-${"x".repeat(n * 3)}`).catch(() => {})
    }, 5)
    try {
      const snap2 = await readConsistentFile(file, 1024 * 1024, { retryDelayMs: 15, maxAttempts: 2 })
      assert.ok(snap2.raw.byteLength > 0)
    } finally {
      clearInterval(writer)
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test("extractQuickTitle and buildPrunedTree support deep nesting, chain compaction, pruning, and natural sorting", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "moc-tree-build-"))
  try {
    const docs = path.join(base, "docs")
    await fs.mkdir(path.join(docs, "dir1", "dir2", "dir3"), { recursive: true })
    await fs.mkdir(path.join(docs, "empty-dir", "only-code"), { recursive: true })
    await fs.mkdir(path.join(docs, "node_modules", "pkg"), { recursive: true })

    await fs.writeFile(path.join(docs, "empty-dir", "only-code", "main.rs"), "fn main() {}")
    await fs.writeFile(path.join(docs, "node_modules", "pkg", "ignored.md"), "# Ignored")
    await fs.writeFile(
      path.join(docs, "dir1", "dir2", "dir3", "ch10.md"),
      "---\ntitle: \"Chapter Ten\"\n---\n# Ignored H1\n",
    )
    await fs.writeFile(
      path.join(docs, "dir1", "dir2", "dir3", "ch2.md"),
      "```bash\n# not a heading\n```\n# Chapter Two\n",
    )
    await fs.writeFile(
      path.join(docs, "dir1", "dir2", "dir3", "report.html"),
      "<!doctype html><html><head><title>HTML Report</title></head><body><h1>Body</h1></body></html>",
    )
    await fs.writeFile(
      path.join(docs, "dir1", "dir2", "dir3", "h1only.htm"),
      "<html><body><h1>Heading Only HTML</h1></body></html>",
    )
    await fs.writeFile(path.join(docs, "dir1", "dir2", "dir3", "plain.md"), "No heading here")
    await fs.writeFile(path.join(docs, "README.md"), "# Project Root\n")
    await fs.symlink(path.join(docs, "README.md"), path.join(docs, "sym.md"))

    assert.equal(await extractQuickTitle(path.join(docs, "missing.md"), "md", "missing.md"), "missing.md")

    const built = await buildPrunedTree(docs, [".*", "node_modules"])
    assert.deepEqual(built.docCount, { md: 4, html: 2 })
    assert.equal(built.root.hasIndexMd, true)
    assert.equal(built.root.indexFile, "README.md")

    // Only 1 compacted subdir ("dir1 / dir2 / dir3") + README.md; empty-dir & node_modules pruned!
    assert.equal(built.root.children.length, 2)
    const compacted = built.root.children[0]!
    assert.equal(compacted.kind, "dir")
    assert.equal(compacted.name, "dir1 / dir2 / dir3")
    assert.equal(compacted.relPath, "dir1/dir2/dir3")
    assert.deepEqual(compacted.segments, ["dir1", "dir2", "dir3"])

    // Natural sort inside dir3: ch2.md before ch10.md
    const fileNames = compacted.children.filter((c) => c.kind === "file").map((c) => c.name)
    assert.ok(fileNames.indexOf("ch2.md") < fileNames.indexOf("ch10.md"))

    const titlesByName = Object.fromEntries(built.files.map((f) => [f.name, f.title]))
    assert.equal(titlesByName["ch10.md"], "Chapter Ten")
    assert.equal(titlesByName["ch2.md"], "Chapter Two")
    assert.equal(titlesByName["report.html"], "HTML Report")
    assert.equal(titlesByName["h1only.htm"], "Heading Only HTML")
    assert.equal(titlesByName["plain.md"], "plain.md")

    // Intermediate compacted segment lookup works (visiting /p/.../docs/dir1/)
    const mid = findDirNodeByRelPath(built.root, "dir1")
    assert.ok(mid)
    assert.equal(mid.relPath, "dir1")
    assert.equal(mid.children.length, 1)
    assert.equal(mid.children[0]!.name, "dir2 / dir3")

    assert.ok(findDirNodeByRelPath(built.root, "dir1/dir2/dir3"))
    assert.equal(findDirNodeByRelPath(built.root, "nope"), null)

    const neighborsMid = findNeighbors(built.files, "dir1/dir2/dir3/ch10.md")
    assert.ok(neighborsMid.prev && neighborsMid.next)
    assert.deepEqual(findNeighbors(built.files, "nonexistent.md"), {})
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test("SearchIndex indexes Chinese/English MD and HTML, ranks accurately, scopes by project, and cleans deletions", () => {
  const idx = new SearchIndex()
  const md1 = tokenizeDocument(
    "---\ntitle: Raft 状态机设计\n---\n# Raft 状态机设计\n## Region 分裂\n处理心跳与共识日志复制。\n",
    "/p1/docs/raft/region.md",
    "md",
  )
  const md2 = tokenizeDocument(
    "# Storage Engine\n## Compaction\nRocksDB compaction details and region metadata.\n",
    "/p2/docs/storage/engine.md",
    "md",
  )
  const html1 = tokenizeDocument(
    "<html><head><title>API Reference</title></head><body><h1>Region API</h1><p>Query endpoints for Raft.</p></body></html>",
    "/p1/docs/build/api.html",
    "html",
  )

  idx.upsert(
    {
      projectDir: "/p1",
      relPath: "raft/region.md",
      format: "md",
      title: md1.title,
      headings: md1.headings,
      plainText: md1.plainText,
      mtimeMs: 1,
      size: 100,
    },
    md1.tokens,
  )
  idx.upsert(
    {
      projectDir: "/p2",
      relPath: "storage/engine.md",
      format: "md",
      title: md2.title,
      headings: md2.headings,
      plainText: md2.plainText,
      mtimeMs: 1,
      size: 100,
    },
    md2.tokens,
  )
  idx.upsert(
    {
      projectDir: "/p1",
      relPath: "build/api.html",
      format: "html",
      title: html1.title,
      headings: html1.headings,
      plainText: html1.plainText,
      mtimeMs: 1,
      size: 100,
    },
    html1.tokens,
  )

  assert.equal(idx.size, 3)
  assert.deepEqual(idx.query("   "), [])

  // Chinese search
  const zhHits = idx.query("状态机")
  assert.equal(zhHits.length, 1)
  assert.equal(zhHits[0]!.relPath, "raft/region.md")
  assert.match(zhHits[0]!.snippetHtml, /<mark>/)

  // Prefix English search + project scoping
  const allReg = idx.query("reg")
  assert.equal(allReg.length, 3)
  const p2Reg = idx.query("reg", "/p2")
  assert.equal(p2Reg.length, 1)
  assert.equal(p2Reg[0]!.projectDir, "/p2")

  // Re-upsert replaces old tokens
  const md1Updated = tokenizeDocument("# New Title\nOnly fresh keyword zzzunique.\n", "/p1/docs/raft/region.md", "md")
  idx.upsert(
    {
      projectDir: "/p1",
      relPath: "raft/region.md",
      format: "md",
      title: md1Updated.title,
      headings: md1Updated.headings,
      plainText: md1Updated.plainText,
      mtimeMs: 2,
      size: 50,
    },
    md1Updated.tokens,
  )
  assert.equal(idx.query("状态机").length, 0)
  assert.equal(idx.query("zzzunique").length, 1)

  // File, prefix, project, and clear removals
  assert.equal(idx.removeFile("/p1", "missing.md"), false)
  assert.equal(idx.removeFile("/p1", "raft/region.md"), true)
  assert.equal(idx.getDoc("/p1", "raft/region.md"), undefined)
  assert.equal(idx.removePrefix("/p1", "build"), 1)
  assert.equal(idx.removeProject("/p2"), 1)
  assert.equal(idx.size, 0)

  idx.upsert(
    {
      projectDir: "/p1",
      relPath: "a.md",
      format: "md",
      title: "A",
      headings: [],
      plainText: "alpha",
      mtimeMs: 1,
      size: 5,
    },
    ["alpha"],
  )
  idx.clear()
  assert.equal(idx.size, 0)
})
