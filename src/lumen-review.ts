// Native OpenCode tools for posting, listing, and deleting inline AI review
// comments against a local Lumen callback server attached to the session via
// `session.metadata.lumen.url`. Tool visibility is controlled purely by
// OpenCode native permissions (allowed only in agents/review.md; denied
// everywhere else).

import { Plugin } from "@opencode/plugin"

type Context = Parameters<NonNullable<Parameters<typeof Plugin.define>[0]["setup"]>>[0]

export const LUMEN_TOOLS = [
  "lumen_add_comment",
  "lumen_list_comments",
  "lumen_delete_comment",
] as const

const VALID_SEVERITIES = new Set(["error", "warning", "suggestion", "note"])
const REQUEST_TIMEOUT_MS = 10_000

const NO_LUMEN_MESSAGE =
  "No Lumen review server is attached to this session; report findings in chat instead."
const UNREACHABLE_MESSAGE =
  "Lumen review server is unreachable or closed; stop posting inline comments and finish your summary."

type LumenEndpoint = {
  readonly url: string
}

type LumenCommentItem = {
  id: string | null
  source: string
  author: string
  severity?: string | null
  path: string
  side: string
  line: number
  body: string
}

// Strictly accept plain loopback HTTP origins without credentials, path,
// query, or fragment. Returns normalized origin (no trailing slash).
export function parseLoopbackHttpOrigin(raw: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== "http:") return null
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "[::1]") return null
  if (parsed.username !== "" || parsed.password !== "") return null
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") return null
  return parsed.origin
}

function formatCommentList(comments: LumenCommentItem[]): string {
  if (comments.length === 0) return "No comments yet."
  return comments
    .map((c) => {
      const idPart = c.id ? ` ${c.id}` : ""
      const sevPart = c.severity ? ` | ${c.severity}` : ""
      const author = c.source === "ai" ? c.author : `@${c.author}`
      return `[${c.source}${idPart}${sevPart}] ${c.path} (${c.side} L${c.line}) by ${author}: ${c.body}`
    })
    .join("\n")
}

export async function setupLumenReview(ctx: Context): Promise<() => Promise<void>> {
  const endpoints = new Map<string, LumenEndpoint>()

  async function resolveEndpoint(sessionID: string): Promise<LumenEndpoint | null> {
    const cached = endpoints.get(sessionID)
    if (cached) return cached

    const session = await ctx.session.get({ sessionID })
    const lumen = (session?.metadata as { lumen?: { url?: unknown } } | undefined)?.lumen
    const rawUrl = lumen?.url
    if (typeof rawUrl !== "string" || !rawUrl) return null

    const origin = parseLoopbackHttpOrigin(rawUrl)
    if (!origin) {
      throw new Error("invalid non-loopback Lumen callback URL")
    }
    const endpoint: LumenEndpoint = { url: origin }
    endpoints.set(sessionID, endpoint)
    return endpoint
  }

  async function callLumen(
    sessionID: string,
    signal: AbortSignal | undefined,
    method: "GET" | "POST" | "DELETE",
    reqPath: string,
    body?: unknown,
  ): Promise<{ ok: true; response: Response } | { ok: false; content: string }> {
    let endpoint: LumenEndpoint | null
    try {
      endpoint = await resolveEndpoint(sessionID)
    } catch (err) {
      return {
        ok: false,
        content: `Lumen callback error: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
    if (!endpoint) {
      return { ok: false, content: NO_LUMEN_MESSAGE }
    }

    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout

    try {
      const response = await fetch(`${endpoint.url}${reqPath}`, {
        method,
        headers: body !== undefined ? { "content-type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: "error",
        signal: combinedSignal,
      })
      return { ok: true, response }
    } catch {
      endpoints.delete(sessionID)
      return { ok: false, content: UNREACHABLE_MESSAGE }
    }
  }

  const registration = await ctx.tool.transform((editor) => {
    editor.add({
      name: "lumen_add_comment",
      options: { codemode: false },
      description:
        "Post a single inline AI review comment to the attached Lumen iCode review. All arguments are scalars.",
      input: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Repository-relative file path from the review diff (e.g. src/cache.rs)",
          },
          side: {
            type: "string",
            enum: ["new", "old"],
            description: 'Diff side: "new" for added/modified lines, "old" for deleted lines',
          },
          line: {
            type: "integer",
            minimum: 1,
            description: "1-based line number on the specified side",
          },
          body: {
            type: "string",
            description: "Concise, actionable Markdown explanation of the finding",
          },
          severity: {
            type: "string",
            enum: ["error", "warning", "suggestion", "note"],
            description: "Optional finding severity: error, warning, suggestion, or note",
          },
        },
        required: ["path", "side", "line", "body"],
        additionalProperties: false,
      },
      async execute(raw: unknown, context) {
        const input = raw as {
          path?: string
          side?: string
          line?: number
          body?: string
          severity?: string
        }
        if (typeof input.path !== "string" || !input.path.trim()) {
          return { content: 'Invalid input: "path" must be a non-empty string.' }
        }
        if (input.side !== "new" && input.side !== "old") {
          return { content: 'Invalid input: "side" must be "new" or "old".' }
        }
        if (typeof input.line !== "number" || !Number.isInteger(input.line) || input.line < 1) {
          return { content: 'Invalid input: "line" must be a positive integer.' }
        }
        if (typeof input.body !== "string" || !input.body.trim()) {
          return { content: 'Invalid input: "body" must be a non-empty string.' }
        }
        if (input.severity !== undefined && !VALID_SEVERITIES.has(input.severity)) {
          return {
            content:
              'Invalid input: "severity" must be one of "error", "warning", "suggestion", "note".',
          }
        }

        const payload: Record<string, unknown> = {
          path: input.path,
          side: input.side,
          line: input.line,
          body: input.body,
        }
        if (input.severity !== undefined) payload.severity = input.severity

        const result = await callLumen(
          context.sessionID,
          context.signal,
          "POST",
          "/v1/comments",
          payload,
        )
        if (!result.ok) return { content: result.content }

        const text = await result.response.text()
        if (result.response.status === 201) {
          try {
            const created = JSON.parse(text) as {
              id: string
              path: string
              side: string
              line: number
            }
            return {
              content: `Added inline comment ${created.id} at ${created.path} (${created.side} L${created.line}).`,
            }
          } catch {
            return { content: "Added inline comment." }
          }
        }
        return {
          content: `Failed to add comment (HTTP ${result.response.status}): ${text}`,
        }
      },
    })

    editor.add({
      name: "lumen_list_comments",
      options: { codemode: false },
      description:
        "List existing human and AI inline comments in the attached Lumen iCode review (optionally filtered by file path).",
      input: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Optional repository-relative file path to filter comments",
          },
        },
        additionalProperties: false,
      },
      async execute(raw: unknown, context) {
        const input = (raw ?? {}) as { path?: string }
        const query =
          typeof input.path === "string" && input.path.trim()
            ? `?path=${encodeURIComponent(input.path.trim())}`
            : ""
        const result = await callLumen(
          context.sessionID,
          context.signal,
          "GET",
          `/v1/comments${query}`,
        )
        if (!result.ok) return { content: result.content }

        const text = await result.response.text()
        if (!result.response.ok) {
          return {
            content: `Failed to list comments (HTTP ${result.response.status}): ${text}`,
          }
        }
        try {
          const parsed = JSON.parse(text) as { comments?: LumenCommentItem[] }
          return { content: formatCommentList(parsed.comments ?? []) }
        } catch {
          return { content: text }
        }
      },
    })

    editor.add({
      name: "lumen_delete_comment",
      options: { codemode: false },
      description:
        "Delete an inline AI comment previously posted with lumen_add_comment (cannot delete human comments).",
      input: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description: 'AI comment ID returned by lumen_add_comment (e.g. "ai_1")',
          },
        },
        required: ["id"],
        additionalProperties: false,
      },
      async execute(raw: unknown, context) {
        const input = raw as { id?: string }
        const id = typeof input.id === "string" ? input.id.trim() : ""
        if (!id) {
          return { content: 'Invalid input: "id" must be a non-empty string.' }
        }

        const result = await callLumen(
          context.sessionID,
          context.signal,
          "DELETE",
          `/v1/comments/${encodeURIComponent(id)}`,
        )
        if (!result.ok) return { content: result.content }

        if (result.response.status === 204) {
          return { content: `Deleted AI comment ${id}.` }
        }
        const text = await result.response.text()
        return {
          content: `Failed to delete comment (HTTP ${result.response.status}): ${text}`,
        }
      },
    })
  })

  return async () => {
    endpoints.clear()
    await registration?.dispose()
  }
}
