import type { Definition } from "@opencode/plugin/tui/plugin"
import { setupDirectorySessionList } from "./src/tui-session-list"
import { setupSkillsSidebar, type TuiRenderRuntime } from "./src/tui-skills-sidebar"

// OpenCode's Bun host resolver intercepts literal bare-specifier imports in the
// plugin's TUI entrypoint so plugins share the host's SolidJS/OpenTUI runtime.
async function loadHostTuiRuntime(): Promise<TuiRenderRuntime | undefined> {
  try {
    const [solid, opentui] = await Promise.all([import("solid-js"), import("@opentui/solid")])
    return { solid, opentui }
  } catch {
    return undefined
  }
}

export default {
  id: "my-opencode-config.tui",
  async setup(ctx) {
    if (ctx.options.sessionList !== false) {
      setupDirectorySessionList(ctx)
    }
    if (ctx.options.skillsSidebar === false || typeof ctx.ui?.slot !== "function") return
    const runtime = await loadHostTuiRuntime()
    if (!runtime) return
    return setupSkillsSidebar(ctx, { runtime })
  },
} satisfies Definition
