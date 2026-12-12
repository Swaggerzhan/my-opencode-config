// Loader for the agent→model mapping file (my-opencode-config.jsonc).
//
// Resolution: entries from ~/.config/opencode/my-opencode-config.jsonc override
// the bundled defaults in the repository root per agent; agents not mentioned
// in the user file keep the bundled default. watchMapping fires on changes to
// either file (debounced).

import { loadConfig, userConfigFile, watchConfig } from "./config"

export function userMappingFile(): string {
  return userConfigFile()
}

export function parseModelRef(ref: string): { providerID: string; id: string; variant?: string } | null {
  const hash = ref.indexOf("#")
  const core = hash === -1 ? ref : ref.slice(0, hash)
  const variant = hash === -1 ? undefined : ref.slice(hash + 1)
  const slash = core.indexOf("/")
  if (slash <= 0 || slash === core.length - 1) return null
  return {
    providerID: core.slice(0, slash),
    id: core.slice(slash + 1),
    ...(variant ? { variant } : {}),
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
