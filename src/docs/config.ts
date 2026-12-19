import path from "node:path"

export interface DocsConfig {
  enabled: boolean
  host: string
  port: number
  title: string
  workers: number
  mode: "include" | "exclude"
  include: string[]
  exclude: string[]
  ignore: string[]
  maxFileBytes: number
}

export const DEFAULT_DOCS_CONFIG: DocsConfig = {
  enabled: false,
  host: "127.0.0.1",
  port: 8000,
  title: "Docs Center",
  workers: 2,
  mode: "include",
  include: [],
  exclude: [],
  ignore: [".*", "node_modules", "__pycache__", "*.tmp", "*.swp", "*~"],
  maxFileBytes: 5 * 1024 * 1024,
}

export function normalizeProjectDir(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error("docs.include entries must be non-empty paths")
  if (!path.isAbsolute(trimmed)) {
    throw new Error(`docs.include path must be absolute: ${raw}`)
  }
  const resolved = path.resolve(trimmed)
  return resolved.length > 1 && resolved.endsWith("/") ? resolved.slice(0, -1) : resolved
}

function parseStringList(value: unknown, field: string, fallback: string[]): string[] {
  if (value === undefined) return [...fallback]
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`docs.${field} must be an array of strings`)
  }
  return value
}

export function parseDocsConfig(raw: Record<string, unknown> | undefined): DocsConfig {
  if (!raw) return { ...DEFAULT_DOCS_CONFIG, include: [], exclude: [], ignore: [...DEFAULT_DOCS_CONFIG.ignore] }

  const enabled = raw.enabled === undefined ? DEFAULT_DOCS_CONFIG.enabled : raw.enabled
  if (typeof enabled !== "boolean") throw new Error("docs.enabled must be a boolean")

  const host = raw.host === undefined ? DEFAULT_DOCS_CONFIG.host : raw.host
  if (typeof host !== "string" || !host.trim()) throw new Error("docs.host must be a non-empty string")

  const port = raw.port === undefined ? DEFAULT_DOCS_CONFIG.port : raw.port
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("docs.port must be an integer between 0 and 65535")
  }

  const title = raw.title === undefined ? DEFAULT_DOCS_CONFIG.title : raw.title
  if (typeof title !== "string" || !title.trim()) throw new Error("docs.title must be a non-empty string")

  const workers = raw.workers === undefined ? DEFAULT_DOCS_CONFIG.workers : raw.workers
  if (typeof workers !== "number" || !Number.isInteger(workers) || workers < 1 || workers > 8) {
    throw new Error("docs.workers must be an integer between 1 and 8")
  }

  const mode = raw.mode === undefined ? DEFAULT_DOCS_CONFIG.mode : raw.mode
  if (mode !== "include" && mode !== "exclude") {
    throw new Error('docs.mode must be "include" or "exclude"')
  }

  const rawInclude = parseStringList(raw.include, "include", DEFAULT_DOCS_CONFIG.include)
  const seen = new Set<string>()
  const include: string[] = []
  for (const item of rawInclude) {
    const normalized = normalizeProjectDir(item)
    if (!seen.has(normalized)) {
      seen.add(normalized)
      include.push(normalized)
    }
  }

  const exclude = parseStringList(raw.exclude, "exclude", DEFAULT_DOCS_CONFIG.exclude)
  const ignore = parseStringList(raw.ignore, "ignore", DEFAULT_DOCS_CONFIG.ignore).filter((p) => p.length > 0)

  const maxFileBytes = raw.maxFileBytes === undefined ? DEFAULT_DOCS_CONFIG.maxFileBytes : raw.maxFileBytes
  if (typeof maxFileBytes !== "number" || !Number.isInteger(maxFileBytes) || maxFileBytes < 1024 || maxFileBytes > 100 * 1024 * 1024) {
    throw new Error("docs.maxFileBytes must be an integer between 1024 and 104857600")
  }

  return {
    enabled,
    host: host.trim(),
    port,
    title: title.trim(),
    workers,
    mode,
    include,
    exclude,
    ignore,
    maxFileBytes,
  }
}

export type DocsReloadAction = "noop" | "start" | "shutdown" | "rebind" | "resize" | "update"

function sameStringArray(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((val, idx) => val === b[idx])
}

export function diffDocsConfig(prev: DocsConfig | null, next: DocsConfig): DocsReloadAction[] {
  if (!prev || !prev.enabled) {
    return next.enabled ? ["start"] : ["noop"]
  }
  if (!next.enabled) {
    return ["shutdown"]
  }

  const actions: DocsReloadAction[] = []
  const bindChanged = prev.host !== next.host || prev.port !== next.port
  const workersChanged = prev.workers !== next.workers
  const contentChanged =
    prev.title !== next.title ||
    prev.mode !== next.mode ||
    prev.maxFileBytes !== next.maxFileBytes ||
    !sameStringArray(prev.include, next.include) ||
    !sameStringArray(prev.exclude, next.exclude) ||
    !sameStringArray(prev.ignore, next.ignore)

  if (bindChanged) {
    actions.push("rebind")
  } else if (contentChanged) {
    actions.push("update")
  }
  if (workersChanged) {
    actions.push("resize")
  }
  return actions.length > 0 ? actions : ["noop"]
}
