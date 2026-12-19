import { Plugin } from "@opencode/plugin"
import { setupAgents } from "./src/agents"
import { setupTools } from "./src/tools"
import { setupLumenReview } from "./src/lumen-review"
import { setupInstructions } from "./src/instructions"
import { setupMcp } from "./src/mcp"
import { initializeConfig } from "./src/config"
import { setupProviders } from "./src/providers"
import { setupDocs } from "./src/docs"

export default Plugin.define({
  id: "my-opencode-config",
  async setup(ctx) {
    const cleanups: Array<() => void | Promise<void>> = []
    const on = (key: string) => ctx.options[key] !== false

    const cleanup = async () => {
      await Promise.all(cleanups.splice(0).reverse().map(async (dispose) => dispose()))
    }
    try {
      await initializeConfig()
      cleanups.push(await setupProviders(ctx))
      if (on("agents")) cleanups.push(await setupAgents(ctx))
      if (on("instructions")) cleanups.push(await setupInstructions(ctx))
      if (on("tools")) {
        cleanups.push(await setupTools(ctx))
        cleanups.push(await setupLumenReview(ctx))
      }
      if (on("mcp")) await setupMcp(ctx)
      if (on("docs")) cleanups.push(await setupDocs(ctx))
      return cleanup
    } catch (err) {
      await cleanup()
      throw err
    }
  },
})
