// Directory-scoped session picker for the OpenCode TUI (`session.list`).
//
// Native DialogSessionList queries `session.list` with `{ project, subpath }`
// when "current directory" mode is active. Two clones of the same git repo
// resolve to the same `project.id` and `subpath: ""`, so their sessions mix
// together. This replacement preserves the native UX (`ctrl+a` toggle between
// current directory and all projects, persisted across sessions, plus rename
// and delete actions), but queries `{ directory }` strictly when viewing the
// current directory.

import path from "node:path"
import type { SessionInfo } from "@opencode/client"
import type { Context, DialogSelectOption, DialogSelectOptions } from "@opencode/plugin/tui/context"

// Added in OpenCode after @opencode/plugin@2.0.19; declare locally so
// typechecking works against both 2.0.x and 2.5+ type definitions.
export type DialogSelectAction<Value> = {
  readonly bind: string
  readonly title: string
  readonly side?: "left" | "right"
} & (
  | {
      readonly selection?: "required"
      readonly onTrigger: (value: Value) => void
    }
  | {
      readonly selection: "none"
      readonly onTrigger: () => void
    }
)

export type DialogSelectOptionsWithActions<Value> = DialogSelectOptions<Value> & {
  readonly actions?: readonly DialogSelectAction<Value>[]
}

export const SESSION_LIST_LIMIT = 200

export type SessionListQuery = {
  readonly limit: number
  readonly order: "desc"
  readonly parentID: null
  readonly archived: false
  readonly directory?: string
}

export function resolveCurrentDirectory(ctx: Pick<Context, "location" | "data" | "ui">): string {
  const route = ctx.ui.router.current()
  if (route.type === "session") {
    const dir = ctx.data.session.get(route.sessionID)?.location.directory
    if (dir) return dir
  }
  return ctx.location?.directory ?? ctx.data.location.default().directory
}

export function buildSessionListQuery(currentDirectory: string, allProjects: boolean): SessionListQuery {
  return {
    ...(allProjects ? {} : { directory: currentDirectory }),
    limit: SESSION_LIST_LIMIT,
    order: "desc",
    parentID: null,
    archived: false,
  }
}

export function filterVisibleSessions(
  sessions: readonly SessionInfo[],
  currentDirectory: string,
  allProjects: boolean,
): SessionInfo[] {
  return sessions.filter(
    (session) =>
      !session.parentID &&
      session.time.archived === undefined &&
      (allProjects || session.location.directory === currentDirectory),
  )
}

export function sessionDisplayTitle(session: Pick<SessionInfo, "title" | "parentID" | "time">): string {
  if (session.title) return session.title
  const prefix = session.parentID ? "Child" : "New"
  return `${prefix} session - ${new Date(session.time.created).toISOString()}`
}

export function sessionDateCategory(updatedMs: number, todayString = new Date().toDateString()): string {
  const date = new Date(updatedMs).toDateString()
  return date === todayString ? "Today" : date
}

export function sessionStatusBadge(
  sessionID: string,
  data: Pick<Context["data"], "session">,
): "!" | "?" | "running" | undefined {
  const family = data.session.family(sessionID)
  const members = family.includes(sessionID) ? family : [sessionID, ...family]
  if (members.some((id) => (data.session.permission.list(id)?.length ?? 0) > 0)) return "!"
  if (members.some((id) => (data.session.form.list(id)?.length ?? 0) > 0)) return "?"
  if (members.some((id) => data.session.status(id) === "running")) return "running"
  return undefined
}

export function buildSessionOptions(
  sessions: readonly SessionInfo[],
  opts: {
    readonly allProjects: boolean
    readonly data: Pick<Context["data"], "session">
    readonly formatPath: (value: string) => string
    readonly todayString?: string
  },
): DialogSelectOption<string>[] {
  const today = opts.todayString ?? new Date().toDateString()
  return sessions.map((session) => {
    const status = sessionStatusBadge(session.id, opts.data)
    const dirTag = opts.allProjects ? opts.formatPath(session.location.directory) : undefined
    const footer = [status, dirTag].filter(Boolean).join(" · ") || undefined
    return {
      title: sessionDisplayTitle(session),
      value: session.id,
      category: sessionDateCategory(session.time.updated, today),
      ...(footer ? { footer } : {}),
    }
  })
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

export function setupDirectorySessionList(ctx: Context): void {
  const [prefs, updatePrefs] = ctx.storage.store("session-list", {
    initial: { allProjects: false },
  })

  let generation = 0

  async function loadSessions(currentDirectory: string, allProjects: boolean): Promise<SessionInfo[]> {
    try {
      const response = await ctx.client.session.list(buildSessionListQuery(currentDirectory, allProjects))
      return filterVisibleSessions(response.data, currentDirectory, allProjects)
    } catch (error) {
      ctx.ui.toast.show({
        variant: "warning",
        message: `Could not load sessions from server: ${errorMessage(error)}`,
        duration: 4000,
      })
      return filterVisibleSessions(ctx.data.session.list(), currentDirectory, allProjects).toSorted(
        (a, b) => b.time.updated - a.time.updated,
      )
    }
  }

  async function renameSession(sessionID: string, currentTitle: string): Promise<void> {
    const next = await ctx.ui.dialog.prompt({
      title: "Rename session",
      placeholder: "Session title",
      value: currentTitle,
    })
    if (next === undefined) return
    const title = next.trim()
    if (!title || title === currentTitle) return
    try {
      await ctx.client.session.update({ sessionID, title })
    } catch (error) {
      ctx.ui.toast.show({
        variant: "error",
        message: `Failed to rename session: ${errorMessage(error)}`,
        duration: 5000,
      })
    }
  }

  async function deleteSession(
    sessionID: string,
    title: string,
    currentDirectory: string,
    allProjects: boolean,
  ): Promise<void> {
    const confirmed = await ctx.ui.dialog.confirm({
      title: "Delete session",
      message: `Delete "${title}"?`,
      label: { confirm: "Delete", cancel: "Cancel" },
    })
    if (confirmed === false) {
      void openPicker(allProjects, currentDirectory)
      return
    }
    if (confirmed !== true) return
    try {
      await ctx.client.session.remove({ sessionID })
    } catch (error) {
      ctx.ui.toast.show({
        variant: "error",
        message: `Failed to delete session: ${errorMessage(error)}`,
        duration: 5000,
      })
    }
    void openPicker(allProjects, currentDirectory)
  }

  async function openPicker(allProjectsOverride?: boolean, directoryOverride?: string): Promise<void> {
    const attempt = ++generation
    const allProjects = allProjectsOverride ?? prefs.allProjects
    const currentDirectory = directoryOverride ?? resolveCurrentDirectory(ctx)
    const sessions = await loadSessions(currentDirectory, allProjects)
    if (attempt !== generation) return

    const sessionByID = new Map(sessions.map((session) => [session.id, session]))
    const route = ctx.ui.router.current()
    const currentSessionID = route.type === "session" ? route.sessionID : undefined
    const formattedDir = ctx.ui.format.path(currentDirectory)
    const shortDir = path.basename(currentDirectory) || formattedDir

    const options = buildSessionOptions(sessions, {
      allProjects,
      data: ctx.data,
      formatPath: ctx.ui.format.path,
    })

    const actions: DialogSelectAction<string>[] = [
      {
        bind: "ctrl+r",
        title: "rename",
        onTrigger: (sessionID) => {
          const session = sessionByID.get(sessionID)
          const title = session ? sessionDisplayTitle(session) : sessionID
          void renameSession(sessionID, title)
        },
      },
      {
        bind: "ctrl+d",
        title: "delete",
        onTrigger: (sessionID) => {
          const session = sessionByID.get(sessionID)
          const title = session ? sessionDisplayTitle(session) : sessionID
          void deleteSession(sessionID, title, currentDirectory, allProjects)
        },
      },
      {
        bind: "ctrl+a",
        title: allProjects ? "current directory" : "all projects",
        side: "right",
        selection: "none",
        onTrigger: () => {
          const next = !allProjects
          void updatePrefs((draft) => {
            draft.allProjects = next
          }).catch(() => {})
          void openPicker(next, currentDirectory)
        },
      },
    ]

    const selectOptions: DialogSelectOptionsWithActions<string> = {
      title: allProjects ? "Sessions" : `Sessions for ${formattedDir}`,
      placeholder: allProjects ? "Search sessions" : `Search sessions in ${shortDir}`,
      options,
      current: currentSessionID,
      actions,
    }
    const pending = ctx.ui.dialog.select<string>(selectOptions as DialogSelectOptions<string>)
    ctx.ui.dialog.set({ size: "large" })

    const selected = await pending
    if (selected) {
      ctx.ui.router.navigate({ type: "session", sessionID: selected })
    }
  }

  ctx.keymap.layer(() => ({
    mode: "global",
    priority: 100,
    commands: [
      {
        id: "session.list",
        title: "Switch session",
        group: "Session",
        palette: true,
        bind: false,
        suggested: () => ctx.data.session.list().length > 0,
        slash: { name: "sessions", aliases: ["resume", "continue"] },
        run: () => {
          void openPicker()
        },
      },
    ],
  }))
}
