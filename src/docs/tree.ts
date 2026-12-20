import { createHash } from "node:crypto"
import { promises as fs, type Dirent, type Stats } from "node:fs"
import path from "node:path"

export type TreeNode = DirNode | FileNode

export interface DirNode {
  kind: "dir"
  name: string
  relPath: string
  segments: string[]
  hasIndexMd: boolean
  indexFile?: string
  children: TreeNode[]
}

export interface FileNode {
  kind: "file"
  format: "md" | "html"
  name: string
  title: string
  relPath: string
  mtimeMs: number
  size: number
}

export interface TreeBuildResult {
  root: DirNode
  docCount: { md: number; html: number }
  files: FileNode[]
  treeHash: string
}

export interface VerifiedPath {
  absPath: string
  stat: Stats
  isDir: boolean
  isFile: boolean
  ext: string
}

export interface ConsistentFileSnapshot {
  raw: Buffer
  stat: Stats
  cacheable: boolean
}

export const DOC_EXTENSIONS = new Set([".md", ".mdx", ".html", ".htm"])

export const RAW_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".mdx": "text/markdown; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".map": "application/json; charset=utf-8",
}

export function isMarkdownExt(ext: string): boolean {
  const lower = ext.toLowerCase()
  return lower === ".md" || lower === ".mdx"
}

export function isHtmlExt(ext: string): boolean {
  const lower = ext.toLowerCase()
  return lower === ".html" || lower === ".htm"
}

export function isDocExt(ext: string): boolean {
  return DOC_EXTENSIONS.has(ext.toLowerCase())
}

// Glob matching with * and ? (linear DP, immune to ReDoS).
export function matchGlob(name: string, pattern: string): boolean {
  let ni = 0
  let pi = 0
  let star = -1
  let match = 0
  while (ni < name.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === name[ni])) {
      ni++
      pi++
    } else if (pi < pattern.length && pattern[pi] === "*") {
      star = pi++
      match = ni
    } else if (star !== -1) {
      pi = star + 1
      ni = ++match
    } else {
      return false
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++
  return pi === pattern.length
}

export function matchesIgnore(name: string, patterns: string[]): boolean {
  return patterns.some((pattern) => matchGlob(name, pattern))
}

export function decodePathSegments(rawRel: string): string[] | null {
  if (!rawRel) return []
  const parts = rawRel.split("/")
  const out: string[] = []
  for (const part of parts) {
    if (part === "") continue
    let decoded: string
    try {
      decoded = decodeURIComponent(part)
    } catch {
      return null
    }
    if (!decoded || decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
      return null
    }
    out.push(decoded)
  }
  return out
}

// Splits an already URL-decoded relative path (e.g. from URLSearchParams) without double-decoding `%`.
export function splitSafeRelPath(relPath: string): string[] | null {
  if (!relPath) return []
  const out: string[] = []
  for (const seg of relPath.split("/")) {
    if (seg === "") continue
    if (seg === "." || seg === ".." || seg.includes("\\") || seg.includes("\0")) {
      return null
    }
    out.push(seg)
  }
  return out
}

export function encodeRelPath(relPath: string): string {
  if (!relPath) return ""
  return relPath
    .split("/")
    .filter((s) => s.length > 0)
    .map((s) => encodeURIComponent(s))
    .join("/")
}

export async function verifyPathNoSymlink(
  projectDir: string,
  relSegments: string[],
  ignorePatterns: string[],
): Promise<VerifiedPath | null> {
  let st: Stats
  try {
    st = await fs.lstat(projectDir)
  } catch {
    return null
  }
  if (!st.isDirectory() || st.isSymbolicLink()) return null

  let cur = projectDir
  const chain = ["docs", ...relSegments]
  for (let i = 0; i < chain.length; i++) {
    const seg = chain[i]!
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) {
      return null
    }
    if (i > 0 && matchesIgnore(seg, ignorePatterns)) return null
    cur = path.join(cur, seg)
    try {
      st = await fs.lstat(cur)
    } catch {
      return null
    }
    if (st.isSymbolicLink()) return null
    if (i < chain.length - 1 && !st.isDirectory()) return null
  }

  return {
    absPath: cur,
    stat: st,
    isDir: st.isDirectory(),
    isFile: st.isFile(),
    ext: st.isFile() ? path.extname(cur).toLowerCase() : "",
  }
}

export async function findNearestExistingDir(
  projectDir: string,
  relSegments: string[],
  ignorePatterns: string[],
): Promise<string> {
  for (let len = relSegments.length - 1; len >= 0; len--) {
    const candidate = relSegments.slice(0, len)
    const verified = await verifyPathNoSymlink(projectDir, candidate, ignorePatterns)
    if (verified && verified.isDir) return candidate.join("/")
  }
  return ""
}

function sameFileMeta(a: Stats, b: Stats): boolean {
  return a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size
}

export async function readConsistentFile(
  absPath: string,
  maxFileBytes: number,
  options?: { retryDelayMs?: number; maxAttempts?: number },
): Promise<ConsistentFileSnapshot> {
  const retryDelayMs = options?.retryDelayMs ?? 80
  const maxAttempts = options?.maxAttempts ?? 3
  let lastRaw: Buffer = Buffer.alloc(0)
  let lastStat: Stats | undefined

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const st1 = await fs.lstat(absPath)
    if (st1.isSymbolicLink() || !st1.isFile()) {
      const err = new Error("Not a regular file") as NodeJS.ErrnoException
      err.code = "ENOENT"
      throw err
    }
    if (st1.size > maxFileBytes) {
      const err = new Error(`File exceeds limit (${st1.size} > ${maxFileBytes})`) as NodeJS.ErrnoException
      err.code = "EFBIG"
      throw err
    }

    const raw = await fs.readFile(absPath)
    if (raw.byteLength > maxFileBytes) {
      const err = new Error(`File exceeds limit (${raw.byteLength} > ${maxFileBytes})`) as NodeJS.ErrnoException
      err.code = "EFBIG"
      throw err
    }

    const st2 = await fs.lstat(absPath)
    lastRaw = raw
    lastStat = st2
    if (!st2.isSymbolicLink() && sameFileMeta(st1, st2) && raw.byteLength === st2.size) {
      return { raw, stat: st2, cacheable: true }
    }
    if (attempt < maxAttempts && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt))
    }
  }

  return { raw: lastRaw, stat: lastStat!, cacheable: false }
}

export async function extractQuickTitle(absPath: string, format: "md" | "html", fallbackName: string): Promise<string> {
  let handle: fs.FileHandle | undefined
  try {
    handle = await fs.open(absPath, "r")
    const buf = Buffer.alloc(4096)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    const head = buf.subarray(0, bytesRead).toString("utf8")
    if (format === "md") {
      // Check YAML frontmatter title first.
      const fmMatch = head.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
      let body = head
      if (fmMatch) {
        const titleLine = fmMatch[1]!.match(/^\s*title\s*:\s*(.+)$/m)
        if (titleLine) {
          const cleaned = titleLine[1]!.trim().replace(/^["']|["']$/g, "").trim()
          if (cleaned) return cleaned
        }
        body = head.slice(fmMatch[0].length)
      }
      // Check first H1 heading outside fenced code blocks.
      let inFence = false
      for (const line of body.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
          inFence = !inFence
          continue
        }
        if (inFence) continue
        const h1 = line.match(/^#\s+(.+?)\s*#*\s*$/)
        if (h1 && h1[1]!.trim()) return h1[1]!.trim()
      }
      return fallbackName
    }

    const titleTag = head.match(/<title[^>]*>([^<]+)<\/title>/i)
    if (titleTag && titleTag[1]!.trim()) return titleTag[1]!.trim()
    const h1Tag = head.match(/<h1[^>]*>([^<]+)<\/h1>/i)
    if (h1Tag && h1Tag[1]!.trim()) return h1Tag[1]!.trim()
    return fallbackName
  } catch {
    return fallbackName
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

function compareNatural(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" })
}

export async function buildPrunedTree(
  docsRoot: string,
  ignorePatterns: string[],
  maxDepth = 16,
): Promise<TreeBuildResult> {
  const docCount = { md: 0, html: 0 }
  const allFiles: FileNode[] = []

  async function walk(relDir: string, depth: number): Promise<DirNode | null> {
    if (depth > maxDepth) return null
    const absDir = relDir ? path.join(docsRoot, relDir) : docsRoot
    let entries: Dirent[]
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true })
    } catch {
      return null
    }

    const dirs: DirNode[] = []
    const files: FileNode[] = []
    let indexFile: string | undefined

    for (const entry of entries) {
      if (entry.isSymbolicLink() || matchesIgnore(entry.name, ignorePatterns)) continue
      const childRel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        const sub = await walk(childRel, depth + 1)
        if (sub) dirs.push(sub)
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase()
        if (!isDocExt(ext)) continue
        const absFile = path.join(absDir, entry.name)
        let st: Stats
        try {
          st = await fs.lstat(absFile)
          if (st.isSymbolicLink() || !st.isFile()) continue
        } catch {
          continue
        }
        const format: "md" | "html" = isMarkdownExt(ext) ? "md" : "html"
        if (format === "md") docCount.md++
        else docCount.html++

        const lower = entry.name.toLowerCase()
        if (lower === "readme.md" || (!indexFile && lower === "index.md")) {
          indexFile = childRel
        }

        const title = await extractQuickTitle(absFile, format, entry.name)
        const fileNode: FileNode = {
          kind: "file",
          format,
          name: entry.name,
          title,
          relPath: childRel,
          mtimeMs: st.mtimeMs,
          size: st.size,
        }
        files.push(fileNode)
      }
    }

    if (relDir !== "" && dirs.length === 0 && files.length === 0) return null

    dirs.sort((a, b) => compareNatural(a.name, b.name))
    files.sort((a, b) => compareNatural(a.name, b.name))

    // Compact single-child directory chains (e.g. dir1 / dir2) below root.
    if (relDir !== "" && files.length === 0 && dirs.length === 1) {
      const only = dirs[0]!
      const ownName = path.posix.basename(relDir)
      return {
        kind: "dir",
        name: `${ownName} / ${only.name}`,
        relPath: only.relPath,
        segments: only.relPath.split("/"),
        hasIndexMd: only.hasIndexMd,
        indexFile: only.indexFile,
        children: only.children,
      }
    }

    const segments = relDir ? relDir.split("/") : []
    return {
      kind: "dir",
      name: segments.length > 0 ? segments[segments.length - 1]! : "docs",
      relPath: relDir,
      segments,
      hasIndexMd: Boolean(indexFile),
      indexFile,
      children: [...dirs, ...files],
    }
  }

  const root = (await walk("", 0)) ?? {
    kind: "dir",
    name: "docs",
    relPath: "",
    segments: [],
    hasIndexMd: false,
    children: [],
  }

  // Collect ordered flat file list matching tree traversal order for prev/next navigation.
  const collectFiles = (node: DirNode) => {
    for (const child of node.children) {
      if (child.kind === "file") allFiles.push(child)
      else collectFiles(child)
    }
  }
  collectFiles(root)

  const hash = createHash("sha1")
  for (const file of allFiles) {
    hash.update(`${file.relPath}\0${file.title}\0${file.mtimeMs}\0${file.size}\n`)
  }
  const treeHash = hash.digest("hex").slice(0, 12)

  return { root, docCount, files: allFiles, treeHash }
}

export function findDirNodeByRelPath(root: DirNode, relPath: string): DirNode | null {
  if (root.relPath === relPath) return root
  for (const child of root.children) {
    if (child.kind !== "dir") continue
    if (child.relPath === relPath) return child
    // Handle visiting an intermediate segment of a compacted directory chain (e.g. "dir1" inside "dir1/dir2").
    if (relPath && child.relPath.startsWith(`${relPath}/`)) {
      const prefixSegs = relPath.split("/")
      const remaining = child.relPath.slice(relPath.length + 1)
      const nextChild: DirNode = {
        ...child,
        name: remaining.split("/").join(" / "),
        segments: remaining.split("/"),
      }
      return {
        kind: "dir",
        name: prefixSegs[prefixSegs.length - 1]!,
        relPath,
        segments: prefixSegs,
        hasIndexMd: false,
        children: [nextChild],
      }
    }
    const found = findDirNodeByRelPath(child, relPath)
    if (found) return found
  }
  return null
}

export function findNeighbors(
  files: FileNode[],
  relPath: string,
): { prev?: FileNode; next?: FileNode } {
  const idx = files.findIndex((f) => f.relPath === relPath)
  if (idx === -1) return {}
  return {
    prev: idx > 0 ? files[idx - 1] : undefined,
    next: idx < files.length - 1 ? files[idx + 1] : undefined,
  }
}
