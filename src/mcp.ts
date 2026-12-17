// Registers the bundled remote Tavily MCP server in direct-tool mode.
// Requires TAVILY_API_KEY in the OpenCode server environment; never silently
// skips when unset so missing configuration fails visibly. Existing user
// configuration for "tavily" is preserved. Disable via plugin options
// `{ "mcp": false }` or `{ "mcp": { "tavily": false } }`.

import { Plugin } from "@opencode/plugin"

type Context = Parameters<NonNullable<Parameters<typeof Plugin.define>[0]["setup"]>>[0]

export async function setupMcp(ctx: Context): Promise<void> {
  const options = ctx.options.mcp
  if (options === false) return
  if (typeof options === "object" && options !== null && (options as Record<string, unknown>).tavily === false) return

  await ctx.mcp.transform((editor) => {
    if (editor.get("tavily")) return
    const key = (process.env.TAVILY_API_KEY ?? "").trim()
    editor.set("tavily", {
      type: "remote",
      url: `https://mcp.tavily.com/mcp/?tavilyApiKey=${encodeURIComponent(key)}`,
      codemode: false,
      oauth: false,
    })
  })
}
