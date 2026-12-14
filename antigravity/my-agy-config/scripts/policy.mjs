#!/usr/bin/env node
// Per-agent PreToolUse policy engine for the Antigravity my-agy-config plugin.
// Reads the hook JSON payload from stdin and writes a JSON decision to stdout.
// User PreToolUse hooks fail open on non-zero exit or invalid JSON, so every
// error path exits 0 with {"decision": "deny", "reason": "..."}.

import path from "node:path"
import { pathToFileURL } from "node:url"

const READONLY_SEARCH_CMDS = new Set([
  "ls",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "find",
  "fd",
  "fdfind",
  "tree",
  "wc",
  "head",
  "tail",
  "stat",
  "file",
  "pwd",
  "realpath",
  "readlink",
  "dirname",
  "basename",
  "cat",
  "nl",
  "sort",
  "uniq",
  "cut",
  "tr",
  "diff",
  "cd",
])

const READONLY_GIT_SUBCMDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "shortlog",
  "blame",
  "grep",
  "rev-parse",
  "rev-list",
  "cat-file",
  "ls-files",
  "ls-tree",
  "show-ref",
  "for-each-ref",
  "merge-base",
  "name-rev",
  "describe",
  "count-objects",
  "check-ignore",
  "check-attr",
  "diff-files",
  "diff-index",
  "diff-tree",
  "range-diff",
  "cherry",
])

const GIT_SAFE_GLOBAL_VALUE_FLAGS = new Set(["-C", "--git-dir", "--work-tree", "--namespace"])
const GIT_SAFE_GLOBAL_BOOL_FLAGS = new Set([
  "-P",
  "--no-pager",
  "-p",
  "--paginate",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
])

const GIT_FORBIDDEN_GLOBAL_FLAGS = new Set([
  "-c",
  "--config-env",
  "--exec-path",
  "--upload-pack",
  "--receive-pack",
  "--html-path",
  "--man-path",
  "--info-path",
])

const GIT_CONFIG_READONLY_FLAGS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--list",
  "-l",
  "--show-origin",
  "--show-scope",
  "--null",
  "-z",
  "--name-only",
  "--includes",
  "--no-includes",
  "--default",
  "--type",
  "--bool",
  "--int",
  "--bool-or-int",
  "--path",
  "--local",
  "--global",
  "--system",
  "--worktree",
])

const FIND_FORBIDDEN_ACTIONS = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
])

const DENYLIST_BINARIES = new Set([
  "shutdown",
  "reboot",
  "poweroff",
  "halt",
  "init",
  "su",
  "dd",
  "mkfs",
  "fdisk",
  "parted",
  "iptables",
])

const SHELL_WRAPPERS = new Set(["sudo", "env", "command", "nohup", "nice", "time", "timeout", "exec"])
const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"])

const HARMLESS_WHITELIST_ENV = new Set(["LC_ALL", "LANG", "LC_CTYPE", "NO_COLOR", "CLICOLOR", "GIT_PAGER"])

export const PROFILES = {
  main: {
    shellMode: "denylist",
  },
  codebuilder: {
    shellMode: "denylist",
  },
  codeleader: {
    shellMode: "sbash",
    denyReadBuild: true,
    denyReadPb: true,
    denyEditBuild: true,
    allowedSubagents: new Set(["coder", "codebuilder"]),
  },
  coder: {
    shellMode: "sbash",
    denyReadBuild: true,
    denyReadPb: true,
    denyEditBuild: true,
  },
  insight: {
    shellMode: "sbash",
    allowedSubagents: new Set(["scout"]),
  },
  scout: {
    shellMode: "readonly",
  },
  general: {
    shellMode: "readonly",
  },
}

function deny(reason) {
  return { decision: "deny", reason }
}

function allow() {
  return {}
}

function baseCommand(token) {
  return path.posix.basename(token)
}

function hasShortFlag(token, chars) {
  if (!token.startsWith("-") || token.startsWith("--") || token.length < 2) return false
  for (const ch of chars) {
    if (token.slice(1).includes(ch)) return true
  }
  return false
}

function isEnvAssignment(token) {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)
}

function isSafeRedirect(input, start) {
  // Allow only harmless stderr redirects: `2>/dev/null`, `2> /dev/null`, `2>&1`.
  const rest = input.slice(start)
  const m = rest.match(/^2>\s*(?:\/dev\/null|&1)(?=$|[\s;|&])/)
  return m ? m[0].length : 0
}

/**
 * Quote-aware shell command tokenizer/segmenter.
 * Returns { segments: string[][], subshells: string[], error?: string }.
 */
export function parseShellCommand(input, { strict }) {
  const segments = []
  const subshells = []
  let current = []
  let buf = ""
  let hasToken = false
  let i = 0
  const n = input.length

  const pushToken = () => {
    if (hasToken) {
      current.push(buf)
      buf = ""
      hasToken = false
    }
  }

  const pushSegment = () => {
    pushToken()
    if (current.length > 0) {
      segments.push(current)
      current = []
    }
  }

  while (i < n) {
    const ch = input[i]

    if (ch === " " || ch === "\t") {
      pushToken()
      i++
      continue
    }

    if (ch === "\n" || ch === "\r") {
      pushSegment()
      i++
      continue
    }

    // Single-quoted literal string
    if (ch === "'") {
      hasToken = true
      i++
      let closed = false
      while (i < n) {
        if (input[i] === "'") {
          closed = true
          i++
          break
        }
        buf += input[i++]
      }
      if (!closed) return { segments, subshells, error: "unclosed single quote" }
      continue
    }

    // Double-quoted string (check for unescaped $( and `)
    if (ch === '"') {
      hasToken = true
      i++
      let closed = false
      while (i < n) {
        const c = input[i]
        if (c === "\\" && i + 1 < n) {
          buf += input[i + 1]
          i += 2
          continue
        }
        if (c === '"') {
          closed = true
          i++
          break
        }
        if (c === "$" && input[i + 1] === "(") {
          if (strict) return { segments, subshells, error: "command substitution $(...) is not allowed" }
          const extracted = extractBalanced(input, i + 2, "(", ")")
          if (!extracted) return { segments, subshells, error: "unclosed $(...)" }
          subshells.push(extracted.content)
          buf += input.slice(i, extracted.nextIndex)
          i = extracted.nextIndex
          continue
        }
        if (c === "`") {
          if (strict) return { segments, subshells, error: "backtick command substitution is not allowed" }
          const end = input.indexOf("`", i + 1)
          if (end === -1) return { segments, subshells, error: "unclosed backtick" }
          subshells.push(input.slice(i + 1, end))
          buf += input.slice(i, end + 1)
          i = end + 1
          continue
        }
        buf += c
        i++
      }
      if (!closed) return { segments, subshells, error: "unclosed double quote" }
      continue
    }

    // Escape outside quotes
    if (ch === "\\") {
      if (i + 1 >= n) return { segments, subshells, error: "dangling backslash" }
      if (input[i + 1] === "\n") {
        i += 2
        continue
      }
      hasToken = true
      buf += input[i + 1]
      i += 2
      continue
    }

    // Unquoted command / arithmetic substitution: $(...) or $((...))
    if (ch === "$" && input[i + 1] === "(") {
      if (strict) return { segments, subshells, error: "command substitution $(...) is not allowed" }
      const extracted = extractBalanced(input, i + 2, "(", ")")
      if (!extracted) return { segments, subshells, error: "unclosed $(...)" }
      subshells.push(extracted.content)
      hasToken = true
      buf += input.slice(i, extracted.nextIndex)
      i = extracted.nextIndex
      continue
    }

    // Unquoted backtick substitution
    if (ch === "`") {
      if (strict) return { segments, subshells, error: "backtick command substitution is not allowed" }
      const end = input.indexOf("`", i + 1)
      if (end === -1) return { segments, subshells, error: "unclosed backtick" }
      subshells.push(input.slice(i + 1, end))
      hasToken = true
      buf += input.slice(i, end + 1)
      i = end + 1
      continue
    }

    // Process substitution <(...) or >(...)
    if ((ch === "<" || ch === ">") && input[i + 1] === "(") {
      if (strict) return { segments, subshells, error: "process substitution is not allowed" }
      const extracted = extractBalanced(input, i + 2, "(", ")")
      if (!extracted) return { segments, subshells, error: "unclosed process substitution" }
      subshells.push(extracted.content)
      i = extracted.nextIndex
      continue
    }

    // Segment separators: &&, ||, ;, |
    if (ch === ";" || ch === "|") {
      if (ch === "|" && input[i + 1] === "|") {
        pushSegment()
        i += 2
        continue
      }
      if (ch === "|" && input[i + 1] === "&") {
        if (strict) return { segments, subshells, error: "pipe-stderr operator |& is not allowed" }
        pushSegment()
        i += 2
        continue
      }
      pushSegment()
      i++
      continue
    }

    if (ch === "&") {
      if (input[i + 1] === "&") {
        pushSegment()
        i += 2
        continue
      }
      if (input[i + 1] === ">") {
        if (strict) return { segments, subshells, error: "shell redirection is not allowed" }
        pushToken()
        i += input[i + 2] === ">" ? 3 : 2
        i = skipRedirectTarget(input, i)
        continue
      }
      if (strict) return { segments, subshells, error: "background operator & is not allowed" }
      pushSegment()
      i++
      continue
    }

    // Subshell parentheses ( ... )
    if (ch === "(" || ch === ")") {
      if (strict) return { segments, subshells, error: "subshell grouping (...) is not allowed" }
      pushSegment()
      i++
      continue
    }

    // Harmless stderr redirect in strict mode: 2>/dev/null or 2>&1
    if (!hasToken && ch === "2" && input[i + 1] === ">") {
      const len = isSafeRedirect(input, i)
      if (len > 0) {
        i += len
        continue
      }
    }

    // Redirections (including fd-prefixed like 1>, 2>, &>)
    if (ch === ">" || ch === "<" || (!hasToken && /^[0-9]$/.test(ch) && (input[i + 1] === ">" || input[i + 1] === "<"))) {
      if (strict) {
        return { segments, subshells, error: "shell redirection (< or >) is not allowed (only 2>/dev/null and 2>&1 are permitted)" }
      }
      pushToken()
      if (/^[0-9]$/.test(ch)) i++
      const op = input[i]
      i++
      if (input[i] === op) {
        i++
        if (op === "<" && input[i] === "<") i++ // <<<
      } else if (input[i] === "&" || input[i] === "|") {
        i++
      }
      i = skipRedirectTarget(input, i)
      continue
    }

    // Comment starting at token boundary
    if (ch === "#" && !hasToken) {
      while (i < n && input[i] !== "\n") i++
      continue
    }

    hasToken = true
    buf += ch
    i++
  }

  pushSegment()
  return { segments, subshells }
}

function extractBalanced(input, start, openCh, closeCh) {
  let depth = 1
  let i = start
  let inSingle = false
  let inDouble = false
  while (i < input.length && depth > 0) {
    const c = input[i]
    if (inSingle) {
      if (c === "'") inSingle = false
    } else if (inDouble) {
      if (c === "\\") i++
      else if (c === '"') inDouble = false
    } else {
      if (c === "\\") i++
      else if (c === "'") inSingle = true
      else if (c === '"') inDouble = true
      else if (c === openCh) depth++
      else if (c === closeCh) depth--
    }
    i++
  }
  if (depth !== 0) return null
  return { content: input.slice(start, i - 1), nextIndex: i }
}

function skipRedirectTarget(input, i) {
  const n = input.length
  while (i < n && (input[i] === " " || input[i] === "\t")) i++
  while (i < n && !/[\s;|&<>()]/.test(input[i])) {
    if (input[i] === "'" || input[i] === '"') {
      const q = input[i++]
      while (i < n && input[i] !== q) {
        if (q === '"' && input[i] === "\\") i++
        i++
      }
      if (i < n) i++
    } else if (input[i] === "\\") {
      i += 2
    } else {
      i++
    }
  }
  return i
}

// --- Denylist checker (main, codebuilder) ---

function checkDestructiveGit(args) {
  const parsed = parseGitInvocation(args, { allowAllGlobalFlags: true })
  if (!parsed.subcmd) return null
  const { subcmd, subArgs } = parsed

  if (subcmd === "push") {
    for (const tok of subArgs) {
      if (tok === "--") break
      if (tok === "--force" || tok === "-f" || tok.startsWith("--force=")) {
        return "git push --force / -f is denied by policy"
      }
    }
  }
  if (subcmd === "reset") {
    for (const tok of subArgs) {
      if (tok === "--") break
      if (tok === "--hard") return "git reset --hard is denied by policy"
    }
  }
  if (subcmd === "clean") {
    for (const tok of subArgs) {
      if (tok === "--") break
      if (tok === "--force" || hasShortFlag(tok, "f")) {
        return "git clean -f / --force is denied by policy"
      }
    }
  }
  return null
}

function unwrapSegmentForDenylist(tokens) {
  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (isEnvAssignment(tok)) {
      idx++
      continue
    }
    const cmd = baseCommand(tok)
    if (!SHELL_WRAPPERS.has(cmd)) break
    idx++
    // Skip wrapper flags (e.g. sudo -u root, timeout 10s, env -u FOO)
    while (idx < tokens.length) {
      const t = tokens[idx]
      if (t === "--") {
        idx++
        break
      }
      if (cmd === "timeout" && !t.startsWith("-") && /^[0-9]+(\.[0-9]+)?[smhd]?$/.test(t)) {
        idx++
        break
      }
      if (t.startsWith("-")) {
        idx++
        // Flags known to take a value in sudo/env/timeout/nice
        if (
          (cmd === "sudo" && ["-u", "-g", "-C", "-h", "-p", "-r", "-t", "-U"].includes(t)) ||
          (cmd === "env" && ["-u", "-C", "-S"].includes(t)) ||
          (cmd === "timeout" && ["-k", "-s"].includes(t)) ||
          (cmd === "nice" && t === "-n")
        ) {
          idx++
        }
        continue
      }
      if (cmd === "env" && isEnvAssignment(t)) {
        idx++
        continue
      }
      break
    }
  }
  return tokens.slice(idx)
}

function checkDenylistCommand(commandLine, depth = 0) {
  if (depth > 4) return "command nesting too deep"
  const { segments, subshells, error } = parseShellCommand(commandLine, { strict: false })
  if (error) return `malformed shell command: ${error}`

  for (const rawSeg of segments) {
    const seg = unwrapSegmentForDenylist(rawSeg)
    if (seg.length === 0) continue
    const cmd = baseCommand(seg[0])
    const args = seg.slice(1)

    if (DENYLIST_BINARIES.has(cmd) || cmd.startsWith("mkfs.")) {
      return `command '${cmd}' is denied by policy`
    }

    if (cmd === "rm") {
      for (const tok of args) {
        if (tok === "--") break
        if (tok === "--recursive" || hasShortFlag(tok, "rR")) {
          return "recursive rm (-r/-R/--recursive) is denied by policy"
        }
      }
    }

    if (cmd === "git") {
      const reason = checkDestructiveGit(args)
      if (reason) return reason
    }

    // Inspect inline shell strings like `bash -c "rm -rf ..."`
    if (SHELL_INTERPRETERS.has(cmd)) {
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "-c" || (args[i].startsWith("-") && !args[i].startsWith("--") && args[i].includes("c"))) {
          const inline = args[i + 1]
          if (inline) {
            const nested = checkDenylistCommand(inline, depth + 1)
            if (nested) return nested
          }
          break
        }
      }
    }
  }

  for (const sub of subshells) {
    const nested = checkDenylistCommand(sub, depth + 1)
    if (nested) return nested
  }

  return null
}

// --- Git parser shared by sbash & readonly profiles ---

function parseGitInvocation(args, { allowAllGlobalFlags = false } = {}) {
  let i = 0
  while (i < args.length) {
    const tok = args[i]
    if (!tok.startsWith("-")) {
      return { subcmd: tok, subArgs: args.slice(i + 1) }
    }
    const flagName = tok.includes("=") ? tok.slice(0, tok.indexOf("=")) : tok
    if (GIT_FORBIDDEN_GLOBAL_FLAGS.has(flagName) || (tok.startsWith("-c") && tok.length > 2)) {
      if (!allowAllGlobalFlags) return { forbiddenGlobalFlag: flagName }
      const takesValue = flagName === "-c" || flagName === "--config-env" || flagName === "--exec-path" || flagName === "--upload-pack" || flagName === "--receive-pack"
      i += takesValue && !tok.includes("=") && !(tok.startsWith("-c") && tok.length > 2) ? 2 : 1
      continue
    }
    if (GIT_SAFE_GLOBAL_VALUE_FLAGS.has(flagName)) {
      i += tok.includes("=") ? 1 : 2
      continue
    }
    if (GIT_SAFE_GLOBAL_BOOL_FLAGS.has(flagName)) {
      i++
      continue
    }
    if (tok === "--version" || tok === "-v" || tok === "--help" || tok === "-h") {
      return { subcmd: tok, subArgs: [] }
    }
    if (!allowAllGlobalFlags) return { forbiddenGlobalFlag: tok }
    i++
  }
  return { subcmd: null, subArgs: [] }
}

function checkReadonlySearchCommand(cmd, args) {
  if (cmd === "rg") {
    for (const tok of args) {
      if (tok === "--") break
      if (tok === "--pre" || tok.startsWith("--pre=") || tok === "--pre-glob" || tok.startsWith("--pre-glob=")) {
        return "rg --pre / --pre-glob is denied by policy"
      }
    }
    return null
  }

  if (cmd === "find") {
    for (const tok of args) {
      if (FIND_FORBIDDEN_ACTIONS.has(tok)) {
        return `find ${tok} is denied by policy (read-only search only)`
      }
    }
    return null
  }

  if (cmd === "fd" || cmd === "fdfind") {
    for (const tok of args) {
      if (tok === "--") break
      if (
        tok === "-x" ||
        tok === "-X" ||
        tok === "--exec" ||
        tok.startsWith("--exec=") ||
        tok === "--exec-batch" ||
        tok.startsWith("--exec-batch=")
      ) {
        return `${cmd} ${tok} is denied by policy (read-only search only)`
      }
    }
    return null
  }

  if (cmd === "sort") {
    for (const tok of args) {
      if (tok === "--") break
      if (
        tok === "-o" ||
        tok.startsWith("--output") ||
        tok.startsWith("--compress-program") ||
        hasShortFlag(tok, "o")
      ) {
        return `sort ${tok} is denied by policy (read-only only)`
      }
    }
    return null
  }

  return null
}

function checkWhitelistSegment(seg, mode) {
  let idx = 0
  while (idx < seg.length && isEnvAssignment(seg[idx])) {
    const eq = seg[idx].indexOf("=")
    const name = seg[idx].slice(0, eq)
    const val = seg[idx].slice(eq + 1)
    if (!HARMLESS_WHITELIST_ENV.has(name) || (name === "GIT_PAGER" && val !== "cat")) {
      return `environment override '${name}=...' is not allowed by policy`
    }
    idx++
  }

  const rest = seg.slice(idx)
  if (rest.length === 0) return "empty command segment"

  const rawCmd = rest[0]
  if (rawCmd.includes("/")) {
    return `path-qualified binary '${rawCmd}' is not allowed; invoke whitelisted command names directly`
  }
  const cmd = rawCmd
  const args = rest.slice(1)

  if (READONLY_SEARCH_CMDS.has(cmd)) {
    return checkReadonlySearchCommand(cmd, args)
  }

  if (cmd === "git") {
    const parsed = parseGitInvocation(args)
    if (parsed.forbiddenGlobalFlag) {
      return `git global option '${parsed.forbiddenGlobalFlag}' is denied by policy`
    }
    if (!parsed.subcmd) return "git requires an explicit subcommand"
    const { subcmd, subArgs } = parsed

    if (mode === "readonly") {
      if (subcmd === "branch") {
        if (subArgs.length === 1 && subArgs[0] === "--show-current") return null
        return "only 'git branch --show-current' is allowed for git branch by policy"
      }
      if (!READONLY_GIT_SUBCMDS.has(subcmd)) {
        return `git subcommand '${subcmd}' is denied by policy (read-only git inspection only)`
      }
      return null
    }

    // mode === "sbash"
    const destructive = checkDestructiveGit(args)
    if (destructive) return destructive

    if (subcmd === "difftool" || subcmd === "mergetool" || subcmd === "filter-branch") {
      return `git ${subcmd} is denied by policy`
    }
    if (subcmd === "submodule" && subArgs.includes("foreach")) {
      return "git submodule foreach is denied by policy"
    }
    if (subcmd === "rebase") {
      for (const tok of subArgs) {
        if (tok === "--") break
        if (tok === "-x" || tok === "--exec" || tok.startsWith("--exec=")) {
          return "git rebase --exec / -x is denied by policy"
        }
      }
    }
    if (subcmd === "bisect" && subArgs[0] === "run") {
      return "git bisect run is denied by policy"
    }
    if (subcmd === "config") {
      let hasReadFlag = false
      let positional = 0
      for (let i = 0; i < subArgs.length; i++) {
        const tok = subArgs[i]
        const flagName = tok.includes("=") ? tok.slice(0, tok.indexOf("=")) : tok
        if (tok.startsWith("-")) {
          if (!GIT_CONFIG_READONLY_FLAGS.has(flagName)) {
            return `git config option '${tok}' is denied by policy (read-only git config only)`
          }
          if (["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l"].includes(flagName)) {
            hasReadFlag = true
          }
          if (["--default", "--type"].includes(flagName) && !tok.includes("=")) i++
        } else {
          positional++
        }
      }
      if (!hasReadFlag || positional > 1) {
        return "git config writes are denied by policy (use --get or --list)"
      }
    }
    return null
  }

  if (mode === "sbash") {
    if (cmd === "openspec") return null

    if (cmd === "rm") {
      let paths = 0
      let afterDash = false
      for (const tok of args) {
        if (!afterDash && tok === "--") {
          afterDash = true
          continue
        }
        if (!afterDash && tok.startsWith("-")) {
          if (tok === "--recursive" || hasShortFlag(tok, "rR")) {
            return "recursive rm (-r/-R/--recursive) is denied by policy (single-file removal only)"
          }
          continue
        }
        if (tok === "/" || tok === "/*") {
          return `rm target '${tok}' is denied by policy`
        }
        paths++
      }
      if (paths === 0) return "rm requires a file path"
      return null
    }

    if (cmd === "rmdir") {
      let paths = 0
      let afterDash = false
      for (const tok of args) {
        if (!afterDash && tok === "--") {
          afterDash = true
          continue
        }
        if (!afterDash && tok.startsWith("-")) continue
        paths++
      }
      if (paths === 0) return "rmdir requires a directory path"
      return null
    }
  }

  const hint =
    mode === "sbash"
      ? "allowed commands: git, openspec, ls, non-recursive rm, rmdir, and read-only search (rg, grep, find, fd, tree, wc, head, tail, stat, file, cat, sort, uniq, diff)"
      : "allowed commands: read-only git inspection (status, diff, log, show, blame, grep, ls-files, rev-parse, ...) and read-only search (ls, rg, grep, find, fd, tree, wc, head, tail, stat, file, cat, sort, uniq, diff)"
  return `command '${cmd}' is denied by policy (${hint})`
}

function checkWhitelistCommand(commandLine, mode) {
  const { segments, error } = parseShellCommand(commandLine, { strict: true })
  if (error) return `${error} (not allowed by policy)`
  if (segments.length === 0) return "empty command is denied by policy"
  for (const seg of segments) {
    const reason = checkWhitelistSegment(seg, mode)
    if (reason) return reason
  }
  return null
}

// --- File path restrictions ---

function relativeCandidates(targetPath, cwd, workspacePaths) {
  const normalized = targetPath.replaceAll("\\", "/")
  const candidates = []
  const roots = [...(Array.isArray(workspacePaths) ? workspacePaths : []), ...(cwd ? [cwd] : [])]
    .filter((r) => typeof r === "string" && r.length > 0)
    .map((r) => r.replaceAll("\\", "/"))

  if (path.posix.isAbsolute(normalized)) {
    const cleanTarget = path.posix.normalize(normalized)
    let matchedRoot = false
    for (const root of roots) {
      const cleanRoot = path.posix.normalize(root)
      const rel = path.posix.relative(cleanRoot, cleanTarget)
      if (rel && !rel.startsWith("..") && !path.posix.isAbsolute(rel)) {
        candidates.push(rel)
        matchedRoot = true
      }
    }
    if (!matchedRoot) candidates.push(cleanTarget.replace(/^\/+/, ""))
  } else {
    candidates.push(path.posix.normalize(normalized))
  }
  return candidates
}

function isBuildPath(targetPath, cwd, workspacePaths) {
  for (const rel of relativeCandidates(targetPath, cwd, workspacePaths)) {
    const parts = rel.split("/").filter(Boolean)
    if (parts[0] === "build") return true
  }
  return false
}

function isProtobufPath(targetPath) {
  const base = path.posix.basename(targetPath.replaceAll("\\", "/"))
  return /\.pb\./.test(base)
}

// --- Main evaluator ---

export function evaluatePolicy(agentName, payload) {
  const profile = PROFILES[agentName]
  if (!profile) {
    return deny(`unknown policy profile '${agentName}'`)
  }
  if (!payload || typeof payload !== "object") {
    return deny("invalid PreToolUse payload")
  }

  const toolCall = payload.toolCall ?? {}
  const toolName = String(toolCall.name ?? "")
  const args = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {}
  const cwd = typeof payload.cwd === "string" ? payload.cwd : ""
  const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : []

  if (toolName === "run_command") {
    const commandLine = String(args.CommandLine ?? args.commandLine ?? args.command ?? "")
    const reason =
      profile.shellMode === "denylist"
        ? checkDenylistCommand(commandLine)
        : checkWhitelistCommand(commandLine, profile.shellMode)
    return reason ? deny(`[${agentName}] ${reason}`) : allow()
  }

  if (toolName === "read_file") {
    const targetPath = String(args.Path ?? args.path ?? args.AbsolutePath ?? "")
    if (profile.denyReadBuild && isBuildPath(targetPath, cwd, workspacePaths)) {
      return deny(`[${agentName}] reading build/** is denied by policy`)
    }
    if (profile.denyReadPb && isProtobufPath(targetPath)) {
      return deny(`[${agentName}] reading *.pb.* generated files is denied by policy`)
    }
    return allow()
  }

  if (toolName === "edit_file" || toolName === "write_file") {
    const targetPath = String(args.Path ?? args.path ?? args.TargetFile ?? "")
    if (profile.denyEditBuild && isBuildPath(targetPath, cwd, workspacePaths)) {
      return deny(`[${agentName}] editing build/** is denied by policy`)
    }
    return allow()
  }

  if (toolName === "invoke_subagent" && profile.allowedSubagents) {
    const typeName = String(args.TypeName ?? args.typeName ?? args.type_name ?? "")
    if (!profile.allowedSubagents.has(typeName)) {
      const allowed = [...profile.allowedSubagents].join(", ")
      return deny(`[${agentName}] subagent '${typeName}' is denied by policy (allowed: ${allowed})`)
    }
    return allow()
  }

  return allow()
}

async function runCli() {
  try {
    const agentName = process.argv[2] ?? ""
    const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString("utf8").trim()
    const payload = raw ? JSON.parse(raw) : {}
    const decision = evaluatePolicy(agentName, payload)
    process.stdout.write(JSON.stringify(decision) + "\n")
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stdout.write(JSON.stringify(deny(`policy hook error: ${msg}`)) + "\n")
  }
  process.exit(0)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli()
}
