import { escapeHtml, tokenizeText } from "./renderer"

export interface SearchDoc {
  id: number
  projectDir: string
  relPath: string
  format: "md" | "html"
  title: string
  headings: Array<{ id: string; text: string }>
  plainText: string
  mtimeMs: number
  size: number
}

export interface SearchHit {
  projectDir: string
  relPath: string
  format: "md" | "html"
  title: string
  heading?: { id: string; text: string }
  snippetHtml: string
  score: number
}

function docKey(projectDir: string, relPath: string): string {
  return `${projectDir}\0${relPath}`
}

function buildSnippetHtml(text: string, queryTerms: string[], rawQuery: string): string {
  const lower = text.toLowerCase()
  let pos = lower.indexOf(rawQuery.toLowerCase())
  if (pos === -1) {
    for (const term of queryTerms) {
      const idx = lower.indexOf(term)
      if (idx !== -1 && (pos === -1 || idx < pos)) pos = idx
    }
  }
  const start = pos === -1 ? 0 : Math.max(0, pos - 48)
  const end = Math.min(text.length, start + 160)
  const slice = text.slice(start, end)
  const prefix = start > 0 ? "..." : ""
  const suffix = end < text.length ? "..." : ""

  const highlightTerms = Array.from(new Set([rawQuery.trim(), ...queryTerms]))
    .filter((t) => t.length > 0)
    .sort((a, b) => b.length - a.length)

  if (highlightTerms.length === 0) return `${prefix}${escapeHtml(slice)}${suffix}`

  const escapedRegex = highlightTerms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")
  const re = new RegExp(`(${escapedRegex})`, "gi")
  const parts = slice.split(re)
  const highlighted = parts
    .map((part, idx) => (idx % 2 === 1 ? `<mark>${escapeHtml(part)}</mark>` : escapeHtml(part)))
    .join("")
  return `${prefix}${highlighted}${suffix}`
}

export class SearchIndex {
  private nextId = 1
  private docsByKey = new Map<string, SearchDoc>()
  private docsById = new Map<number, SearchDoc>()
  private docTokens = new Map<number, string[]>()
  private inverted = new Map<string, Set<number>>()

  get size(): number {
    return this.docsByKey.size
  }

  getDoc(projectDir: string, relPath: string): SearchDoc | undefined {
    return this.docsByKey.get(docKey(projectDir, relPath))
  }

  upsert(doc: Omit<SearchDoc, "id">, tokens: string[]): void {
    const key = docKey(doc.projectDir, doc.relPath)
    const existing = this.docsByKey.get(key)
    if (existing) this.deleteById(existing.id)

    const id = this.nextId++
    const stored: SearchDoc = { ...doc, id }
    this.docsByKey.set(key, stored)
    this.docsById.set(id, stored)
    this.docTokens.set(id, tokens)

    for (const token of tokens) {
      let posting = this.inverted.get(token)
      if (!posting) {
        posting = new Set<number>()
        this.inverted.set(token, posting)
      }
      posting.add(id)
    }
  }

  removeFile(projectDir: string, relPath: string): boolean {
    const existing = this.docsByKey.get(docKey(projectDir, relPath))
    if (!existing) return false
    this.deleteById(existing.id)
    return true
  }

  removePrefix(projectDir: string, relPrefix: string): number {
    const norm = relPrefix.endsWith("/") ? relPrefix : `${relPrefix}/`
    const ids: number[] = []
    for (const doc of this.docsByKey.values()) {
      if (doc.projectDir === projectDir && (doc.relPath === relPrefix || doc.relPath.startsWith(norm))) {
        ids.push(doc.id)
      }
    }
    for (const id of ids) this.deleteById(id)
    return ids.length
  }

  removeProject(projectDir: string): number {
    const ids: number[] = []
    for (const doc of this.docsByKey.values()) {
      if (doc.projectDir === projectDir) ids.push(doc.id)
    }
    for (const id of ids) this.deleteById(id)
    return ids.length
  }

  clear(): void {
    this.docsByKey.clear()
    this.docsById.clear()
    this.docTokens.clear()
    this.inverted.clear()
  }

  query(rawQuery: string, projectDir?: string, limit = 30): SearchHit[] {
    const trimmed = rawQuery.trim()
    if (!trimmed) return []

    const qLower = trimmed.toLowerCase()
    const terms = tokenizeText(trimmed)
    const candidates = new Map<number, number>()

    if (terms.length > 0) {
      for (const term of terms) {
        const exact = this.inverted.get(term)
        if (exact) {
          for (const id of exact) candidates.set(id, (candidates.get(id) ?? 0) + 1)
        }
        // Prefix scan for partial English word typing (e.g. "reg" -> "region").
        if (term.length >= 2 && /^[a-z0-9_-]+$/.test(term)) {
          for (const [key, posting] of this.inverted) {
            if (key.startsWith(term) && key !== term) {
              for (const id of posting) candidates.set(id, (candidates.get(id) ?? 0) + 0.5)
            }
          }
        }
      }
    }

    const hits: SearchHit[] = []
    for (const [id, tokenHits] of candidates) {
      const doc = this.docsById.get(id)
      if (!doc) continue
      if (projectDir && doc.projectDir !== projectDir) continue

      const titleLower = doc.title.toLowerCase()
      const pathLower = doc.relPath.toLowerCase()
      const bodyLower = doc.plainText.toLowerCase()

      let score = tokenHits * 10
      if (titleLower === qLower) score += 200
      else if (titleLower.includes(qLower)) score += 100
      if (pathLower.includes(qLower)) score += 45

      let matchedHeading: { id: string; text: string } | undefined
      for (const h of doc.headings) {
        const hLower = h.text.toLowerCase()
        if (hLower.includes(qLower) || terms.some((t) => hLower.includes(t))) {
          matchedHeading = h
          score += hLower.includes(qLower) ? 75 : 30
          break
        }
      }

      if (bodyLower.includes(qLower)) score += 40
      const snippetHtml = buildSnippetHtml(doc.plainText || doc.title, terms, trimmed)

      hits.push({
        projectDir: doc.projectDir,
        relPath: doc.relPath,
        format: doc.format,
        title: doc.title,
        heading: matchedHeading,
        snippetHtml,
        score,
      })
    }

    hits.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath))
    return hits.slice(0, limit)
  }

  private deleteById(id: number): void {
    const doc = this.docsById.get(id)
    if (!doc) return
    this.docsById.delete(id)
    this.docsByKey.delete(docKey(doc.projectDir, doc.relPath))
    const tokens = this.docTokens.get(id)
    this.docTokens.delete(id)
    if (tokens) {
      for (const token of tokens) {
        const posting = this.inverted.get(token)
        if (!posting) continue
        posting.delete(id)
        if (posting.size === 0) this.inverted.delete(token)
      }
    }
  }
}
