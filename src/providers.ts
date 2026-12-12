import { Model, Plugin, Provider } from "@opencode/plugin"
import { loadConfig, watchConfig, type ProviderConfig } from "./config"

type Context = Parameters<NonNullable<Parameters<typeof Plugin.define>[0]["setup"]>>[0]
type Definition = { info: Provider.Info; models: Model.Info[] }

function resolveEnv<T>(value: T, env: NodeJS.ProcessEnv): T {
  if (typeof value === "string") {
    return value.replace(/\{env:([^}]+)\}/g, (_match, name: string) => env[name] ?? "") as T
  }
  if (Array.isArray(value)) return value.map((item) => resolveEnv(item, env)) as T
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveEnv(item, env)])) as T
  }
  return value
}

export function providerDefinitions(
  providers: Record<string, ProviderConfig>,
  env: NodeJS.ProcessEnv = process.env,
): Definition[] {
  const definitions: Definition[] = []
  for (const [key, value] of Object.entries(providers)) {
    try {
      const { models: inventory = {}, ...config } = resolveEnv(value, env)
      const endpoint = config.settings?.baseURL
      if (typeof endpoint !== "string" || !endpoint.trim()) continue
      const providerID = Provider.ID.make(key)
      const info = Provider.Info.make({
        ...Provider.Info.empty(providerID),
        ...config,
        id: providerID,
        activation: "enabled",
        settings: { ...config.settings, baseURL: endpoint.trim() },
      })
      if (!info.package) throw new Error("provider package is required")
      const models = Object.entries(inventory).map(([id, entry]) => {
        const { modelID = id, disabled = false, variants = [], ...overrides } = entry
        const defaults = Model.Info.default(providerID, Model.ID.make(id))
        return Model.Info.make({
          ...defaults,
          ...overrides,
          id: defaults.id,
          providerID,
          modelID: Model.ID.make(modelID),
          enabled: !disabled,
          limit: { ...defaults.limit, ...overrides.limit },
          capabilities: { ...defaults.capabilities, ...overrides.capabilities },
          variants: variants.map((variant) => ({ ...variant, id: Model.VariantID.make(variant.id) })),
        })
      })
      definitions.push({ info, models })
    } catch {
      // Do not log resolved configuration: it can contain credentials.
      console.warn(`[my-opencode-config] invalid provider configuration: ${key}`)
    }
  }
  return definitions
}

export async function setupProviders(ctx: Context): Promise<() => void> {
  let definitions = providerDefinitions((await loadConfig()).providers)
  await ctx.provider.transform((editor) => {
    for (const definition of definitions) editor.add(definition)
  })
  const watcher = watchConfig(async (config) => {
    definitions = providerDefinitions(config.providers)
    await ctx.provider.reload()
  })
  return () => watcher?.close()
}
