// Loader for the agent→model mapping file (my-opencode-config.jsonc).
//
// Resolution: entries from ~/.config/opencode/my-opencode-config.jsonc override
// the bundled defaults in the repository root per agent; agents not mentioned
// in the user file keep the bundled default. watchMapping fires on changes to
// either file (debounced).

import { Model } from "@opencode/plugin"
import { loadConfig, userConfigFile, watchConfig } from "./config"

export function userMappingFile(): string {
  return userConfigFile()
}

export function parseModelRef(ref: string): Model.Ref | null {
  try {
    return Model.Ref.parse(ref)
  } catch {
    return null
  }
}

export async function loadMapping(): Promise<Record<string, string>> {
  return (await loadConfig()).agents
}

// Watches the user mapping file (including later creation) and the bundled
// file; fires the callback with the re-resolved mapping.
export function watchMapping(
  onChange: (mapping: Record<string, string>) => Promise<void>,
): { close(): void } | undefined {
  return watchConfig(async (config) => onChange(config.agents))
}
