import type { DocsConfig } from "./config"

export interface TocItem {
  level: number
  id: string
  text: string
}

export interface RenderedMarkdown {
  html: string
  toc: TocItem[]
  frontmatter: Record<string, unknown>
  title: string
  hasMermaid: boolean
  hasMath: boolean
  plainText: string
}

export interface TokenizedDocument {
  title: string
  headings: Array<{ id: string; text: string }>
  plainText: string
  tokens: string[]
}

export type ControlRequest =
  | { type: "start"; revision: number; config: DocsConfig }
  | { type: "config.update"; revision: number; config: DocsConfig }
  | { type: "server.rebind"; revision: number; config: DocsConfig }
  | { type: "pool.resize"; revision: number; workers: number }
  | { type: "shutdown"; revision: number }

export type ControlResponse =
  | { type: "ack"; revision: number; bound?: { host: string; port: number } }
  | { type: "error"; revision: number; message: string; keptPrevious: boolean }

export type RenderJob =
  | { id: number; type: "render.md"; absPath: string; source: string; isMdx: boolean }
  | { id: number; type: "tokenize"; absPath: string; format: "md" | "html"; source: string }

export type RenderWorkerMessage =
  | { id: number; ok: true; type: "render.md"; result: RenderedMarkdown }
  | { id: number; ok: true; type: "tokenize"; result: TokenizedDocument }
  | { id: number; ok: false; error: string }

export type LiveEvent =
  | { type: "doc.updated"; projectDir: string; relPath: string; version: string }
  | { type: "doc.deleted"; projectDir: string; relPath: string; nearestDir: string }
  | { type: "tree.updated"; projectDir: string; treeHash: string }
  | { type: "asset.updated"; projectDir: string; relPath: string; version: string }
  | { type: "project.updated"; projectDir: string; status: "ready" | "missing_docs" }

export interface HealthStatus {
  ok: true
  revision: number
  host: string
  port: number
  projects: { total: number; ready: number; missingDocs: number }
  workers: number
  sseClients: number
  watchedDirs: number
  cacheEntries: number
  cacheBytes: number
  indexedDocs: number
  homeHash: string
}
