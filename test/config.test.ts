import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { parse, type ParseError } from "jsonc-parser"
import plugin from "../index"
import { initializeConfig, loadConfig, userConfigFile } from "../src/config"
import { globalConfigDir, packageRoot } from "../src/paths"

async function withXdg(fn: () => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "moc-config-"))
  const saved = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = dir
  try {
    await fn()
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = saved
    await fs.rm(dir, { recursive: true, force: true })
  }
}

test("initializeConfig copies both bundled files without resolving secrets", async () => {
  await withXdg(async () => {
    await initializeConfig()
    for (const name of ["cli.json", "my-opencode-config.jsonc"]) {
      assert.equal(
        await fs.readFile(path.join(globalConfigDir(), name), "utf8"),
        await fs.readFile(path.join(packageRoot, name), "utf8"),
      )
    }
    assert.match(await fs.readFile(userConfigFile(), "utf8"), /\{env:MY_OPENCODE_KIMI_KEY\}/)
  })
})

test("OpenCode template reserves 40K tokens for automatic compaction across all models", async () => {
  const errors: ParseError[] = []
  const config = parse(await fs.readFile(path.join(packageRoot, "opencode.jsonc"), "utf8"), errors)
  assert.deepEqual(errors, [])
  assert.deepEqual(config.compaction, { auto: true, buffer: 40000 })
})

test("initializeConfig never overwrites existing files, including malformed content", async () => {
  await withXdg(async () => {
    await fs.mkdir(globalConfigDir(), { recursive: true })
    const files = { "cli.json": "user CLI contents\n", "my-opencode-config.jsonc": "{ broken JSONC\n" }
    for (const [name, contents] of Object.entries(files)) {
      await fs.writeFile(path.join(globalConfigDir(), name), contents)
    }
    await initializeConfig()
    await initializeConfig()
    for (const [name, contents] of Object.entries(files)) {
      assert.equal(await fs.readFile(path.join(globalConfigDir(), name), "utf8"), contents)
    }
  })
})

test("initializeConfig creates only the missing file", async () => {
  for (const existing of ["cli.json", "my-opencode-config.jsonc"]) {
    await withXdg(async () => {
      await fs.mkdir(globalConfigDir(), { recursive: true })
      await fs.writeFile(path.join(globalConfigDir(), existing), "user contents")
      await initializeConfig()
      assert.equal(await fs.readFile(path.join(globalConfigDir(), existing), "utf8"), "user contents")
      const missing = existing === "cli.json" ? "my-opencode-config.jsonc" : "cli.json"
      assert.equal(
        await fs.readFile(path.join(globalConfigDir(), missing), "utf8"),
        await fs.readFile(path.join(packageRoot, missing), "utf8"),
      )
    })
  }
})

test("initializeConfig is safe across concurrent plugin instances", async () => {
  await withXdg(async () => {
    await Promise.all([initializeConfig(), initializeConfig(), initializeConfig()])
    for (const name of ["cli.json", "my-opencode-config.jsonc"]) {
      assert.equal(
        await fs.readFile(path.join(globalConfigDir(), name), "utf8"),
        await fs.readFile(path.join(packageRoot, name), "utf8"),
      )
    }
  })
})

test("initializeConfig leaves existing symlinks and their targets untouched", async () => {
  await withXdg(async () => {
    await fs.mkdir(globalConfigDir(), { recursive: true })
    const target = path.join(globalConfigDir(), "user-cli.json")
    await fs.writeFile(target, "user contents")
    const link = path.join(globalConfigDir(), "cli.json")
    await fs.symlink(target, link)
    await initializeConfig()
    assert.ok((await fs.lstat(link)).isSymbolicLink())
    assert.equal(await fs.readFile(target, "utf8"), "user contents")
  })
})

test("loadConfig merges provider fields and model limits while arrays replace defaults", async () => {
  await withXdg(async () => {
    await fs.mkdir(globalConfigDir(), { recursive: true })
    await fs.writeFile(userConfigFile(), `{
      // Partial overrides need not repeat the provider's models or package.
      "providers": {
        "M-Kimi": {
          "settings": { "baseURL": "https://user.example/v1" },
          "models": { "kimi-k3": { "limit": { "output": 8192 }, "variants": [] } }
        },
        "Custom": { "package": "custom-package", "settings": { "baseURL": "https://custom.example/v1" } }
      },
      "agents": { "main": "Custom/model", "coder": "Kimi/kimi-k3", },
    }`)
    const config = await loadConfig()
    const kimi = config.providers["M-Kimi"]!
    assert.equal(kimi.package, "aisdk:@ai-sdk/anthropic")
    assert.deepEqual(kimi.settings, {
      baseURL: "https://user.example/v1",
      apiKey: "{env:MY_OPENCODE_KIMI_KEY}",
    })
    assert.deepEqual(kimi.models?.["kimi-k3"]?.limit, { context: 1000000, output: 8192 })
    assert.deepEqual(kimi.models?.["kimi-k3"]?.variants, [])
    assert.equal(config.providers.Custom?.package, "custom-package")
    assert.equal(config.agents.main, "Custom/model")
    assert.equal(config.agents.coder, "Kimi/kimi-k3")
    assert.equal(config.agents.scout, "M-Kimi/kimi-k3")
  })
})

test("loadConfig warns and keeps bundled defaults for a non-object document", async () => {
  await withXdg(async () => {
    await fs.mkdir(globalConfigDir(), { recursive: true })
    await fs.writeFile(userConfigFile(), "null")
    const warnings: string[] = []
    const warn = console.warn
    console.warn = (message: unknown) => warnings.push(String(message))
    try {
      const config = await loadConfig()
      assert.equal(config.agents.main, "M-Kimi/kimi-k3#max")
      assert.ok(config.providers["M-Kimi"])
    } finally {
      console.warn = warn
    }
    assert.ok(warnings.some((message) => message.includes("using bundled defaults")))
  })
})

test("plugin setup initializes files before provider registration and cleanup preserves them", async () => {
  await withXdg(async () => {
    let registered = false
    const cleanup = await plugin.setup({
      options: { agents: false, instructions: false, commands: false, tools: false, mcp: false },
      provider: {
        transform: async () => {
          await fs.access(userConfigFile())
          await fs.access(path.join(globalConfigDir(), "cli.json"))
          registered = true
        },
      },
    } as never)
    try {
      assert.ok(registered)
    } finally {
      if (cleanup) await cleanup()
    }
    await fs.access(userConfigFile())
    await fs.access(path.join(globalConfigDir(), "cli.json"))
  })
})
