import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { providerDefinitions, setupProviders } from "../src/providers"
import { loadConfig, userConfigFile, type ProviderConfig } from "../src/config"
import { parseModelRef } from "../src/mapping"
import { globalConfigDir } from "../src/paths"

const KIMI: ProviderConfig = {
  name: "M-Kimi",
  package: "aisdk:@ai-sdk/anthropic",
  settings: { baseURL: "{env:TEST_ENDPOINT}", apiKey: "{env:TEST_KEY}" },
  models: {
    "kimi-k3": {
      name: "Kimi K3",
      limit: { context: 1000000, output: 1048576 },
      settings: { effort: "max" },
      variants: [{ id: "max", settings: { effort: "max" } }],
    },
  },
}

test("providerDefinitions skips missing, empty, and whitespace-only endpoints", () => {
  for (const env of [{}, { TEST_ENDPOINT: "" }, { TEST_ENDPOINT: " \t\n" }]) {
    assert.deepEqual(providerDefinitions({ "M-Kimi": KIMI }, env), [])
  }
  assert.deepEqual(providerDefinitions({ Missing: { package: "custom-package", models: {} } }, {}), [])
})

test("providerDefinitions registers only endpoint-enabled providers with complete model metadata", () => {
  const definitions = providerDefinitions({ "M-Kimi": KIMI, Missing: { ...KIMI, settings: { baseURL: "" } } }, {
    TEST_ENDPOINT: " https://kimi.example/v1 ",
    TEST_KEY: "test-key",
  })
  assert.equal(definitions.length, 1)
  const { info, models } = definitions[0]!
  assert.equal(info.id, "M-Kimi")
  assert.equal(info.name, "M-Kimi")
  assert.equal(info.activation, "enabled")
  assert.equal(info.package, "aisdk:@ai-sdk/anthropic")
  assert.deepEqual(info.settings, { baseURL: "https://kimi.example/v1", apiKey: "test-key" })
  const model = models[0]!
  assert.equal(model.id, "kimi-k3")
  assert.equal(model.modelID, "kimi-k3")
  assert.equal(model.providerID, "M-Kimi")
  assert.equal(model.enabled, true)
  assert.deepEqual(model.limit, { context: 1000000, output: 1048576 })
  assert.deepEqual(model.settings, { effort: "max" })
  assert.deepEqual(model.variants, [{ id: "max", settings: { effort: "max" } }])
})

test("providerDefinitions accepts arbitrary IDs and endpoint-only activation without an API key", () => {
  const [{ info }] = providerDefinitions({ Custom: { ...KIMI, name: "Custom" } }, { TEST_ENDPOINT: "https://custom.example/v1" })
  assert.equal(info!.id, "Custom")
  assert.equal(info!.name, "Custom")
  assert.equal(info!.settings?.apiKey, "")
})

test("providerDefinitions resolves nested environment values and preserves aliases and disabled models", () => {
  const definitions = providerDefinitions({
    Custom: {
      package: "custom-package",
      settings: { baseURL: "https://custom.example/v1", nested: { values: ["{env:TEST_KEY}", 42, false] } },
      headers: { Authorization: "Bearer {env:TEST_KEY}" },
      body: { metadata: { tenant: "{env:TEST_TENANT}" } },
      models: {
        alias: {
          modelID: "upstream/model",
          disabled: true,
          capabilities: { tools: false },
          limit: { output: 1000 },
          variants: [{ id: "custom", headers: { "x-key": "{env:TEST_KEY}" } }],
        },
      },
    },
  }, { TEST_KEY: "test-key", TEST_TENANT: "test-tenant" })
  const { info, models } = definitions[0]!
  assert.deepEqual(info.settings?.nested, { values: ["test-key", 42, false] })
  assert.deepEqual(info.headers, { Authorization: "Bearer test-key" })
  assert.deepEqual(info.body, { metadata: { tenant: "test-tenant" } })
  const model = models[0]!
  assert.equal(model.id, "alias")
  assert.equal(model.modelID, "upstream/model")
  assert.equal(model.enabled, false)
  assert.deepEqual(model.capabilities, { tools: false, input: ["text", "image"], output: ["text"] })
  assert.deepEqual(model.limit, { context: 200000, output: 1000 })
  assert.deepEqual(model.variants, [{ id: "custom", headers: { "x-key": "test-key" } }])
})

test("invalid provider configurations do not block valid providers or disclose credentials", () => {
  const warnings: string[] = []
  const warn = console.warn
  console.warn = (message: unknown) => warnings.push(String(message))
  try {
    const definitions = providerDefinitions({
      Bad: { ...KIMI, models: { broken: { capabilities: { tools: "not-a-boolean" as never } } } },
      NoPackage: { settings: { baseURL: "https://example.test/v1", apiKey: "never-log-this" } },
      "M-Kimi": KIMI,
    }, { TEST_ENDPOINT: "https://kimi.example/v1", TEST_KEY: "never-log-this" })
    assert.deepEqual(definitions.map(({ info }) => info.id), ["M-Kimi"])
  } finally {
    console.warn = warn
  }
  assert.equal(warnings.length, 2)
  assert.ok(warnings.every((message) => !message.includes("never-log-this")))
})

async function withXdg(fn: () => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "moc-providers-"))
  const saved = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = dir
  try {
    await fs.mkdir(globalConfigDir(), { recursive: true })
    await fn()
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = saved
    await fs.rm(dir, { recursive: true, force: true })
  }
}

test("every bundled agent model and variant is defined by the bundled providers", async () => {
  await withXdg(async () => {
    const config = await loadConfig()
    const definitions = providerDefinitions(config.providers, {
      MY_OPENCODE_KIMI_ENDPOINT: "https://kimi.example/v1",
      MY_OPENCODE_DEEPSEEK_ENDPOINT: "https://deepseek.example/v1",
      MY_OPENCODE_OPENAI_ENDPOINT: "https://openai.example/v1",
      MY_OPENCODE_XAI_ENDPOINT: "https://xai.example/v1",
    })
    assert.equal(definitions.length, 4)
    for (const [agent, ref] of Object.entries(config.agents)) {
      const parsed = parseModelRef(ref)!
      const definition = definitions.find(({ info }) => info.id === parsed.providerID)
      const model = definition?.models.find((item) => item.id === parsed.id)
      assert.ok(model?.enabled, `${agent}: ${ref} is available`)
      if (parsed.variant) assert.ok(model.variants.some((variant) => variant.id === parsed.variant), `${agent}: variant exists`)
    }
  })
})

test("bundled OpenAI models are limited to the three GPT-6 models with 500K context", async () => {
  await withXdg(async () => {
    const config = await loadConfig()
    const definitions = providerDefinitions(config.providers, { MY_OPENCODE_OPENAI_ENDPOINT: "https://openai.example/v1" })
    const openai = definitions.find(({ info }) => info.id === "M-OpenAI")!
    assert.deepEqual(openai.models.map((model) => model.id).sort(), ["gpt-6-astra", "gpt-6-sol", "gpt-6.1-sol"])
    for (const model of openai.models) {
      assert.deepEqual(model.limit, { context: 500000, output: 128000 })
    }
  })
})

test("all bundled models expose three thinking levels using their provider's option", async () => {
  await withXdg(async () => {
    const config = await loadConfig()
    const definitions = providerDefinitions(config.providers, {
      MY_OPENCODE_KIMI_ENDPOINT: "https://kimi.example/v1",
      MY_OPENCODE_DEEPSEEK_ENDPOINT: "https://deepseek.example/v1",
      MY_OPENCODE_OPENAI_ENDPOINT: "https://openai.example/v1",
      MY_OPENCODE_XAI_ENDPOINT: "https://xai.example/v1",
    })
    assert.equal(definitions.flatMap(({ models }) => models).length, 7)
    for (const { info, models } of definitions) {
      const levels = info.id === "M-Kimi" ? ["medium", "high", "max"] : ["medium", "xhigh", "max"]
      const option = info.id === "M-Kimi" ? "effort" : "reasoningEffort"
      for (const model of models) {
        assert.deepEqual(model.variants, levels.map((id) => ({ id, settings: { [option]: id } })))
      }
    }
  })
})

test("setupProviders reloads changed and removed sources without replacing unrelated providers", async () => {
  await withXdg(async () => {
    const custom = (endpoint: string) => ({ providers: { Custom: { ...KIMI, name: "Custom", settings: { baseURL: endpoint } } } })
    await fs.writeFile(userConfigFile(), JSON.stringify(custom("https://first.example/v1")))
    type Definition = ReturnType<typeof providerDefinitions>[number]
    type Editor = { add: (definition: Definition) => void }
    let transform: ((editor: Editor) => void) | undefined
    let current = new Map<string, Definition | string>()
    const userProvider = "user-owned Kimi from opencode.jsonc"
    let onReload: (() => void) | undefined
    const replay = () => {
      current = new Map([["Kimi", userProvider]])
      transform?.({ add: (definition) => current.set(definition.info.id, definition) })
    }
    const waitForReload = () => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("provider reload timed out")), 5000)
      onReload = () => {
        clearTimeout(timer)
        onReload = undefined
        resolve()
      }
    })
    const cleanup = await setupProviders({
      provider: {
        transform: async (callback: (editor: Editor) => void) => {
          transform = callback
          replay()
        },
        reload: async () => {
          replay()
          onReload?.()
        },
      },
    } as never)
    try {
      assert.equal((current.get("Custom") as Definition).info.settings?.baseURL, "https://first.example/v1")
      let reloaded = waitForReload()
      await fs.writeFile(userConfigFile(), JSON.stringify(custom("https://second.example/v1")))
      await reloaded
      assert.equal((current.get("Custom") as Definition).info.settings?.baseURL, "https://second.example/v1")
      assert.equal(current.get("Kimi"), userProvider)

      reloaded = waitForReload()
      await fs.writeFile(userConfigFile(), "{}")
      await reloaded
      assert.equal(current.has("Custom"), false)
      assert.equal(current.get("Kimi"), userProvider)
    } finally {
      cleanup()
    }
  })
})
