import assert from "node:assert/strict"
import test from "node:test"
import type {
  AgentInfo,
  LocationRef,
  PermissionRule,
  Project,
  SessionInfo,
  SessionMessageInfo,
  SkillInfo,
} from "@opencode/client"
import type { KeymapLayer } from "@opencode/plugin/tui/context"
import tuiPlugin from "../tui"
import {
  buildSkillsSidebarModel,
  classifySkillScope,
  collectActivatedSkillKeys,
  evaluateSkillAccess,
  layoutSkillItem,
  layoutSkillsHeader,
  matchPermissionPattern,
  resolveActiveAgent,
  resolveLocationAndProjectRoot,
  resolveThemeColors,
  setupSkillsSidebar,
  truncateText,
  type OpenTuiSolidRuntime,
  type SolidRuntime,
  type TuiRenderRuntime,
  visualWidth,
} from "../src/tui-skills-sidebar"

function makeSkill(overrides: Partial<SkillInfo> & { id: string; path: string }): SkillInfo {
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    description: overrides.description ?? "",
    path: overrides.path,
    content: overrides.content ?? "",
    ...(overrides.autoinvoke !== undefined ? { autoinvoke: overrides.autoinvoke } : {}),
  } as SkillInfo
}

function makeAgent(overrides: Partial<AgentInfo> & { id: string }): AgentInfo {
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    mode: overrides.mode ?? "primary",
    hidden: overrides.hidden ?? false,
    request: { settings: {}, headers: {}, body: {} },
    permissions: overrides.permissions ?? [{ action: "*", resource: "*", effect: "allow" }],
  } as AgentInfo
}

function makeSession(overrides: Partial<SessionInfo> & { id: string; directory: string }): SessionInfo {
  const { directory, ...rest } = overrides
  return {
    id: rest.id,
    projectID: rest.projectID ?? "proj_1",
    agent: rest.agent,
    permissions: rest.permissions,
    location: { directory },
    subpath: "",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
  } as SessionInfo
}

interface FakeNode {
  kind: "element" | "text"
  tag?: string
  text?: string
  props: Record<string, unknown>
  children: Array<FakeNode | (() => unknown)>
}

function flattenNodeText(node: unknown): string {
  if (node === null || node === undefined || node === false) return ""
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (typeof node === "function") return flattenNodeText((node as () => unknown)())
  if (Array.isArray(node)) return node.map((item) => flattenNodeText(item)).join("")
  if (typeof node === "object") {
    const n = node as FakeNode
    if (n.kind === "text") return n.text ?? ""
    if (n.kind === "element") {
      const inner = n.children.map((child) => flattenNodeText(child)).join("")
      return n.tag === "text" ? `${inner}\n` : inner
    }
  }
  return ""
}

function collectElements(node: unknown, predicate: (el: FakeNode) => boolean, out: FakeNode[] = []): FakeNode[] {
  if (!node) return out
  if (typeof node === "function") return collectElements((node as () => unknown)(), predicate, out)
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, predicate, out)
    return out
  }
  if (typeof node === "object" && (node as FakeNode).kind === "element") {
    const el = node as FakeNode
    if (predicate(el)) out.push(el)
    for (const child of el.children) collectElements(child, predicate, out)
  }
  return out
}

function createFakeRuntime(): {
  runtime: TuiRenderRuntime
  cleanups: Array<() => void>
  flushEffects: () => void
} {
  const cleanups: Array<() => void> = []
  const effects: Array<() => void> = []

  const Show = (props: { when: unknown; fallback?: unknown; children: unknown }) => () =>
    props.when ? props.children : props.fallback ?? null

  const For = (props: { each: readonly unknown[]; children: (item: unknown) => unknown }) => () =>
    (props.each ?? []).map((item) => props.children(item))

  const solid: SolidRuntime = {
    Show,
    For,
    createMemo: <T,>(fn: () => T) => fn,
    createSignal: <T,>(initial: T) => {
      let value = initial
      const get = () => value
      const set = (next: T | ((prev: T) => T)) => {
        value = typeof next === "function" ? (next as (prev: T) => T)(value) : next
        return value
      }
      return [get, set] as const
    },
    createEffect: (fn) => {
      effects.push(fn)
      fn()
    },
    onCleanup: (fn) => {
      cleanups.push(fn)
    },
  }

  const opentui: OpenTuiSolidRuntime = {
    createElement: (tag): FakeNode => ({ kind: "element", tag, props: {}, children: [] }),
    createTextNode: (text): FakeNode => ({ kind: "text", text, props: {}, children: [] }),
    createComponent: (comp, props) => (comp as (p: Record<string, unknown>) => unknown)(props),
    setProp: (el, name, value) => {
      ;(el as FakeNode).props[name] = value
      return value
    },
    insert: (parent, accessor) => {
      ;(parent as FakeNode).children.push(accessor as FakeNode | (() => unknown))
    },
    insertNode: (parent, node) => {
      ;(parent as FakeNode).children.push(node as FakeNode)
    },
    effect: (fn) => {
      let prev: unknown
      const run = () => {
        prev = fn(prev as never)
      }
      effects.push(run)
      run()
    },
  }

  return {
    runtime: { solid, opentui },
    cleanups,
    flushEffects: () => {
      for (const fn of effects) fn()
    },
  }
}

function createSidebarContextHarness(opts?: {
  session?: SessionInfo
  messages?: SessionMessageInfo[]
  project?: Project
  locationInfoCanonical?: string
  skills?: SkillInfo[] | undefined
  agents?: AgentInfo[] | undefined
  theme?: Record<string, unknown>
  uiAgent?: string | { id: string }
  initialOpen?: boolean
  omitKeymap?: boolean
  omitEventOn?: boolean
}) {
  const defaultLocation: LocationRef = { directory: "/work/repo" }
  let skills = opts && "skills" in opts ? opts.skills : []
  let agents = opts && "agents" in opts ? opts.agents : []
  let messages = opts?.messages ?? []
  let session = opts?.session
  const storeState = { open: opts?.initialOpen ?? false }
  const slots: Array<{ target: string; render: (props: Record<string, unknown>) => unknown; disposed: boolean }> = []
  const layers: Array<() => KeymapLayer> = []
  const handlers = new Map<string, Set<() => void>>()
  let skillSyncs = 0
  let agentSyncs = 0

  const ctx = {
    options: {},
    location: defaultLocation,
    theme: opts?.theme ?? {
      text: {
        base: "#ffffff",
        muted: "#888888",
        faint: "#666666",
        feedback: {
          success: { base: "#22c55e" },
          warning: { base: "#f59e0b" },
        },
      },
    },
    storage: {
      store: <T extends object>(_key: string, init: { initial: T }) => {
        if (opts?.initialOpen === undefined) Object.assign(storeState, init.initial)
        return [
          storeState as unknown as T,
          async (mutate: (draft: T) => void) => {
            mutate(storeState as unknown as T)
          },
        ] as const
      },
    },
    data: {
      ...(opts?.omitEventOn
        ? {}
        : {
            on: (type: string, handler: () => void) => {
              let set = handlers.get(type)
              if (!set) {
                set = new Set()
                handlers.set(type, set)
              }
              set.add(handler)
              return () => {
                set?.delete(handler)
              }
            },
          }),
      session: {
        get: (id: string) => (session && session.id === id ? session : undefined),
        message: {
          list: (_id: string) => messages,
        },
      },
      project: {
        get: (id: string) => (opts?.project && opts.project.id === id ? opts.project : undefined),
      },
      location: {
        default: () => defaultLocation,
        ...(opts?.locationInfoCanonical
          ? { info: () => ({ project: { canonical: opts.locationInfoCanonical } }) }
          : {}),
        skill: {
          list: () => skills,
          sync: async () => {
            skillSyncs += 1
          },
        },
        agent: {
          list: () => agents,
          sync: async () => {
            agentSyncs += 1
          },
        },
      },
    },
    ui: {
      ...(opts?.uiAgent !== undefined ? { agent: { current: () => opts.uiAgent } } : {}),
      slot: (claim: Record<string, unknown>) => {
        const target = String(claim.append ?? claim.prepend ?? claim.replace ?? claim.before ?? claim.after)
        const entry = {
          target,
          render: claim.render as (props: Record<string, unknown>) => unknown,
          disposed: false,
        }
        slots.push(entry)
        return () => {
          entry.disposed = true
        }
      },
    },
    ...(opts?.omitKeymap
      ? {}
      : {
          keymap: {
            layer: (fn: () => KeymapLayer) => {
              layers.push(fn)
            },
          },
        }),
  }

  return {
    ctx,
    storeState,
    slots,
    layers,
    handlers,
    get skillSyncs() {
      return skillSyncs
    },
    get agentSyncs() {
      return agentSyncs
    },
    setSkills(next: SkillInfo[] | undefined) {
      skills = next
    },
    setAgents(next: AgentInfo[] | undefined) {
      agents = next
    },
    setMessages(next: SessionMessageInfo[]) {
      messages = next
    },
    setSession(next: SessionInfo | undefined) {
      session = next
    },
    emit(type: string) {
      for (const h of handlers.get(type) ?? []) h()
    },
  }
}

test("classifySkillScope distinguishes project, global, builtin, and custom paths", () => {
  const ctx = {
    directory: "/work/repo/sub",
    projectRoot: "/work/repo",
    homeDir: "/home/alice",
    xdgConfigHome: "/custom/xdg",
  }
  assert.equal(classifySkillScope("skill://opencode/SKILL.md", ctx), "builtin")
  assert.equal(classifySkillScope("https://example.com/skills/foo/SKILL.md", ctx), "custom")
  assert.equal(classifySkillScope("/work/repo/.opencode/skills/a/SKILL.md", ctx), "project")
  assert.equal(classifySkillScope("/work/repo/sub/.agents/skills/b/SKILL.md", { directory: "/work/repo/sub" }), "project")
  assert.equal(classifySkillScope("C:\\work\\repo\\.claude\\skills\\c\\SKILL.md", { directory: "C:/work/repo/" }), "project")
  assert.equal(classifySkillScope("/custom/xdg/opencode/skills/g1/SKILL.md", ctx), "global")
  assert.equal(classifySkillScope("/home/alice/.config/opencode/skills/g2/SKILL.md", ctx), "global")
  assert.equal(classifySkillScope("/home/alice/.agents/skills/g3/SKILL.md", ctx), "global")
  assert.equal(classifySkillScope("/home/alice/.claude/skill/g4/SKILL.md", ctx), "global")
  // Running inside $HOME itself must still treat ~/.agents/skills as global, not project
  assert.equal(
    classifySkillScope("/root/.agents/skills/commit/SKILL.md", { directory: "/root", projectRoot: "/root", homeDir: "/root" }),
    "global",
  )
  // Remote client fallback when local homeDir differs from server user home
  assert.equal(
    classifySkillScope("/Users/remote/.agents/skills/foo/SKILL.md", { directory: "/srv/app", homeDir: "/home/local" }),
    "global",
  )
  assert.equal(
    classifySkillScope("/root/.claude/skills/foo/SKILL.md", { directory: "/srv/app", homeDir: "/home/local" }),
    "global",
  )
  assert.equal(
    classifySkillScope("/srv/home/.config/opencode/skills/foo/SKILL.md", { directory: "/srv/app", homeDir: "/home/local" }),
    "global",
  )
  assert.equal(
    classifySkillScope("C:\\Users\\dev\\AppData\\Roaming\\opencode\\skills\\foo\\SKILL.md", { directory: "D:/repo" }),
    "global",
  )
  // Unrelated external directory falls back to custom
  assert.equal(classifySkillScope("/opt/team-skills/deploy/SKILL.md", ctx), "custom")
  assert.equal(classifySkillScope("/opt/only-root/SKILL.md", { directory: "/" }), "custom")
})

test("matchPermissionPattern and evaluateSkillAccess apply wildcard and last-rule-wins semantics", () => {
  assert.equal(matchPermissionPattern("*", "anything"), true)
  assert.equal(matchPermissionPattern("commit", "commit"), true)
  assert.equal(matchPermissionPattern("commit", "commits"), false)
  assert.equal(matchPermissionPattern("deploy-*", "deploy-prod"), true)
  assert.equal(matchPermissionPattern("skill?", "skill1"), true)
  assert.equal(matchPermissionPattern("foo.bar+baz", "fooXbarbaz"), false)
  assert.equal(matchPermissionPattern("foo.bar+baz", "foo.bar+baz"), true)

  const browser = makeSkill({ id: "browser", name: "Browser", path: "skill://browser/SKILL.md" })
  const commit = makeSkill({ id: "commit", name: "commit", path: "/root/.agents/skills/commit/SKILL.md" })
  const deploy = makeSkill({ id: "deploy-prod", name: "deploy-prod", path: "/work/repo/.opencode/skills/deploy-prod/SKILL.md" })

  // Default unmatched rule is "ask"
  assert.equal(evaluateSkillAccess(commit, []), "ask")

  const rules: PermissionRule[] = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "read", resource: "*", effect: "deny" },
    { action: "skill", resource: "browser", effect: "deny" },
    { action: "skill", resource: "deploy-*", effect: "ask" },
  ]
  assert.equal(evaluateSkillAccess(commit, rules), "allow")
  assert.equal(evaluateSkillAccess(browser, rules), "deny")
  assert.equal(evaluateSkillAccess(deploy, rules), "ask")

  // Explicit match by display name when different from id
  assert.equal(
    evaluateSkillAccess(browser, [{ action: "skill", resource: "Browser", effect: "allow" }]),
    "allow",
  )

  // Scout-style deny-all with selective allow
  const scoutRules: PermissionRule[] = [
    { action: "*", resource: "*", effect: "deny" },
    { action: "skill", resource: "commit", effect: "allow" },
  ]
  assert.equal(evaluateSkillAccess(commit, scoutRules), "allow")
  assert.equal(evaluateSkillAccess(deploy, scoutRules), "deny")
})

test("collectActivatedSkillKeys extracts skill messages, user attachments, and skill tool calls", () => {
  assert.equal(collectActivatedSkillKeys(undefined).size, 0)
  const messages = [
    { type: "skill", skill: "commit", name: "commit" },
    {
      type: "user",
      skills: [{ id: "design-doc", name: "Design Doc" }, "plain-skill", null],
    },
    {
      type: "assistant",
      content: [
        null,
        { type: "text", text: "hi" },
        { type: "tool", name: "read", state: { status: "completed", input: { name: "ignored" } } },
        { type: "tool", name: "skill", state: { status: "streaming", input: "{}" } },
        { type: "tool", name: "skill", state: { status: "running", input: { name: "system-views" } } },
        { type: "tool", name: "skill", state: { status: "completed", input: { skill: "opencode", id: "opencode" } } },
        { type: "tool", name: "skill", state: { status: "completed", input: null } },
      ],
    },
  ] as unknown as SessionMessageInfo[]

  const active = collectActivatedSkillKeys(messages)
  assert.deepEqual([...active].sort(), ["Design Doc", "commit", "design-doc", "opencode", "plain-skill", "system-views"])
})

test("resolveActiveAgent follows uiAgent > session.agent > message history > default > primary fallback", () => {
  const main = makeAgent({ id: "main", mode: "primary" })
  const coder = makeAgent({ id: "coder", mode: "all" })
  const scout = makeAgent({ id: "scout", mode: "subagent" })
  const hidden = makeAgent({ id: "title", mode: "primary", hidden: true })

  assert.equal(resolveActiveAgent({ agents: [main, coder], uiAgentID: "coder" }).agentID, "coder")
  assert.equal(
    resolveActiveAgent({ agents: [main, scout], session: makeSession({ id: "s1", directory: "/w", agent: "scout" }) }).agentID,
    "scout",
  )
  assert.equal(
    resolveActiveAgent({
      agents: [main, coder],
      messages: [
        { type: "assistant", agent: "main" },
        { type: "agent-switched", agent: "coder" },
      ] as unknown as SessionMessageInfo[],
    }).agentID,
    "coder",
  )
  assert.equal(resolveActiveAgent({ agents: [hidden, coder, main], defaultAgentID: "coder" }).agentID, "coder")
  assert.equal(resolveActiveAgent({ agents: [hidden, coder, main] }).agentID, "main")
  assert.equal(resolveActiveAgent({ agents: [hidden, coder] }).agentID, "coder")
  assert.equal(resolveActiveAgent({ agents: [hidden] }).agentID, "title")
  assert.equal(resolveActiveAgent({ agents: [] }).agentID, undefined)
})

test("buildSkillsSidebarModel filters denied skills, groups by scope, and sorts activated first", () => {
  const main = makeAgent({
    id: "main",
    permissions: [
      { action: "*", resource: "*", effect: "allow" },
      { action: "skill", resource: "browser", effect: "deny" },
      { action: "skill", resource: "deploy-prod", effect: "ask" },
    ],
  })
  const scout = makeAgent({
    id: "scout",
    mode: "subagent",
    permissions: [{ action: "*", resource: "*", effect: "deny" }],
  })
  const skills: SkillInfo[] = [
    makeSkill({ id: "z-proj", path: "/work/repo/.opencode/skills/z-proj/SKILL.md" }),
    makeSkill({ id: "a-proj", path: "/work/repo/.opencode/skills/a-proj/SKILL.md" }),
    makeSkill({ id: "z-proj", path: "/work/repo/.opencode/skills/z-proj/SKILL.md" }), // duplicate id ignored
    makeSkill({ id: "commit", path: "/root/.agents/skills/commit/SKILL.md" }),
    makeSkill({ id: "deploy-prod", path: "/root/.agents/skills/deploy-prod/SKILL.md" }),
    makeSkill({ id: "opencode", name: "OpenCode", path: "skill://opencode/SKILL.md" }),
    makeSkill({ id: "browser", name: "Browser", path: "skill://browser/SKILL.md" }),
    makeSkill({ id: "team-ext", name: "", path: "/opt/ext/team-ext/SKILL.md" }),
  ]

  const session = makeSession({
    id: "ses_1",
    directory: "/work/repo",
    agent: "main",
    permissions: [{ action: "skill", resource: "a-proj", effect: "deny" }],
  })
  const messages = [{ type: "skill", skill: "deploy-prod", name: "deploy-prod" }] as unknown as SessionMessageInfo[]

  const model = buildSkillsSidebarModel({
    skills,
    agents: [main, scout],
    session,
    messages,
    scopeCtx: { directory: "/work/repo", projectRoot: "/work/repo", homeDir: "/root" },
  })

  assert.equal(model.agentLabel, "main")
  assert.equal(model.total, 5)
  assert.deepEqual(
    model.groups.map((g) => g.title),
    ["Project", "Global", "Built-in", "Custom"],
  )
  // a-proj denied by session permission; browser denied by agent permission
  assert.deepEqual(model.groups[0].items.map((i) => i.id), ["z-proj"])
  // deploy-prod is activated so sorted before commit
  assert.deepEqual(model.groups[1].items.map((i) => ({ id: i.id, activated: i.activated, access: i.access })), [
    { id: "deploy-prod", activated: true, access: "ask" },
    { id: "commit", activated: false, access: "allow" },
  ])
  assert.equal(model.groups[2].items[0].label, "OpenCode")
  assert.equal(model.groups[3].items[0].label, "team-ext")
  assert.equal(model.collapsedSummary, "1 proj · 2 global · 1 built-in · 1 custom")
  assert.equal(model.compactSummary, "1 proj · 2 glob · 1 sys · 1 ext")

  // Scout sees zero skills
  const scoutModel = buildSkillsSidebarModel({
    skills,
    agents: [main, scout],
    session: makeSession({ id: "ses_2", directory: "/work/repo", agent: "scout" }),
    scopeCtx: { directory: "/work/repo", homeDir: "/root" },
  })
  assert.equal(scoutModel.total, 0)
  assert.deepEqual(scoutModel.groups, [])
})

test("visualWidth, truncateText, layoutSkillsHeader, and layoutSkillItem adapt to narrow widths and wide chars", () => {
  assert.equal(visualWidth("abc"), 3)
  assert.equal(visualWidth("中文a"), 5)
  assert.equal(truncateText("hello", 0), "")
  assert.equal(truncateText("hello", 1), "…")
  assert.equal(truncateText("hello", 5), "hello")
  assert.equal(truncateText("hello world", 6), "hello…")
  assert.equal(truncateText("中文测试名称", 5), "中文…")

  const model = buildSkillsSidebarModel({
    skills: [
      makeSkill({ id: "proj-a", path: "/work/repo/.opencode/skills/proj-a/SKILL.md" }),
      makeSkill({ id: "glob-a", path: "/root/.agents/skills/glob-a/SKILL.md" }),
      makeSkill({ id: "opencode", name: "OpenCode", path: "skill://opencode/SKILL.md" }),
    ],
    agents: [makeAgent({ id: "main" })],
    scopeCtx: { directory: "/work/repo", homeDir: "/root" },
  })

  // Wide collapsed uses full summary
  const wideCollapsed = layoutSkillsHeader(model, false, 50)
  assert.equal(wideCollapsed.left, "▶ Skills (3)")
  assert.equal(wideCollapsed.right, "1 proj · 1 global · 1 built-in")
  assert.equal(visualWidth(wideCollapsed.left + wideCollapsed.gap + wideCollapsed.right), 50)

  // Medium collapsed falls back to compact summary
  const medCollapsed = layoutSkillsHeader(model, false, 38)
  assert.equal(medCollapsed.right, "1 proj · 1 glob · 1 sys")

  // Tight collapsed falls back to [agent]
  const tightCollapsed = layoutSkillsHeader(model, false, 22)
  assert.equal(tightCollapsed.right, "[main]")

  // Ultra tight drops right tag
  const ultraTight = layoutSkillsHeader(model, true, 12)
  assert.equal(ultraTight.right, "")
  assert.equal(visualWidth(ultraTight.left), 12)

  // Expanded shows [main]
  const expanded = layoutSkillsHeader(model, true, 36)
  assert.equal(expanded.left, "▼ Skills (3)")
  assert.equal(expanded.right, "[main]")

  // Item layout: activated, allow, ask (normal & ultra-narrow)
  assert.deepEqual(
    layoutSkillItem({ id: "c", label: "commit", scope: "global", access: "allow", activated: true, path: "" }, 36),
    { glyph: "●", name: "commit", gap: "", suffix: "" },
  )
  assert.deepEqual(
    layoutSkillItem({ id: "c", label: "commit", scope: "global", access: "allow", activated: false, path: "" }, 36),
    { glyph: "○", name: "commit", gap: "", suffix: "" },
  )
  const askRow = layoutSkillItem(
    { id: "d", label: "deploy-prod", scope: "global", access: "ask", activated: false, path: "" },
    36,
  )
  assert.equal(askRow.glyph, "?")
  assert.equal(askRow.suffix, "ask")
  assert.equal(6 + visualWidth(askRow.name) + askRow.gap.length + askRow.suffix.length, 36)

  const narrowAsk = layoutSkillItem(
    { id: "d", label: "deploy-prod", scope: "global", access: "ask", activated: false, path: "" },
    12,
  )
  assert.equal(narrowAsk.suffix, "")
  assert.equal(narrowAsk.name, "deplo…")
})

test("resolveThemeColors handles OpenCode v2.5, v2.0, and empty themes", () => {
  const v25 = resolveThemeColors({
    text: {
      base: "#fff",
      muted: "#aaa",
      faint: "#666",
      feedback: { success: { base: "#0f0" }, warning: { base: "#ff0" } },
    },
  })
  assert.deepEqual(v25, {
    title: "#fff",
    text: "#fff",
    muted: "#aaa",
    faint: "#666",
    activated: "#0f0",
    ask: "#ff0",
  })

  const v20 = resolveThemeColors({
    text: {
      default: "#eee",
      subdued: "#999",
      feedback: { success: { default: "#0a0" }, warning: { default: "#fa0" } },
    },
  })
  assert.deepEqual(v20, {
    title: "#eee",
    text: "#eee",
    muted: "#999",
    faint: "#999",
    activated: "#0a0",
    ask: "#fa0",
  })

  const minimal = resolveThemeColors(undefined)
  assert.equal(minimal.title, undefined)
})

test("resolveLocationAndProjectRoot resolves canonical root from project store or location.info", () => {
  const h1 = createSidebarContextHarness({
    session: makeSession({ id: "s1", directory: "/work/repo/sub", projectID: "p1" }),
    project: { id: "p1", canonical: "/work/repo" } as Project,
  })
  assert.deepEqual(resolveLocationAndProjectRoot(h1.ctx as never, "s1"), {
    location: { directory: "/work/repo/sub" },
    directory: "/work/repo/sub",
    projectRoot: "/work/repo",
  })

  const h2 = createSidebarContextHarness({
    locationInfoCanonical: "/work/info-root",
  })
  assert.deepEqual(resolveLocationAndProjectRoot(h2.ctx as never, "missing"), {
    location: { directory: "/work/repo" },
    directory: "/work/repo",
    projectRoot: "/work/info-root",
  })
})

test("setupSkillsSidebar guards missing slot or invalid runtime", () => {
  const fake = createFakeRuntime()
  assert.equal(setupSkillsSidebar({ ui: {} } as never, { runtime: fake.runtime }), undefined)
  assert.equal(
    setupSkillsSidebar(createSidebarContextHarness().ctx as never, { runtime: { solid: {} as never, opentui: {} as never } }),
    undefined,
  )
})

test("setupSkillsSidebar renders collapsed, expands on click/command, syncs events, and cleans up", async () => {
  const fake = createFakeRuntime()
  const main = makeAgent({
    id: "main",
    permissions: [
      { action: "*", resource: "*", effect: "allow" },
      { action: "skill", resource: "browser", effect: "deny" },
      { action: "skill", resource: "deploy", effect: "ask" },
    ],
  })
  const h = createSidebarContextHarness({
    session: makeSession({ id: "ses_1", directory: "/work/repo", agent: "main" }),
    project: { id: "proj_1", canonical: "/work/repo" } as Project,
    skills: undefined,
    agents: undefined,
  })

  const dispose = setupSkillsSidebar(h.ctx as never, {
    runtime: fake.runtime,
    homeDir: "/root",
    xdgConfigHome: "/xdg",
  })
  assert.equal(typeof dispose, "function")
  assert.deepEqual(
    h.slots.map((s) => s.target),
    ["sidebar.content", "app"],
  )

  // Mount app slot to register command palette toggle
  const appSlot = h.slots.find((s) => s.target === "app")!
  assert.equal(appSlot.render({}), null)
  assert.equal(h.layers.length, 1)
  const toggleCmd = h.layers[0]().commands![0]
  assert.equal(toggleCmd.id, "skills.sidebar.toggle")

  // Mount sidebar slot while skills/agents are still loading
  const sidebarSlot = h.slots.find((s) => s.target === "sidebar.content")!
  const root = sidebarSlot.render({ sessionID: "ses_1" }) as FakeNode
  assert.equal(h.skillSyncs, 1)
  assert.equal(h.agentSyncs, 1)

  // Default collapsed
  assert.match(flattenNodeText(root), /▶ Skills \(0\)/)

  // Expand via command palette while skills still undefined -> shows loading
  toggleCmd.run()
  assert.equal(h.storeState.open, true)
  assert.match(flattenNodeText(root), /Loading skills…/)

  // Load skills + agents and emit skill.updated + agent.updated
  h.setAgents([main])
  h.setSkills([
    makeSkill({ id: "local-one", path: "/work/repo/.opencode/skills/local-one/SKILL.md" }),
    makeSkill({ id: "commit", path: "/root/.agents/skills/commit/SKILL.md" }),
    makeSkill({ id: "deploy", path: "/xdg/opencode/skills/deploy/SKILL.md" }),
    makeSkill({ id: "opencode", name: "OpenCode", path: "skill://opencode/SKILL.md" }),
    makeSkill({ id: "browser", name: "Browser", path: "skill://browser/SKILL.md" }),
  ])
  h.setMessages([{ type: "skill", skill: "local-one", name: "local-one" }] as unknown as SessionMessageInfo[])
  h.emit("skill.updated")
  h.emit("agent.updated")
  assert.equal(h.skillSyncs, 3)
  assert.equal(h.agentSyncs, 3)

  // Resize callback updates width
  const onSizeChange = root.props.onSizeChange as (this: { width?: number }) => void
  onSizeChange.call({ width: 42 })
  await new Promise((resolve) => setTimeout(resolve, 0))

  const expandedText = flattenNodeText(root)
  assert.match(expandedText, /▼ Skills \(4\)\s+\[main\]/)
  assert.match(expandedText, /Project \(1\)/)
  assert.match(expandedText, /● local-one/)
  assert.match(expandedText, /Global \(2\)/)
  assert.match(expandedText, /○ commit/)
  assert.match(expandedText, /\? deploy\s+ask/)
  assert.match(expandedText, /Built-in \(1\)/)
  assert.match(expandedText, /○ OpenCode/)
  assert.doesNotMatch(expandedText, /Browser/)

  // Clicking header collapses back to single line (compact summary at width 42)
  const headerText = collectElements(root, (el) => el.tag === "text" && typeof el.props.onMouseDown === "function")[0]
  assert.ok(headerText)
  ;(headerText.props.onMouseDown as () => void)()
  assert.equal(h.storeState.open, false)
  const collapsedCompact = flattenNodeText(root)
  assert.match(collapsedCompact, /▶ Skills \(4\)\s+1 proj · 2 glob · 1 sys/)
  assert.doesNotMatch(collapsedCompact, /Project \(1\)/)

  // Wider sidebar renders full scope labels in collapsed summary
  onSizeChange.call({ width: 46 })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.match(flattenNodeText(root), /▶ Skills \(4\)\s+1 proj · 2 global · 1 built-in/)

  // Empty state when agent denies all skills
  const scout = makeAgent({ id: "scout", mode: "subagent", permissions: [{ action: "*", resource: "*", effect: "deny" }] })
  h.setAgents([scout])
  h.setSession(makeSession({ id: "ses_1", directory: "/work/repo", agent: "scout" }))
  ;(headerText.props.onMouseDown as () => void)()
  assert.match(flattenNodeText(root), /No skills for scout/)

  // Empty state when no agent resolved
  h.setAgents([])
  h.setSession(makeSession({ id: "ses_1", directory: "/work/repo" }))
  h.setMessages([])
  h.setSkills([])
  assert.match(flattenNodeText(root), /No skills available/)

  // Trigger cleanup callbacks & dispose
  for (const fn of fake.cleanups) fn()
  assert.equal(h.handlers.get("skill.updated")?.size ?? 0, 0)
  assert.equal(h.handlers.get("agent.updated")?.size ?? 0, 0)
  dispose!()
  assert.equal(h.slots.every((s) => s.disposed), true)
})

test("setupSkillsSidebar handles ui.agent.current variants and optional keymap/event hooks", () => {
  const fake = createFakeRuntime()
  const hStr = createSidebarContextHarness({
    uiAgent: "coder",
    agents: [makeAgent({ id: "coder", mode: "all" })],
    skills: [makeSkill({ id: "commit", path: "/root/.agents/skills/commit/SKILL.md" })],
    initialOpen: true,
    omitKeymap: true,
    omitEventOn: true,
  })
  const d1 = setupSkillsSidebar(hStr.ctx as never, { runtime: fake.runtime, homeDir: "/root" })
  assert.equal(hStr.slots.length, 1)
  const root1 = hStr.slots[0].render({ sessionID: "s1" })
  assert.match(flattenNodeText(root1), /\[coder\]/)
  d1!()

  const hObj = createSidebarContextHarness({
    uiAgent: { id: "review" },
    agents: [makeAgent({ id: "review" })],
    skills: [],
    initialOpen: true,
  })
  const d2 = setupSkillsSidebar(hObj.ctx as never, { runtime: fake.runtime, homeDir: "/root" })
  const root2 = hObj.slots.find((s) => s.target === "sidebar.content")!.render({ sessionID: "s1" })
  assert.match(flattenNodeText(root2), /No skills for review/)
  d2!()
})

test("tui plugin entry respects options.skillsSidebar = false and handles absent host Solid runtime", async () => {
  const hDisabled = createSidebarContextHarness()
  ;(hDisabled.ctx as { options: Record<string, unknown> }).options = { sessionList: false, skillsSidebar: false }
  const r1 = await tuiPlugin.setup(hDisabled.ctx as never)
  assert.equal(r1, undefined)
  assert.equal(hDisabled.slots.length, 0)

  const hNoSolid = createSidebarContextHarness()
  ;(hNoSolid.ctx as { options: Record<string, unknown> }).options = { sessionList: false }
  const r2 = await tuiPlugin.setup(hNoSolid.ctx as never)
  // Running in Node without OpenCode host Solid runtime resolves gracefully to undefined
  assert.equal(r2, undefined)
})
