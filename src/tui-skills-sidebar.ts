// Collapsible Skills sidebar section for the OpenCode TUI (`sidebar.content`).
//
// Shows only skills available to the active agent (hiding `deny` rules), grouped
// by origin (`Project`, `Global`, `Built-in`, `Custom`), with live indicator for
// skills already activated in the current session and persisted expand/collapse
// state. Uses OpenCode's host-provided `solid-js` and `@opentui/solid` runtimes
// directly without requiring a JSX build step.

import os from "node:os"
import type {
  AgentInfo,
  LocationRef,
  PermissionRule,
  SessionInfo,
  SessionMessageInfo,
  SkillInfo,
} from "@opencode/client"
import type { Context } from "@opencode/plugin/tui/context"

export type SkillScope = "project" | "global" | "builtin" | "custom"
export type SkillAccess = "allow" | "ask" | "deny"

export interface SkillSidebarItem {
  readonly id: string
  readonly label: string
  readonly scope: SkillScope
  readonly access: "allow" | "ask"
  readonly activated: boolean
  readonly path: string
}

export interface SkillSidebarGroup {
  readonly scope: SkillScope
  readonly title: string
  readonly items: readonly SkillSidebarItem[]
}

export interface SkillsSidebarModel {
  readonly agentID: string | undefined
  readonly agentLabel: string | undefined
  readonly total: number
  readonly groups: readonly SkillSidebarGroup[]
  readonly collapsedSummary: string
  readonly compactSummary: string
}

export interface ScopeContext {
  readonly directory?: string
  readonly projectRoot?: string
  readonly homeDir?: string
  readonly xdgConfigHome?: string
}

export interface SolidRuntime {
  readonly Show: unknown
  readonly For: unknown
  readonly createMemo: <T>(fn: () => T) => () => T
  readonly createSignal: <T>(initial: T) => readonly [() => T, (next: T | ((prev: T) => T)) => T]
  readonly createEffect: (fn: () => void) => void
  readonly onCleanup: (fn: () => void) => void
}

export interface OpenTuiSolidRuntime {
  readonly createElement: (tag: string) => unknown
  readonly createTextNode: (text: string) => unknown
  readonly createComponent: (component: unknown, props: Record<string, unknown>) => unknown
  readonly setProp: (el: unknown, name: string, value: unknown, prev?: unknown) => unknown
  readonly insert: (parent: unknown, accessor: unknown, marker?: unknown) => void
  readonly insertNode: (parent: unknown, node: unknown) => void
  readonly effect: <T>(fn: (prev?: T) => T, initial?: T) => void
}

export interface TuiRenderRuntime {
  readonly solid: SolidRuntime
  readonly opentui: OpenTuiSolidRuntime
}

export const DEFAULT_SIDEBAR_WIDTH = 36
export const SKILLS_SIDEBAR_STORAGE_KEY = "skills-sidebar"

const SCOPE_ORDER: readonly SkillScope[] = ["project", "global", "builtin", "custom"]
const SCOPE_TITLES: Record<SkillScope, string> = {
  project: "Project",
  global: "Global",
  builtin: "Built-in",
  custom: "Custom",
}

const REMOTE_GLOBAL_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.config\/opencode\/skills?\//,
  /(?:^|\/)(?:home|Users)\/[^/]+\/\.(?:agents|claude)\/skills?\//,
  /^\/root\/\.(?:agents|claude)\/skills?\//,
  /(?:^|\/)AppData\/Roaming\/opencode\/skills?\//i,
]

function normalizePosixPath(value: string): string {
  const forward = value.replace(/\\/g, "/").replace(/\/{2,}/g, "/")
  if (forward.length > 1 && forward.endsWith("/")) return forward.slice(0, -1)
  return forward
}

function isWithinDirectory(filePath: string, dirPath: string | undefined): boolean {
  if (!dirPath) return false
  const dir = normalizePosixPath(dirPath)
  if (!dir || dir === "/") return false
  const target = normalizePosixPath(filePath)
  return target === dir || target.startsWith(`${dir}/`)
}

export function classifySkillScope(skillPath: string, scopeCtx: ScopeContext): SkillScope {
  const raw = skillPath.trim()
  if (raw.startsWith("skill://")) return "builtin"
  if (/^https?:\/\//i.test(raw)) return "custom"

  const normalized = normalizePosixPath(raw)
  const home = scopeCtx.homeDir ? normalizePosixPath(scopeCtx.homeDir) : undefined
  const xdgConfig = scopeCtx.xdgConfigHome ? normalizePosixPath(scopeCtx.xdgConfigHome) : undefined
  const projectRoot = scopeCtx.projectRoot ? normalizePosixPath(scopeCtx.projectRoot) : undefined
  const directory = scopeCtx.directory ? normalizePosixPath(scopeCtx.directory) : undefined

  if (projectRoot && projectRoot !== "/" && projectRoot !== home && isWithinDirectory(normalized, projectRoot)) {
    return "project"
  }
  if (directory && directory !== "/" && directory !== home && isWithinDirectory(normalized, directory)) {
    return "project"
  }

  const globalRoots: string[] = []
  if (xdgConfig) {
    globalRoots.push(`${xdgConfig}/opencode/skills`, `${xdgConfig}/opencode/skill`)
  }
  if (home) {
    globalRoots.push(
      `${home}/.config/opencode/skills`,
      `${home}/.config/opencode/skill`,
      `${home}/.agents/skills`,
      `${home}/.agents/skill`,
      `${home}/.claude/skills`,
      `${home}/.claude/skill`,
    )
  }
  if (globalRoots.some((root) => isWithinDirectory(normalized, root))) {
    return "global"
  }

  if (REMOTE_GLOBAL_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return "global"
  }

  return "custom"
}

export function matchPermissionPattern(pattern: string, value: string): boolean {
  if (pattern === "*") return true
  if (!pattern.includes("*") && !pattern.includes("?")) return pattern === value
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  return new RegExp(`^${escaped}$`, "s").test(value)
}

export function evaluateSkillAccess(
  skill: Pick<SkillInfo, "id" | "name">,
  rules: readonly PermissionRule[],
): SkillAccess {
  let effect: SkillAccess = "ask"
  for (const rule of rules) {
    if (!matchPermissionPattern(rule.action, "skill")) continue
    const matched =
      matchPermissionPattern(rule.resource, skill.id) ||
      (skill.name !== skill.id && matchPermissionPattern(rule.resource, skill.name))
    if (matched) {
      effect = rule.effect
    }
  }
  return effect
}

export function collectActivatedSkillKeys(messages: readonly SessionMessageInfo[] | undefined): Set<string> {
  const active = new Set<string>()
  if (!messages) return active
  for (const message of messages) {
    const msg = message as Record<string, unknown>
    if (msg.type === "skill") {
      if (typeof msg.skill === "string" && msg.skill) active.add(msg.skill)
      if (typeof msg.name === "string" && msg.name) active.add(msg.name)
      continue
    }
    if (msg.type === "user" && Array.isArray(msg.skills)) {
      for (const entry of msg.skills) {
        if (typeof entry === "string" && entry) {
          active.add(entry)
        } else if (entry && typeof entry === "object") {
          const item = entry as Record<string, unknown>
          if (typeof item.id === "string" && item.id) active.add(item.id)
          if (typeof item.name === "string" && item.name) active.add(item.name)
        }
      }
      continue
    }
    if (msg.type === "assistant" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!part || typeof part !== "object") continue
        const p = part as Record<string, unknown>
        if (p.type !== "tool" || p.name !== "skill") continue
        const state = p.state as Record<string, unknown> | undefined
        if (!state || (state.status !== "running" && state.status !== "completed")) continue
        const input = state.input as Record<string, unknown> | undefined
        if (!input || typeof input !== "object") continue
        for (const key of ["name", "skill", "id"] as const) {
          const value = input[key]
          if (typeof value === "string" && value) active.add(value)
        }
      }
    }
  }
  return active
}

export function resolveActiveAgent(input: {
  readonly session?: SessionInfo
  readonly messages?: readonly SessionMessageInfo[]
  readonly agents: readonly AgentInfo[]
  readonly uiAgentID?: string
  readonly defaultAgentID?: string
}): { readonly agentID: string | undefined; readonly agent: AgentInfo | undefined } {
  const { session, messages, agents, uiAgentID, defaultAgentID } = input
  const findAgent = (id: string | undefined): AgentInfo | undefined =>
    id ? agents.find((agent) => agent.id === id) : undefined

  if (uiAgentID) {
    return { agentID: uiAgentID, agent: findAgent(uiAgentID) }
  }

  if (session?.agent) {
    return { agentID: session.agent, agent: findAgent(session.agent) }
  }

  if (messages) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i] as Record<string, unknown>
      if ((msg.type === "agent-switched" || msg.type === "assistant") && typeof msg.agent === "string" && msg.agent) {
        return { agentID: msg.agent, agent: findAgent(msg.agent) }
      }
    }
  }

  if (defaultAgentID) {
    const fallback = findAgent(defaultAgentID)
    if (fallback) return { agentID: fallback.id, agent: fallback }
  }

  const visiblePrimary = agents.filter((agent) => !agent.hidden && (agent.mode === "primary" || agent.mode === "all"))
  const main = visiblePrimary.find((agent) => agent.id === "main")
  if (main) return { agentID: main.id, agent: main }
  if (visiblePrimary[0]) return { agentID: visiblePrimary[0].id, agent: visiblePrimary[0] }
  if (agents[0]) return { agentID: agents[0].id, agent: agents[0] }
  return { agentID: undefined, agent: undefined }
}

function buildScopeSummary(counts: Record<SkillScope, number>, compact: boolean): string {
  const labels: Record<SkillScope, string> = compact
    ? { project: "proj", global: "glob", builtin: "sys", custom: "ext" }
    : { project: "proj", global: "global", builtin: "built-in", custom: "custom" }
  const parts: string[] = []
  for (const scope of SCOPE_ORDER) {
    if (counts[scope] > 0) parts.push(`${counts[scope]} ${labels[scope]}`)
  }
  return parts.join(" · ")
}

export function buildSkillsSidebarModel(input: {
  readonly skills: readonly SkillInfo[]
  readonly agents: readonly AgentInfo[]
  readonly session?: SessionInfo
  readonly messages?: readonly SessionMessageInfo[]
  readonly scopeCtx: ScopeContext
  readonly uiAgentID?: string
  readonly defaultAgentID?: string
}): SkillsSidebarModel {
  const { agentID, agent } = resolveActiveAgent({
    session: input.session,
    messages: input.messages,
    agents: input.agents,
    uiAgentID: input.uiAgentID,
    defaultAgentID: input.defaultAgentID,
  })
  const rules: PermissionRule[] = [
    ...(agent?.permissions ?? []),
    ...(input.session?.permissions ?? []),
  ]
  const activatedKeys = collectActivatedSkillKeys(input.messages)

  const buckets: Record<SkillScope, SkillSidebarItem[]> = {
    project: [],
    global: [],
    builtin: [],
    custom: [],
  }
  const seen = new Set<string>()
  for (const skill of input.skills) {
    if (seen.has(skill.id)) continue
    seen.add(skill.id)
    const access = evaluateSkillAccess(skill, rules)
    if (access === "deny") continue
    const scope = classifySkillScope(skill.path, input.scopeCtx)
    buckets[scope].push({
      id: skill.id,
      label: skill.name || skill.id,
      scope,
      access,
      activated: activatedKeys.has(skill.id) || activatedKeys.has(skill.name),
      path: skill.path,
    })
  }

  const groups: SkillSidebarGroup[] = []
  const counts: Record<SkillScope, number> = { project: 0, global: 0, builtin: 0, custom: 0 }
  for (const scope of SCOPE_ORDER) {
    const items = buckets[scope]
    if (items.length === 0) continue
    items.sort((a, b) => {
      if (a.activated !== b.activated) return a.activated ? -1 : 1
      return a.label.localeCompare(b.label)
    })
    counts[scope] = items.length
    groups.push({ scope, title: SCOPE_TITLES[scope], items })
  }

  const total = counts.project + counts.global + counts.builtin + counts.custom
  return {
    agentID,
    agentLabel: agentID,
    total,
    groups,
    collapsedSummary: buildScopeSummary(counts, false),
    compactSummary: buildScopeSummary(counts, true),
  }
}

export function visualWidth(value: string): number {
  let width = 0
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd)
    ) {
      width += 2
    } else {
      width += 1
    }
  }
  return width
}

export function truncateText(value: string, maxWidth: number): string {
  if (maxWidth <= 0) return ""
  if (visualWidth(value) <= maxWidth) return value
  if (maxWidth === 1) return "…"
  let out = ""
  let used = 0
  const limit = maxWidth - 1
  for (const ch of value) {
    const w = visualWidth(ch)
    if (used + w > limit) break
    out += ch
    used += w
  }
  return `${out}…`
}

export interface HeaderLayout {
  readonly left: string
  readonly gap: string
  readonly right: string
}

export function layoutSkillsHeader(model: SkillsSidebarModel, open: boolean, width: number): HeaderLayout {
  const safeWidth = Math.max(12, Math.floor(width))
  const arrow = open ? "▼" : "▶"
  const left = `${arrow} Skills (${model.total})`
  const leftWidth = visualWidth(left)
  const agentTag = model.agentLabel ? `[${model.agentLabel}]` : ""

  const candidates = open
    ? [agentTag]
    : [model.collapsedSummary, model.compactSummary, agentTag]

  for (const candidate of candidates) {
    if (!candidate) continue
    const remaining = safeWidth - leftWidth - visualWidth(candidate)
    if (remaining >= 1) {
      return { left, gap: " ".repeat(remaining), right: candidate }
    }
  }
  return { left: truncateText(left, safeWidth), gap: "", right: "" }
}

export interface ItemRowLayout {
  readonly glyph: "●" | "○" | "?"
  readonly name: string
  readonly gap: string
  readonly suffix: string
}

export function layoutSkillItem(item: SkillSidebarItem, width: number): ItemRowLayout {
  const safeWidth = Math.max(12, Math.floor(width))
  const glyph: "●" | "○" | "?" = item.activated ? "●" : item.access === "ask" ? "?" : "○"
  const prefixWidth = 6 // "    ● "
  const suffix = item.access === "ask" ? "ask" : ""
  if (suffix) {
    const maxName = safeWidth - prefixWidth - suffix.length - 1
    if (maxName >= 4) {
      const name = truncateText(item.label, maxName)
      const gapLen = Math.max(1, safeWidth - prefixWidth - visualWidth(name) - suffix.length)
      return { glyph, name, gap: " ".repeat(gapLen), suffix }
    }
  }
  const maxName = Math.max(1, safeWidth - prefixWidth)
  return { glyph, name: truncateText(item.label, maxName), gap: "", suffix: "" }
}

export interface ThemeColors {
  readonly title: unknown
  readonly text: unknown
  readonly muted: unknown
  readonly faint: unknown
  readonly activated: unknown
  readonly ask: unknown
}

export function resolveThemeColors(theme: unknown): ThemeColors {
  const t = (theme ?? {}) as Record<string, any>
  const text = t.text ?? {}
  const feedback = text.feedback ?? {}
  const base = text.base ?? text.default
  const muted = text.muted ?? text.subdued ?? base
  const faint = text.faint ?? muted
  const activated = feedback.success?.base ?? feedback.success?.default ?? t.hue?.accent?.[500] ?? base
  const ask = feedback.warning?.base ?? feedback.warning?.default ?? muted
  return { title: base, text: base, muted, faint, activated, ask }
}

export function resolveLocationAndProjectRoot(
  ctx: Context,
  sessionID: string,
): { readonly location: LocationRef; readonly directory: string; readonly projectRoot: string | undefined } {
  const session = ctx.data.session.get(sessionID)
  const location = session?.location ?? ctx.location ?? ctx.data.location.default()
  const directory = location.directory
  let projectRoot: string | undefined
  if (session?.projectID) {
    projectRoot = ctx.data.project.get(session.projectID)?.canonical
  }
  if (!projectRoot) {
    const locAny = ctx.data.location as unknown as {
      info?: (loc?: LocationRef) => { readonly project?: { readonly canonical?: string } } | undefined
    }
    projectRoot = locAny.info?.(location)?.project?.canonical
  }
  return { location, directory, projectRoot }
}

function readUiAgentID(ctx: Context): string | undefined {
  const uiAny = ctx.ui as unknown as { agent?: { current?: () => string | { readonly id?: string } | undefined } }
  const current = uiAny.agent?.current?.()
  if (typeof current === "string" && current) return current
  if (current && typeof current === "object" && typeof current.id === "string" && current.id) return current.id
  return undefined
}

export interface SetupSkillsSidebarOptions {
  readonly runtime: TuiRenderRuntime
  readonly homeDir?: string
  readonly xdgConfigHome?: string
}

export function setupSkillsSidebar(ctx: Context, options: SetupSkillsSidebarOptions): (() => void) | undefined {
  if (typeof ctx.ui?.slot !== "function") return undefined
  const { solid, opentui } = options.runtime
  if (
    typeof solid?.createMemo !== "function" ||
    typeof opentui?.createElement !== "function" ||
    typeof opentui?.insert !== "function"
  ) {
    return undefined
  }
  const homeDir = options.homeDir ?? os.homedir()
  const xdgConfigHome = options.xdgConfigHome ?? process.env.XDG_CONFIG_HOME

  let storePair:
    | readonly [{ readonly open: boolean }, (mutation: (draft: { open: boolean }) => void) => Promise<void>]
    | undefined

  const getSidebarStore = () => {
    storePair ??= ctx.storage.store(SKILLS_SIDEBAR_STORAGE_KEY, {
      initial: { open: false },
    })
    return storePair
  }

  const toggleOpen = () => {
    const [state, update] = getSidebarStore()
    const next = !state.open
    void update((draft) => {
      draft.open = next
    }).catch(() => {})
  }

  function SkillsSidebarPanel(props: { readonly sessionID: string }) {
    const [state] = getSidebarStore()
    const [width, setWidth] = solid.createSignal(DEFAULT_SIDEBAR_WIDTH)
    const [rev, setRev] = solid.createSignal(0)

    const locationInfo = solid.createMemo(() => resolveLocationAndProjectRoot(ctx, props.sessionID))

    const syncLocation = (loc: LocationRef) => {
      void ctx.data.location.skill.sync(loc).catch(() => {})
      void ctx.data.location.agent.sync(loc).catch(() => {})
    }

    solid.createEffect(() => {
      const { location } = locationInfo()
      if (ctx.data.location.skill.list(location) === undefined) {
        void ctx.data.location.skill.sync(location).catch(() => {})
      }
      if (ctx.data.location.agent.list(location) === undefined) {
        void ctx.data.location.agent.sync(location).catch(() => {})
      }
    })

    if (typeof ctx.data.on === "function") {
      const offSkill = ctx.data.on("skill.updated", () => {
        syncLocation(locationInfo().location)
        setRev((n) => n + 1)
      })
      const offAgent = ctx.data.on("agent.updated", () => {
        syncLocation(locationInfo().location)
        setRev((n) => n + 1)
      })
      solid.onCleanup(() => {
        offSkill()
        offAgent()
      })
    }

    const skillsList = solid.createMemo(() => {
      rev()
      return ctx.data.location.skill.list(locationInfo().location)
    })

    const model = solid.createMemo(() => {
      rev()
      const { location, directory, projectRoot } = locationInfo()
      const skills = skillsList() ?? []
      const agents = ctx.data.location.agent.list(location) ?? []
      const session = ctx.data.session.get(props.sessionID)
      const messages = ctx.data.session.message.list(props.sessionID)
      return buildSkillsSidebarModel({
        skills,
        agents,
        session,
        messages,
        uiAgentID: readUiAgentID(ctx),
        scopeCtx: { directory, projectRoot, homeDir, xdgConfigHome },
      })
    })

    const header = solid.createMemo(() => layoutSkillsHeader(model(), state.open, width()))

    const root = opentui.createElement("box")
    const headerText = opentui.createElement("text")
    const leftBold = opentui.createElement("b")
    const gapSpan = opentui.createElement("span")
    const rightSpan = opentui.createElement("span")

    // Mount static element hierarchy before attaching reactive inserts/effects
    // so @opentui/solid binds text buffers cleanly to the parent <text> node.
    opentui.insertNode(root, headerText)
    opentui.insertNode(headerText, leftBold)
    opentui.insertNode(headerText, gapSpan)
    opentui.insertNode(headerText, rightSpan)

    opentui.setProp(root, "flexDirection", "column")
    opentui.setProp(root, "onSizeChange", function (this: { width?: number }) {
      const measured = this?.width ?? 0
      if (measured > 0) {
        queueMicrotask(() => setWidth(measured))
      }
    })

    opentui.setProp(headerText, "wrapMode", "none")
    opentui.setProp(headerText, "selectable", false)
    opentui.setProp(headerText, "flexShrink", 0)
    opentui.setProp(headerText, "onMouseDown", () => toggleOpen())

    opentui.insert(leftBold, () => header().left)
    opentui.insert(gapSpan, () => header().gap)
    opentui.insert(rightSpan, () => header().right)
    opentui.effect((prev) => opentui.setProp(rightSpan, "style", { fg: resolveThemeColors(ctx.theme).muted }, prev))
    opentui.effect((prev) => opentui.setProp(headerText, "fg", resolveThemeColors(ctx.theme).title, prev))

    const renderGroup = (group: SkillSidebarGroup) => {
      const groupBox = opentui.createElement("box")
      const groupHeader = opentui.createElement("text")
      opentui.insertNode(groupBox, groupHeader)

      opentui.setProp(groupBox, "flexDirection", "column")
      opentui.setProp(groupHeader, "wrapMode", "none")
      opentui.setProp(groupHeader, "selectable", false)
      opentui.setProp(groupHeader, "flexShrink", 0)
      opentui.insert(groupHeader, () => `  ${group.title} (${group.items.length})`)
      opentui.effect((prev) => opentui.setProp(groupHeader, "fg", resolveThemeColors(ctx.theme).muted, prev))

      opentui.insert(
        groupBox,
        opentui.createComponent(solid.For, {
          get each() {
            return group.items
          },
          children: (item: SkillSidebarItem) => {
            const row = opentui.createElement("text")
            const indentNode = opentui.createTextNode("    ")
            const glyphSpan = opentui.createElement("span")
            const spaceNode = opentui.createTextNode(" ")
            const nameSpan = opentui.createElement("span")
            const suffixSpan = opentui.createElement("span")

            opentui.insertNode(row, indentNode)
            opentui.insertNode(row, glyphSpan)
            opentui.insertNode(row, spaceNode)
            opentui.insertNode(row, nameSpan)
            opentui.insertNode(row, suffixSpan)

            opentui.setProp(row, "wrapMode", "none")
            opentui.setProp(row, "selectable", false)
            opentui.setProp(row, "flexShrink", 0)

            const rowLayout = solid.createMemo(() => layoutSkillItem(item, width()))

            opentui.insert(glyphSpan, () => rowLayout().glyph)
            opentui.effect((prev) => {
              const colors = resolveThemeColors(ctx.theme)
              const fg = item.activated ? colors.activated : item.access === "ask" ? colors.ask : colors.muted
              return opentui.setProp(glyphSpan, "style", { fg }, prev)
            })

            opentui.insert(nameSpan, () => rowLayout().name)
            opentui.effect((prev) =>
              opentui.setProp(
                nameSpan,
                "style",
                { fg: resolveThemeColors(ctx.theme).text, bold: item.activated },
                prev,
              ),
            )

            opentui.insert(suffixSpan, () => (rowLayout().suffix ? `${rowLayout().gap}${rowLayout().suffix}` : ""))
            opentui.effect((prev) =>
              opentui.setProp(suffixSpan, "style", { fg: resolveThemeColors(ctx.theme).ask }, prev),
            )

            return row
          },
        }),
        null,
      )

      return groupBox
    }

    const renderExpandedBody = () =>
      opentui.createComponent(solid.Show, {
        get when() {
          return skillsList() !== undefined
        },
        get fallback() {
          const loading = opentui.createElement("text")
          opentui.setProp(loading, "wrapMode", "none")
          opentui.setProp(loading, "selectable", false)
          opentui.insertNode(loading, opentui.createTextNode("  Loading skills…"))
          opentui.effect((prev) => opentui.setProp(loading, "fg", resolveThemeColors(ctx.theme).muted, prev))
          return loading
        },
        get children() {
          return opentui.createComponent(solid.Show, {
            get when() {
              return model().groups.length > 0
            },
            get fallback() {
              const empty = opentui.createElement("text")
              opentui.setProp(empty, "wrapMode", "none")
              opentui.setProp(empty, "selectable", false)
              opentui.insert(empty, () => {
                const agent = model().agentLabel
                return agent ? `  No skills for ${agent}` : "  No skills available"
              })
              opentui.effect((prev) => opentui.setProp(empty, "fg", resolveThemeColors(ctx.theme).faint, prev))
              return empty
            },
            get children() {
              return opentui.createComponent(solid.For, {
                get each() {
                  return model().groups
                },
                children: renderGroup,
              })
            },
          })
        },
      })

    opentui.insert(
      root,
      opentui.createComponent(solid.Show, {
        get when() {
          return state.open
        },
        get children() {
          return renderExpandedBody()
        },
      }),
      null,
    )

    return root
  }

  const disposeSidebar = ctx.ui.slot({
    append: "sidebar.content",
    render: (props) =>
      opentui.createComponent(SkillsSidebarPanel, {
        get sessionID() {
          return props.sessionID
        },
      }),
  })

  const disposeApp =
    typeof ctx.keymap?.layer === "function"
      ? ctx.ui.slot({
          append: "app",
          render: () => {
            ctx.keymap.layer(() => ({
              mode: "global",
              commands: [
                {
                  id: "skills.sidebar.toggle",
                  title: "Toggle Skills sidebar",
                  group: "Skills",
                  palette: true,
                  bind: false,
                  run: () => {
                    toggleOpen()
                  },
                },
              ],
            }))
            return null
          },
        })
      : undefined

  return () => {
    disposeApp?.()
    disposeSidebar()
  }
}
