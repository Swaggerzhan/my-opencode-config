import { Agent, type Model, type Plugin } from "@opencode/plugin"
import { promises as fs } from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { parse as parseYaml } from "yaml"
import { loadMapping, parseModelRef, watchMapping } from "./mapping"
import { packageRoot } from "./paths"

type Transform = Plugin.Context["agent"]["transform"]
type Editor = Parameters<Parameters<Transform>[0]>[0]

export function parseAgent(id: string, content: string): Agent.Info {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n([\s\S]*)$/.exec(content)
  if (!match || !match[2].trim()) throw new Error("missing frontmatter or system prompt")
  const { description, mode, color, permissions, hidden = false } = parseYaml(match[1])
  return Agent.Info.make({
    ...Agent.Info.default(Agent.ID.make(id)),
    description,
    mode,
    color,
    hidden,
    permissions,
    system: match[2].trim(),
  })
}

async function loadAgents(): Promise<Agent.Info[]> {
  const dir = path.join(packageRoot, "agents")
  const agents: Agent.Info[] = []
  for (const file of (await fs.readdir(dir)).sort()) {
    if (!file.endsWith(".md")) continue
    try {
      agents.push(parseAgent(file.slice(0, -3), await fs.readFile(path.join(dir, file), "utf8")))
    } catch (err) {
      console.warn(`[my-opencode-config] skipping ${file}: ${err}`)
    }
  }
  return agents
}

function resolveModels(mapping: Record<string, string>, previous = new Map<string, Model.Ref>()) {
  const models = new Map<string, Model.Ref>()
  for (const [id, ref] of Object.entries(mapping)) {
    const model = parseModelRef(ref)
    if (!model) console.warn(`[my-opencode-config] invalid model reference for ${id}`)
    const next = model ?? previous.get(id)
    if (next) models.set(id, next)
  }
  return models
}

function hasMain(editor: Editor) {
  const main = editor.get("main")
  return main && !main.hidden && (main.mode === "primary" || main.mode === "all")
}

function registerAgents(editor: Editor, definitions: Agent.Info[], models: Map<string, Model.Ref>) {
  for (const { id, description, mode, color, hidden, permissions, system } of definitions) {
    const existing = editor.get(id)
    // A disabled agent is absent. A user-defined Markdown agent already has
    // a system prompt. The built-in general has a description, but no prompt.
    if (!existing || existing.system || existing.model || existing.hidden) continue
    if (id !== "general" && (existing.description || existing.mode !== "primary")) continue
    editor.update(id, (agent) => {
      agent.description = description
      agent.mode = mode
      agent.color = color
      agent.hidden = hidden
      agent.system = system
      // OpenCode's browser plugin appends its tool and skill guards after
      // config. Keep those last, as they were for file-defined agents.
      const rules = agent.permissions
      const [tool, skill] = rules.slice(-2)
      const browserGuards = tool?.action === "browser" && skill?.action === "skill" && skill.resource === "browser"
      rules.splice(browserGuards ? -2 : rules.length, 0, ...permissions)
      agent.model = models.get(id)
    })
  }

  if (!hasMain(editor)) return
  editor.remove("build")
  editor.remove("plan")
  editor.remove("explore")
}

export async function setupAgents(ctx: Plugin.Context): Promise<() => Promise<void>> {
  const definitions = await loadAgents()
  let models = resolveModels(await loadMapping())
  const apply = (editor: Editor) => registerAgents(editor, definitions, models)

  // OpenCode registers its config transform after plugin setup. Publish usable
  // agents immediately, then reserve just their IDs on subsequent replays so
  // OpenCode can add global permissions before we apply the per-agent rules.
  let configured: Awaited<ReturnType<Transform>> | undefined
  const registration = await ctx.agent.transform((editor) => {
    for (const { id } of definitions) {
      if (!editor.get(id)) editor.update(id, () => {})
    }
    if (!configured) apply(editor)
    // The configured default_agent must take precedence over our default.
    if (hasMain(editor)) editor.default("main")
    const title = editor.get("title")
    if (title) {
      title.steps = 1
      const model = models.get("title")
      if (model) title.model = model
    }
  })

  const controller = new AbortController()
  const afterConfig = async () => {
    for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
      if (controller.signal.aborted) return
      if (event.type !== "agent.updated" || event.location?.directory !== ctx.location.directory) continue
      if (event.location.workspaceID !== ctx.location.workspaceID) continue
      configured = await ctx.agent.transform(apply)
      if (!controller.signal.aborted) await ctx.agent.reload()
      return
    }
  }
  const pending = afterConfig().catch((err) => {
    if (!controller.signal.aborted) console.warn(`[my-opencode-config] failed to apply agent overrides: ${err}`)
  })

  const watcher = watchMapping(async (mapping) => {
    const next = resolveModels(mapping, models)
    if (isDeepStrictEqual(models, next)) return
    models = next
    await ctx.agent.reload()
  })

  return async () => {
    watcher?.close()
    controller.abort()
    await pending
    await Promise.all([registration.dispose(), configured?.dispose()])
  }
}
