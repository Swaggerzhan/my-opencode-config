import assert from "node:assert/strict"
import test from "node:test"
import type { SessionInfo } from "@opencode/client"
import type { KeymapLayer } from "@opencode/plugin/tui/context"
import tuiPlugin from "../tui"
import {
  buildSessionListQuery,
  buildSessionOptions,
  DELETE_CONFIRM_HINT,
  type DialogSelectOptionsWithActions,
  filterVisibleSessions,
  resolveCurrentDirectory,
  SESSION_LIST_LIMIT,
  setupDirectorySessionList,
} from "../src/tui-session-list"

function makeSession(overrides: Partial<SessionInfo> & { id: string; directory: string }): SessionInfo {
  const { directory, ...rest } = overrides
  return {
    id: rest.id,
    projectID: rest.projectID ?? "same-git-remote-hash",
    parentID: rest.parentID,
    title: rest.title,
    location: { directory },
    subpath: rest.subpath ?? "",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: rest.time ?? { created: Date.now(), updated: Date.now() },
  } as SessionInfo
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function createHarness(opts?: {
  defaultDir?: string
  locationDir?: string
  route?: { type: "home" } | { type: "session"; sessionID: string }
  serverSessions?: SessionInfo[]
  localSessions?: SessionInfo[]
  listError?: Error
  removeError?: Error
  removeGate?: () => Promise<void>
  options?: Record<string, unknown>
}) {
  const defaultDir = opts?.defaultDir ?? "/work/repo-a"
  const serverSessions = [...(opts?.serverSessions ?? [])]
  const localSessions = [...(opts?.localSessions ?? serverSessions)]
  const storageState = { allProjects: false }
  const memoryStores = new Map<string, Record<string, unknown>>()
  const layers: Array<() => KeymapLayer> = []
  const listCalls: Array<Record<string, unknown>> = []
  const selectCalls: Array<DialogSelectOptionsWithActions<string>> = []
  const selectResolvers: Array<(value: string | undefined) => void> = []
  const dialogSizes: Array<{ size?: string }> = []
  const navigated: Array<unknown> = []
  const toasts: Array<{ variant?: string; message: string }> = []
  const updates: Array<{ sessionID: string; title?: string }> = []
  const removals: Array<string> = []
  let confirmCalls = 0
  let promptResult: string | undefined

  const ctx = {
    options: opts?.options ?? {},
    location: opts?.locationDir ? { directory: opts.locationDir } : undefined,
    storage: {
      store: <T extends object>(_key: string, init: { initial: T }) => {
        Object.assign(storageState, init.initial)
        return [
          storageState as unknown as T,
          async (mutate: (draft: T) => void) => {
            mutate(storageState as unknown as T)
          },
        ] as const
      },
      memory: <T extends object>(key: string, init: { initial: T }) => {
        let state = memoryStores.get(key)
        if (!state) {
          state = { ...init.initial } as Record<string, unknown>
          memoryStores.set(key, state)
        }
        return [
          state as unknown as T,
          (mutate: (draft: T) => void) => {
            mutate(state as unknown as T)
          },
        ] as const
      },
    },
    client: {
      session: {
        list: async (query: Record<string, unknown>) => {
          listCalls.push(query)
          if (opts?.listError) throw opts.listError
          const data = serverSessions.filter((session) => {
            if (query.directory !== undefined && session.location.directory !== query.directory) return false
            if (query.parentID === null && session.parentID) return false
            if (query.archived === false && session.time.archived !== undefined) return false
            return true
          })
          return { data, cursor: {} }
        },
        update: async (input: { sessionID: string; title?: string }) => {
          updates.push(input)
          const found = serverSessions.find((s) => s.id === input.sessionID)
          if (found && input.title !== undefined) (found as { title?: string }).title = input.title
        },
        remove: async (input: { sessionID: string }) => {
          removals.push(input.sessionID)
          if (opts?.removeGate) await opts.removeGate()
          if (opts?.removeError) throw opts.removeError
          const idx = serverSessions.findIndex((s) => s.id === input.sessionID)
          if (idx >= 0) serverSessions.splice(idx, 1)
        },
      },
    },
    data: {
      location: {
        default: () => ({ directory: defaultDir }),
      },
      session: {
        list: () => localSessions,
        get: (id: string) => localSessions.find((s) => s.id === id),
        family: (id: string) => [id],
        status: () => "idle" as const,
        permission: { list: () => [] },
        form: { list: () => [] },
      },
    },
    keymap: {
      layer: (factory: () => KeymapLayer) => {
        layers.push(factory)
      },
    },
    ui: {
      format: {
        path: (value: string) => value.replace(/^\/work/, "~"),
      },
      router: {
        current: () => opts?.route ?? { type: "home" as const },
        navigate: (dest: unknown) => {
          navigated.push(dest)
        },
      },
      toast: {
        show: (toast: { variant?: string; message: string }) => {
          toasts.push(toast)
        },
      },
      dialog: {
        set: (options: { size?: string }) => {
          dialogSizes.push(options)
        },
        select: <T,>(options: DialogSelectOptionsWithActions<T>) =>
          new Promise<T | undefined>((resolve) => {
            selectCalls.push(options as unknown as DialogSelectOptionsWithActions<string>)
            selectResolvers.push(resolve as unknown as (value: string | undefined) => void)
          }),
        prompt: async () => promptResult,
        confirm: async () => {
          confirmCalls++
          return false
        },
      },
    },
  }

  return {
    ctx,
    layers,
    listCalls,
    selectCalls,
    selectResolvers,
    dialogSizes,
    navigated,
    toasts,
    updates,
    removals,
    storageState,
    getConfirmCalls: () => confirmCalls,
    setPromptResult: (value: string | undefined) => {
      promptResult = value
    },
  }
}

test("buildSessionListQuery filters strictly by directory in current-directory mode", () => {
  const dirQuery = buildSessionListQuery("/work/repo-a", false)
  assert.deepEqual(dirQuery, {
    directory: "/work/repo-a",
    limit: SESSION_LIST_LIMIT,
    order: "desc",
    parentID: null,
    archived: false,
  })
  assert.equal("project" in dirQuery, false)
  assert.equal("subpath" in dirQuery, false)

  const allQuery = buildSessionListQuery("/work/repo-a", true)
  assert.deepEqual(allQuery, {
    limit: SESSION_LIST_LIMIT,
    order: "desc",
    parentID: null,
    archived: false,
  })
  assert.equal("directory" in allQuery, false)
})

test("filterVisibleSessions isolates two clones that share the same projectID", () => {
  const repoA = makeSession({ id: "ses_a", directory: "/work/repo-a", title: "In A" })
  const repoB = makeSession({ id: "ses_b", directory: "/work/repo-b", title: "In B" })
  const childA = makeSession({ id: "ses_child", directory: "/work/repo-a", parentID: "ses_a", title: "Child" })
  const archivedA = makeSession({
    id: "ses_arch",
    directory: "/work/repo-a",
    title: "Archived",
    time: { created: 1, updated: 2, archived: 3 },
  })

  assert.deepEqual(
    filterVisibleSessions([repoA, repoB, childA, archivedA], "/work/repo-a", false).map((s) => s.id),
    ["ses_a"],
  )
  assert.deepEqual(
    filterVisibleSessions([repoA, repoB, childA, archivedA], "/work/repo-a", true).map((s) => s.id),
    ["ses_a", "ses_b"],
  )
})

test("resolveCurrentDirectory prefers active session, then location, then default", () => {
  const sessionB = makeSession({ id: "ses_b", directory: "/work/repo-b" })

  const fromSession = createHarness({
    defaultDir: "/work/repo-a",
    locationDir: "/work/repo-a",
    route: { type: "session", sessionID: "ses_b" },
    localSessions: [sessionB],
  })
  assert.equal(resolveCurrentDirectory(fromSession.ctx as never), "/work/repo-b")

  const fromLocation = createHarness({ defaultDir: "/work/default", locationDir: "/work/active" })
  assert.equal(resolveCurrentDirectory(fromLocation.ctx as never), "/work/active")

  const fromDefault = createHarness({ defaultDir: "/work/default" })
  assert.equal(resolveCurrentDirectory(fromDefault.ctx as never), "/work/default")
})

test("buildSessionOptions includes status badges and shows directory footer only in all-projects mode", () => {
  const today = new Date(2026, 11, 17, 10, 0, 0)
  const earlier = new Date(2026, 11, 10, 10, 0, 0)
  const s1 = makeSession({
    id: "ses_1",
    directory: "/work/repo-a",
    title: "First",
    time: { created: today.getTime(), updated: today.getTime() },
  })
  const s2 = makeSession({
    id: "ses_2",
    directory: "/work/repo-b",
    time: { created: earlier.getTime(), updated: earlier.getTime() },
  })
  const data = {
    session: {
      family: (id: string) => [id],
      status: (id: string) => (id === "ses_1" ? ("running" as const) : ("idle" as const)),
      permission: { list: () => [] },
      form: { list: (id: string) => (id === "ses_2" ? ([{}] as never[]) : []) },
    },
  }

  const dirOpts = buildSessionOptions([s1, s2], {
    allProjects: false,
    data: data as never,
    formatPath: (p) => p.replace(/^\/work/, "~"),
    todayString: today.toDateString(),
  })
  assert.equal(dirOpts[0].category, "Today")
  assert.equal(dirOpts[0].footer, "running")
  assert.equal(dirOpts[1].category, earlier.toDateString())
  assert.match(dirOpts[1].title, /^New session - /)
  assert.equal(dirOpts[1].footer, "?")

  const allOpts = buildSessionOptions([s1, s2], {
    allProjects: true,
    data: data as never,
    formatPath: (p) => p.replace(/^\/work/, "~"),
    todayString: today.toDateString(),
  })
  assert.equal(allOpts[0].footer, "running · ~/repo-a")
  assert.equal(allOpts[1].footer, "? · ~/repo-b")
})

test("session.list queries strictly by directory and ctrl+a toggles to all projects and back", async () => {
  const sA = makeSession({ id: "ses_a", directory: "/work/repo-a", title: "Work in A" })
  const sB = makeSession({ id: "ses_b", directory: "/work/repo-b", title: "Work in B" })
  const h = createHarness({ defaultDir: "/work/repo-a", serverSessions: [sA, sB] })
  setupDirectorySessionList(h.ctx as never)

  assert.equal(h.layers.length, 1)
  const layer = h.layers[0]()
  assert.equal(layer.mode, "global")
  assert.equal(layer.priority, 100)
  const cmd = layer.commands?.find((c) => c.id === "session.list")
  assert.ok(cmd)
  assert.equal(cmd.bind, false)
  assert.deepEqual(cmd.slash, { name: "sessions", aliases: ["resume", "continue"] })

  // 1. Open in default current-directory mode
  void cmd.run()
  await flush()
  assert.equal(h.listCalls.length, 1)
  assert.equal(h.listCalls[0].directory, "/work/repo-a")
  assert.equal(h.selectCalls.length, 1)
  assert.deepEqual(h.selectCalls[0].options.map((o) => o.value), ["ses_a"])
  assert.equal(h.selectCalls[0].title, "Sessions for ~/repo-a")
  assert.deepEqual(h.dialogSizes[0], { size: "large" })

  // 2. Press ctrl+a -> switch to all projects
  const toggleToAll = h.selectCalls[0].actions?.find((a) => a.bind === "ctrl+a")
  assert.ok(toggleToAll && toggleToAll.selection === "none")
  assert.equal(toggleToAll.title, "all projects")
  h.selectResolvers[0](undefined)
  toggleToAll.onTrigger()
  await flush()

  assert.equal(h.storageState.allProjects, true)
  assert.equal(h.listCalls.length, 2)
  assert.equal("directory" in h.listCalls[1], false)
  assert.deepEqual(h.selectCalls[1].options.map((o) => o.value), ["ses_a", "ses_b"])
  assert.equal(h.selectCalls[1].title, "Sessions")

  // 3. Press ctrl+a again -> back to current directory only
  const toggleToDir = h.selectCalls[1].actions?.find((a) => a.bind === "ctrl+a")
  assert.ok(toggleToDir && toggleToDir.selection === "none")
  assert.equal(toggleToDir.title, "current directory")
  h.selectResolvers[1](undefined)
  toggleToDir.onTrigger()
  await flush()

  assert.equal(h.storageState.allProjects, false)
  assert.equal(h.listCalls[2].directory, "/work/repo-a")
  assert.deepEqual(h.selectCalls[2].options.map((o) => o.value), ["ses_a"])

  // 4. Select session -> navigate
  h.selectResolvers[2]("ses_a")
  await flush()
  assert.deepEqual(h.navigated, [{ type: "session", sessionID: "ses_a" }])
})

test("ctrl+r renames and ctrl+d deletes in-place on second press without confirm dialog", async () => {
  const sA = makeSession({ id: "ses_a", directory: "/work/repo-a", title: "Old Title" })
  const sB = makeSession({ id: "ses_b", directory: "/work/repo-a", title: "Second Session" })
  const h = createHarness({ defaultDir: "/work/repo-a", serverSessions: [sA, sB] })
  setupDirectorySessionList(h.ctx as never)
  const cmd = h.layers[0]().commands![0]

  void cmd.run()
  await flush()

  // Rename
  h.setPromptResult("New Title")
  const rename = h.selectCalls[0].actions?.find((a) => a.bind === "ctrl+r")
  assert.ok(rename && rename.selection !== "none")
  h.selectResolvers[0](undefined)
  rename.onTrigger("ses_a")
  await flush()
  assert.deepEqual(h.updates, [{ sessionID: "ses_a", title: "New Title" }])

  // Reopen picker and test double-press ctrl+d
  void cmd.run()
  await flush()
  const picker = h.selectCalls[1]
  const del = picker.actions?.find((a) => a.bind === "ctrl+d")
  assert.ok(del && del.selection !== "none")

  // 1st ctrl+d on ses_a arms confirmation inline without deleting or opening confirm dialog
  del.onTrigger("ses_a")
  assert.deepEqual(h.removals, [])
  assert.equal(h.getConfirmCalls(), 0)
  assert.equal(h.selectCalls.length, 2)
  assert.equal(picker.options.find((o) => o.value === "ses_a")?.footer, DELETE_CONFIRM_HINT)
  assert.equal(picker.options.find((o) => o.value === "ses_b")?.footer, undefined)

  // ctrl+d on a different session switches armed target without deleting either
  del.onTrigger("ses_b")
  assert.deepEqual(h.removals, [])
  assert.equal(picker.options.find((o) => o.value === "ses_a")?.footer, undefined)
  assert.equal(picker.options.find((o) => o.value === "ses_b")?.footer, DELETE_CONFIRM_HINT)

  // 2nd ctrl+d on ses_b deletes in-place and keeps picker open with remaining sessions
  del.onTrigger("ses_b")
  await flush()
  assert.deepEqual(h.removals, ["ses_b"])
  assert.equal(h.getConfirmCalls(), 0)
  assert.equal(h.selectCalls.length, 2)
  assert.deepEqual(
    picker.options.map((o) => o.value),
    ["ses_a"],
  )
  assert.equal(picker.options[0].footer, undefined)

  // Closing the picker clears any armed confirmation state
  del.onTrigger("ses_a")
  assert.equal(picker.options[0].footer, DELETE_CONFIRM_HINT)
  h.selectResolvers[1](undefined)
  await flush()
  assert.equal(picker.options[0].footer, undefined)
})

test("ctrl+d ignores duplicate presses while delete is in flight and keeps session on error", async () => {
  let releaseRemove!: () => void
  const removeDone = new Promise<void>((resolve) => {
    releaseRemove = resolve
  })
  const sA = makeSession({ id: "ses_a", directory: "/work/repo-a", title: "Session A" })
  const h = createHarness({
    defaultDir: "/work/repo-a",
    serverSessions: [sA],
    removeGate: () => removeDone,
    removeError: new Error("permission denied"),
  })
  setupDirectorySessionList(h.ctx as never)
  const cmd = h.layers[0]().commands![0]

  void cmd.run()
  await flush()
  const picker = h.selectCalls[0]
  const del = picker.actions?.find((a) => a.bind === "ctrl+d")
  assert.ok(del && del.selection !== "none")

  // Arm, confirm, then press a 3rd time while remove() is still pending
  del.onTrigger("ses_a")
  del.onTrigger("ses_a")
  del.onTrigger("ses_a")
  assert.deepEqual(h.removals, ["ses_a"])
  assert.equal(picker.options[0].footer, undefined)

  releaseRemove()
  await flush()
  assert.equal(h.toasts.length, 1)
  assert.equal(h.toasts[0].variant, "error")
  assert.deepEqual(
    picker.options.map((o) => o.value),
    ["ses_a"],
  )
  h.selectResolvers[0](undefined)
})

test("falls back to directory-filtered local sessions when server request fails", async () => {
  const sA = makeSession({ id: "ses_a", directory: "/work/repo-a", title: "Local A" })
  const sB = makeSession({ id: "ses_b", directory: "/work/repo-b", title: "Local B" })
  const h = createHarness({
    defaultDir: "/work/repo-a",
    localSessions: [sA, sB],
    listError: new Error("offline"),
  })
  setupDirectorySessionList(h.ctx as never)
  const cmd = h.layers[0]().commands![0]

  void cmd.run()
  await flush()
  assert.equal(h.toasts.length, 1)
  assert.equal(h.toasts[0].variant, "warning")
  assert.deepEqual(h.selectCalls[0].options.map((o) => o.value), ["ses_a"])
  h.selectResolvers[0](undefined)
})

test("tui plugin entry respects options.sessionList = false", () => {
  const disabled = createHarness({ options: { sessionList: false } })
  tuiPlugin.setup(disabled.ctx as never)
  assert.equal(disabled.layers.length, 0)

  const enabled = createHarness()
  tuiPlugin.setup(enabled.ctx as never)
  assert.equal(enabled.layers.length, 1)
})
