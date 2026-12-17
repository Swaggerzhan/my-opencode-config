import assert from "node:assert/strict"
import test from "node:test"
import { setupMcp } from "../src/mcp"

async function setup(options?: unknown, initial: Record<string, unknown> = {}) {
  const servers: Record<string, unknown> = { ...initial }
  let transformed = false
  const ctx = {
    options: options ?? {},
    mcp: {
      transform: async (
        fn: (editor: { get: (name: string) => unknown; set: (name: string, def: never) => void }) => void,
      ) => {
        transformed = true
        fn({
          get: (name) => servers[name],
          set: (name, def) => {
            servers[name] = def
          },
        })
      },
    },
  }
  await setupMcp(ctx as never)
  return { servers, transformed }
}

test("tavily registers as a direct-mode remote server when TAVILY_API_KEY is set", async () => {
  const saved = process.env.TAVILY_API_KEY
  process.env.TAVILY_API_KEY = "test-key"
  try {
    const { servers } = await setup()
    assert.deepEqual(servers, {
      tavily: {
        type: "remote",
        url: "https://mcp.tavily.com/mcp/?tavilyApiKey=test-key",
        codemode: false,
        oauth: false,
      },
    })
  } finally {
    if (saved === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = saved
  }
})

test("tavily still registers when TAVILY_API_KEY is unset so missing env fails visibly", async () => {
  const saved = process.env.TAVILY_API_KEY
  delete process.env.TAVILY_API_KEY
  try {
    const { servers } = await setup()
    assert.deepEqual(servers, {
      tavily: {
        type: "remote",
        url: "https://mcp.tavily.com/mcp/?tavilyApiKey=",
        codemode: false,
        oauth: false,
      },
    })
  } finally {
    if (saved !== undefined) process.env.TAVILY_API_KEY = saved
  }
})

test("existing user tavily configuration is preserved", async () => {
  const saved = process.env.TAVILY_API_KEY
  process.env.TAVILY_API_KEY = "test-key"
  const custom = { type: "remote", url: "https://custom.example/mcp", codemode: true }
  try {
    const { servers } = await setup(undefined, { tavily: custom })
    assert.deepEqual(servers.tavily, custom)
  } finally {
    if (saved === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = saved
  }
})

test("plugin options disable tavily registration", async () => {
  const saved = process.env.TAVILY_API_KEY
  process.env.TAVILY_API_KEY = "test-key"
  try {
    assert.deepEqual(await setup({ mcp: false }), { servers: {}, transformed: false })
    assert.deepEqual(await setup({ mcp: { tavily: false } }), { servers: {}, transformed: false })
  } finally {
    if (saved === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = saved
  }
})
