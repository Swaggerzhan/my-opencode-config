// Bundled defaults plus user overrides. Files are seeded once, never overwritten.

import { constants, promises as fs, watch } from "node:fs"
import path from "node:path"
import { parse as parseJsonc, type ParseError } from "jsonc-parser"
import type { Model, Provider } from "@opencode/plugin"
import { globalConfigDir, packageRoot } from "./paths"

type ModelConfig = Omit<Partial<Model.Info>, "id" | "providerID" | "modelID" | "enabled" | "limit" | "capabilities" | "variants"> & {
  modelID?: string
  disabled?: boolean
  limit?: Partial<Model.Info["limit"]>
  capabilities?: Partial<Model.Info["capabilities"]>
  variants?: Array<Omit<Model.Info["variants"][number], "id"> & { id: string }>
}

export type ProviderConfig = Omit<Partial<Provider.Info>, "id" | "activation"> & {
  models?: Record<string, ModelConfig>
}

export interface PluginConfig {
  agents: Record<string, string>
  providers: Record<string, ProviderConfig>
  docs?: Record<string, unknown>
}

const bundledFile = path.join(packageRoot, "my-opencode-config.jsonc")

export function userConfigFile(): string {
  return path.join(globalConfigDir(), "my-opencode-config.jsonc")
}

export async function initializeConfig(): Promise<void> {
  const target = globalConfigDir()
  await fs.mkdir(target, { recursive: true })
  for (const name of ["cli.json", "my-opencode-config.jsonc"]) {
    try {
      await fs.copyFile(path.join(packageRoot, name), path.join(target, name), constants.COPYFILE_EXCL)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

async function readConfig(file: string): Promise<PluginConfig> {
  const errors: ParseError[] = []
  const parsed: unknown = parseJsonc(await fs.readFile(file, "utf8"), errors, { allowTrailingComma: true })
  if (errors.length > 0) throw new Error(`invalid JSONC (${errors.length} syntax error(s))`)
  if (!isRecord(parsed)) throw new Error("configuration must be an object")
  return {
    agents: Object.fromEntries(
      Object.entries(isRecord(parsed.agents) ? parsed.agents : {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    ),
    providers: (isRecord(parsed.providers) ? parsed.providers : {}) as Record<string, ProviderConfig>,
    docs: isRecord(parsed.docs) ? parsed.docs : undefined,
  }
}

// Object fields merge; explicit arrays and scalar values replace defaults.
function mergeRecords(base: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries({ ...base, ...overrides }).map(([key, value]) => [
      key,
      isRecord(base[key]) && isRecord(value) ? mergeRecords(base[key], value) : value,
    ]),
  )
}

export async function loadConfig(reloading = false): Promise<PluginConfig> {
  let config: PluginConfig = { agents: {}, providers: {} }
  try {
    config = await readConfig(bundledFile)
  } catch (err) {
    if (reloading) throw err
    console.warn(`[my-opencode-config] failed to read bundled configuration: ${err}`)
  }
  const userFile = userConfigFile()
  try {
    const user = await readConfig(userFile)
    return {
      agents: { ...config.agents, ...user.agents },
      providers: mergeRecords(config.providers, user.providers) as Record<string, ProviderConfig>,
      docs: config.docs || user.docs ? mergeRecords(config.docs ?? {}, user.docs ?? {}) : undefined,
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      if (reloading) throw err
      console.warn(`[my-opencode-config] failed to parse ${userFile}, using bundled defaults: ${err}`)
    }
  }
  return config
}

export function watchConfig(onChange: (config: PluginConfig) => Promise<void>): { close(): void } | undefined {
  let timer: NodeJS.Timeout | undefined
  let closed = false
  const refresh = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      void (async () => {
        try {
          const next = await loadConfig(true)
          if (!closed) await onChange(next)
        } catch (err) {
          console.warn(`[my-opencode-config] failed to reload configuration: ${err}`)
        }
      })()
    }, 100)
  }

  const watchers: Array<{ close(): void }> = []
  try {
    watchers.push(watch(globalConfigDir(), (_event, name) => {
      if (name === "my-opencode-config.jsonc") refresh()
    }))
  } catch {}
  try {
    watchers.push(watch(bundledFile, refresh))
  } catch {}
  if (watchers.length === 0) return undefined
  return {
    close: () => {
      closed = true
      clearTimeout(timer)
      for (const watcher of watchers) watcher.close()
    },
  }
}
