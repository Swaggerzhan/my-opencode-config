import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { loadConfig, userConfigFile } from "../src/config"
import { LruCache } from "../src/docs/cache"
import {
  DEFAULT_DOCS_CONFIG,
  diffDocsConfig,
  normalizeProjectDir,
  parseDocsConfig,
} from "../src/docs/config"
import { globalConfigDir } from "../src/paths"

test("parseDocsConfig returns bundled defaults when omitted and validates all fields", () => {
  const def = parseDocsConfig(undefined)
  assert.deepEqual(def, DEFAULT_DOCS_CONFIG)

  const parsed = parseDocsConfig({
    enabled: true,
    host: " 0.0.0.0 ",
    port: 9001,
    title: " My Docs ",
    workers: 4,
    mode: "exclude",
    include: ["/project/ofs/", "/project/ofs", "/project/ask/./"],
    exclude: ["/tmp/ignore"],
    ignore: [".*", "", "*.bak"],
    maxFileBytes: 2048,
  })
  assert.equal(parsed.enabled, true)
  assert.equal(parsed.host, "0.0.0.0")
  assert.equal(parsed.port, 9001)
  assert.equal(parsed.title, "My Docs")
  assert.equal(parsed.workers, 4)
  assert.equal(parsed.mode, "exclude")
  assert.deepEqual(parsed.include, ["/project/ofs", "/project/ask"])
  assert.deepEqual(parsed.exclude, ["/tmp/ignore"])
  assert.deepEqual(parsed.ignore, [".*", "*.bak"])
  assert.equal(parsed.maxFileBytes, 2048)

  assert.equal(normalizeProjectDir("/"), "/")
  assert.throws(() => normalizeProjectDir("   "), /non-empty/)
  assert.throws(() => normalizeProjectDir("relative/path"), /must be absolute/)

  assert.throws(() => parseDocsConfig({ enabled: "yes" }), /docs\.enabled/)
  assert.throws(() => parseDocsConfig({ host: "  " }), /docs\.host/)
  assert.throws(() => parseDocsConfig({ port: -1 }), /docs\.port/)
  assert.throws(() => parseDocsConfig({ port: 70000 }), /docs\.port/)
  assert.throws(() => parseDocsConfig({ port: 80.5 }), /docs\.port/)
  assert.throws(() => parseDocsConfig({ title: "" }), /docs\.title/)
  assert.throws(() => parseDocsConfig({ workers: 0 }), /docs\.workers/)
  assert.throws(() => parseDocsConfig({ workers: 9 }), /docs\.workers/)
  assert.throws(() => parseDocsConfig({ workers: 1.5 }), /docs\.workers/)
  assert.throws(() => parseDocsConfig({ mode: "auto" }), /docs\.mode/)
  assert.throws(() => parseDocsConfig({ include: "not-array" }), /docs\.include/)
  assert.throws(() => parseDocsConfig({ include: [123] }), /docs\.include/)
  assert.throws(() => parseDocsConfig({ exclude: [null] }), /docs\.exclude/)
  assert.throws(() => parseDocsConfig({ ignore: ".*" }), /docs\.ignore/)
  assert.throws(() => parseDocsConfig({ maxFileBytes: 512 }), /docs\.maxFileBytes/)
  assert.throws(() => parseDocsConfig({ maxFileBytes: 200 * 1024 * 1024 }), /docs\.maxFileBytes/)
})

test("diffDocsConfig classifies start, shutdown, rebind, update, resize, and noop transitions", () => {
  const off = parseDocsConfig({ enabled: false })
  const on = parseDocsConfig({ enabled: true, host: "127.0.0.1", port: 8000, workers: 2, include: ["/a"] })

  assert.deepEqual(diffDocsConfig(null, off), ["noop"])
  assert.deepEqual(diffDocsConfig(off, off), ["noop"])
  assert.deepEqual(diffDocsConfig(null, on), ["start"])
  assert.deepEqual(diffDocsConfig(off, on), ["start"])
  assert.deepEqual(diffDocsConfig(on, off), ["shutdown"])
  assert.deepEqual(diffDocsConfig(on, { ...on }), ["noop"])

  assert.deepEqual(diffDocsConfig(on, { ...on, include: ["/a", "/b"] }), ["update"])
  assert.deepEqual(diffDocsConfig(on, { ...on, title: "New" }), ["update"])
  assert.deepEqual(diffDocsConfig(on, { ...on, mode: "exclude" }), ["update"])
  assert.deepEqual(diffDocsConfig(on, { ...on, maxFileBytes: 4096 }), ["update"])
  assert.deepEqual(diffDocsConfig(on, { ...on, exclude: ["/x"] }), ["update"])
  assert.deepEqual(diffDocsConfig(on, { ...on, ignore: [".*"] }), ["update"])

  assert.deepEqual(diffDocsConfig(on, { ...on, workers: 4 }), ["resize"])
  assert.deepEqual(diffDocsConfig(on, { ...on, port: 8001 }), ["rebind"])
  assert.deepEqual(diffDocsConfig(on, { ...on, host: "0.0.0.0", workers: 3, include: ["/b"] }), ["rebind", "resize"])
  assert.deepEqual(diffDocsConfig(on, { ...on, include: ["/b"], workers: 3 }), ["update", "resize"])
})

test("loadConfig merges bundled docs defaults with partial user docs overrides", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "moc-docs-cfg-"))
  const saved = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = dir
  try {
    await fs.mkdir(globalConfigDir(), { recursive: true })
    await fs.writeFile(
      userConfigFile(),
      `{ "docs": { "enabled": true, "include": ["/project/ofs"] } }`,
    )
    const cfg = await loadConfig()
    const docs = parseDocsConfig(cfg.docs)
    assert.equal(docs.enabled, true)
    assert.equal(docs.port, 8000)
    assert.equal(docs.workers, 2)
    assert.deepEqual(docs.include, ["/project/ofs"])
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = saved
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("LruCache enforces entry/byte caps, promotes MRU, skips oversized, and deletes by prefix", () => {
  const cache = new LruCache<string>({ maxEntries: 2, maxBytes: 20 })
  assert.equal(cache.get("missing"), undefined)

  cache.set("a\0v1", "one", 8)
  cache.set("b\0v1", "two", 8)
  assert.equal(cache.size, 2)
  assert.equal(cache.totalBytes, 16)

  // Touch "a" so "b" becomes LRU, then insert "c" -> evicts "b".
  assert.equal(cache.get("a\0v1"), "one")
  cache.set("c\0v1", "three", 8)
  assert.equal(cache.get("b\0v1"), undefined)
  assert.equal(cache.get("a\0v1"), "one")
  assert.equal(cache.get("c\0v1"), "three")

  // Overwriting existing key updates byte count.
  cache.set("a\0v1", "updated", 12)
  assert.equal(cache.totalBytes, 20)

  // Oversized single entry (> maxBytes) is ignored without evicting cache.
  cache.set("huge", "xxx", 25)
  assert.equal(cache.get("huge"), undefined)
  assert.equal(cache.size, 2)

  // Byte-cap eviction when adding an entry that fits maxEntries but exceeds maxBytes.
  cache.set("d\0v1", "four", 14)
  assert.equal(cache.size, 1)
  assert.equal(cache.totalBytes, 14)

  // Prefix deletion & clear.
  cache.set("d\0v2", "five", 4)
  assert.equal(cache.deleteByPrefix("d\0"), 2)
  assert.equal(cache.size, 0)
  assert.equal(cache.totalBytes, 0)

  cache.set("x", "val", 5)
  cache.clear()
  assert.equal(cache.size, 0)
  assert.equal(cache.totalBytes, 0)
})
