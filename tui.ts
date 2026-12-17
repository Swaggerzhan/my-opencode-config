import type { Definition } from "@opencode/plugin/tui/plugin"
import { setupDirectorySessionList } from "./src/tui-session-list"

export default {
  id: "my-opencode-config.tui",
  setup(ctx) {
    if (ctx.options.sessionList === false) return
    setupDirectorySessionList(ctx)
  },
} satisfies Definition
