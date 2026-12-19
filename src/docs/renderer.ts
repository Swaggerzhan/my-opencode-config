import path from "node:path"
import MarkdownIt from "markdown-it"
import deflistPlugin from "markdown-it-deflist"
import footnotePlugin from "markdown-it-footnote"
import markPlugin from "markdown-it-mark"
import subPlugin from "markdown-it-sub"
import supPlugin from "markdown-it-sup"
import katex from "katex"
import sanitizeHtml from "sanitize-html"
import { bundledLanguages, createHighlighter, type BundledLanguage, type Highlighter } from "shiki"
import { parse as parseYaml } from "yaml"
import type { RenderedMarkdown, TocItem, TokenizedDocument } from "./protocol"

type MdInstance = InstanceType<typeof MarkdownIt>
type RuleBlockFn = Parameters<MdInstance["block"]["ruler"]["before"]>[2]
type RuleInlineFn = Parameters<MdInstance["inline"]["ruler"]["before"]>[2]

const ADMONITION_LABELS: Record<string, string> = {
  note: "NOTE",
  info: "INFO",
  tip: "TIP",
  hint: "HINT",
  success: "SUCCESS",
  important: "IMPORTANT",
  warning: "WARNING",
  caution: "CAUTION",
  danger: "DANGER",
  abstract: "ABSTRACT",
  question: "QUESTION",
  example: "EXAMPLE",
  quote: "QUOTE",
  bug: "BUG",
}

const ADMONITION_TONE: Record<string, string> = {
  note: "info",
  info: "info",
  abstract: "info",
  quote: "info",
  tip: "tip",
  hint: "tip",
  success: "tip",
  example: "tip",
  important: "important",
  question: "important",
  warning: "warning",
  caution: "danger",
  danger: "danger",
  bug: "danger",
}

const COPY_ICON_SVG =
  '<svg class="icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>'
const ZOOM_ICON_SVG =
  '<svg class="icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>'

export function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

export function slugifyHeading(text: string): string {
  const base = text
    .trim()
    .toLowerCase()
    .replace(/[`~!@#$%^&*()+=[\]{}\\|;:'",.<>/?]+/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
  return base || "section"
}

export function extractFrontmatter(source: string): {
  frontmatter: Record<string, unknown>
  body: string
} {
  const normalized = source.replace(/^\uFEFF/, "")
  const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return { frontmatter: {}, body: normalized }
  try {
    const parsed: unknown = parseYaml(match[1]!)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { frontmatter: parsed as Record<string, unknown>, body: normalized.slice(match[0].length) }
    }
  } catch {
    // Graceful degradation for half-written YAML frontmatter during AI edits.
    return { frontmatter: {}, body: normalized }
  }
  return { frontmatter: {}, body: normalized.slice(match[0].length) }
}

export function preprocessMdx(source: string): string {
  const lines = source.split(/\r?\n/)
  const out: string[] = []
  let inFence = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence
      out.push(line)
      continue
    }
    if (!inFence && (/^(import|export)\s+/.test(trimmed) || /^export\s+default\s+/.test(trimmed))) {
      continue
    }
    if (!inFence) {
      // Mildly escape custom PascalCase JSX tags like <Callout> so they render cleanly.
      out.push(line.replace(/<\/?([A-Z][A-Za-z0-9._-]*)(\s[^>]*?)?\/?>/g, (tag) => escapeHtml(tag)))
    } else {
      out.push(line)
    }
  }
  return out.join("\n")
}

export function parseCodeFenceInfo(info: string): { lang: string; highlightLines: Set<number> } {
  const trimmed = info.trim()
  const braceMatch = trimmed.match(/\{([^}]+)\}/)
  const highlightLines = new Set<number>()
  if (braceMatch) {
    for (const part of braceMatch[1]!.split(",")) {
      const seg = part.trim()
      const range = seg.match(/^(\d+)\s*-\s*(\d+)$/)
      if (range) {
        const start = Number(range[1])
        const end = Number(range[2])
        if (start >= 1 && end >= start && end - start <= 500) {
          for (let n = start; n <= end; n++) highlightLines.add(n)
        }
      } else if (/^\d+$/.test(seg)) {
        highlightLines.add(Number(seg))
      }
    }
  }
  const langToken = trimmed.replace(/\{[^}]*\}/g, "").trim().split(/\s+/)[0] ?? ""
  return { lang: langToken.toLowerCase(), highlightLines }
}

function renderKatexSafe(expr: string, displayMode: boolean): string {
  try {
    return katex.renderToString(expr.trim(), {
      displayMode,
      throwOnError: false,
      trust: false,
      strict: "ignore",
    })
  } catch {
    return displayMode
      ? `<div class="katex-fallback"><code>${escapeHtml(expr.trim())}</code></div>`
      : `<code class="katex-fallback">${escapeHtml(expr.trim())}</code>`
  }
}

function registerMathPlugin(md: MdInstance, onMath: () => void): void {
  const mathBlock: RuleBlockFn = (state, startLine, endLine, silent) => {
    const startPos = state.bMarks[startLine]! + state.tShift[startLine]!
    const maxPos = state.eMarks[startLine]!
    const firstLine = state.src.slice(startPos, maxPos).trim()

    let openDelim = ""
    let closeDelim = ""
    if (firstLine.startsWith("$$")) {
      openDelim = "$$"
      closeDelim = "$$"
    } else if (firstLine.startsWith("\\[")) {
      openDelim = "\\["
      closeDelim = "\\]"
    } else {
      return false
    }

    if (silent) return true

    // Single-line display math: $$ ... $$ or \[ ... \]
    if (firstLine.length > openDelim.length + closeDelim.length && firstLine.endsWith(closeDelim)) {
      const content = firstLine.slice(openDelim.length, -closeDelim.length)
      const token = state.push("math_block", "math", 0)
      token.block = true
      token.content = content
      token.map = [startLine, startLine + 1]
      state.line = startLine + 1
      return true
    }

    let nextLine = startLine + 1
    let found = false
    const lines: string[] = []
    const afterOpen = firstLine.slice(openDelim.length).trim()
    if (afterOpen) lines.push(afterOpen)

    while (nextLine < endLine) {
      const pos = state.bMarks[nextLine]! + state.tShift[nextLine]!
      const max = state.eMarks[nextLine]!
      const rawLine = state.src.slice(pos, max)
      const trimmed = rawLine.trim()
      if (trimmed.endsWith(closeDelim)) {
        const beforeClose = trimmed.slice(0, -closeDelim.length).trim()
        if (beforeClose) lines.push(beforeClose)
        found = true
        nextLine++
        break
      }
      lines.push(rawLine)
      nextLine++
    }

    if (!found) {
      // Unclosed $$ during AI editing: degrade gracefully without eating non-math if single line.
      return false
    }

    const token = state.push("math_block", "math", 0)
    token.block = true
    token.content = lines.join("\n")
    token.map = [startLine, nextLine]
    state.line = nextLine
    return true
  }

  const mathInline: RuleInlineFn = (state, silent) => {
    const src = state.src
    const pos = state.pos
    const max = state.posMax

    // \( ... \) inline math
    if (src.charCodeAt(pos) === 0x5c && pos + 1 < max && src.charCodeAt(pos + 1) === 0x28) {
      const end = src.indexOf("\\)", pos + 2)
      if (end === -1 || end === pos + 2) return false
      if (!silent) {
        const token = state.push("math_inline", "math", 0)
        token.content = src.slice(pos + 2, end)
      }
      state.pos = end + 2
      return true
    }

    // $ ... $ inline math (avoid $$ and escaped \$ and currency like "$ 10")
    if (src.charCodeAt(pos) !== 0x24) return false
    if (pos + 1 < max && src.charCodeAt(pos + 1) === 0x24) return false
    if (pos > 0 && src.charCodeAt(pos - 1) === 0x5c) return false
    if (pos + 1 < max && /\s/.test(src[pos + 1]!)) return false

    let end = pos + 1
    while (end < max) {
      if (src.charCodeAt(end) === 0x24 && src.charCodeAt(end - 1) !== 0x5c) {
        if (end > pos + 1 && !/\s/.test(src[end - 1]!)) {
          // Avoid matching "$10 and $20" when closing $ is followed directly by a digit.
          if (end + 1 < max && /\d/.test(src[end + 1]!)) return false
          const content = src.slice(pos + 1, end)
          if (content.includes("\n")) return false
          if (!silent) {
            const token = state.push("math_inline", "math", 0)
            token.content = content
          }
          state.pos = end + 1
          return true
        }
        return false
      }
      end++
    }
    return false
  }

  md.block.ruler.before("fence", "math_block", mathBlock, {
    alt: ["paragraph", "reference", "blockquote", "list"],
  })
  md.inline.ruler.before("escape", "math_inline", mathInline)

  md.renderer.rules.math_inline = (tokens, idx) => {
    onMath()
    return renderKatexSafe(tokens[idx]!.content, false)
  }
  md.renderer.rules.math_block = (tokens, idx) => {
    onMath()
    return `<div class="math-block">${renderKatexSafe(tokens[idx]!.content, true)}</div>\n`
  }
}

function registerMkdocsAdmonitionPlugin(md: MdInstance): void {
  const rule: RuleBlockFn = (state, startLine, endLine, silent) => {
    const startPos = state.bMarks[startLine]! + state.tShift[startLine]!
    const maxPos = state.eMarks[startLine]!
    const firstLine = state.src.slice(startPos, maxPos)
    const match = firstLine.match(/^(!{3}|\?{3}\+?)\s+([a-zA-Z0-9_-]+)(?:\s+"([^"]*)")?\s*$/)
    if (!match) return false
    if (silent) return true

    const marker = match[1]!
    const rawType = match[2]!.toLowerCase()
    const customTitle = match[3]
    const collapsible = marker.startsWith("???")
    const openByDefault = marker === "???+"
    const label = customTitle !== undefined ? customTitle : (ADMONITION_LABELS[rawType] ?? rawType.toUpperCase())
    const tone = ADMONITION_TONE[rawType] ?? "info"

    const bodyLines: string[] = []
    let nextLine = startLine + 1
    while (nextLine < endLine) {
      const linePos = state.bMarks[nextLine]!
      const lineMax = state.eMarks[nextLine]!
      const raw = state.src.slice(linePos, lineMax)
      if (raw.trim() === "") {
        bodyLines.push("")
        nextLine++
        continue
      }
      if (raw.startsWith("    ")) {
        bodyLines.push(raw.slice(4))
        nextLine++
      } else if (raw.startsWith("\t")) {
        bodyLines.push(raw.slice(1))
        nextLine++
      } else {
        break
      }
    }

    while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === "") bodyLines.pop()

    const openToken = state.push("admonition_open", collapsible ? "details" : "div", 1)
    openToken.attrSet("class", `admonition admonition-${tone}`)
    openToken.attrSet("data-admonition", rawType)
    if (collapsible && openByDefault) openToken.attrSet("open", "")

    if (label) {
      const titleOpen = state.push("admonition_title_open", collapsible ? "summary" : "div", 1)
      titleOpen.attrSet("class", "admonition-title")
      const titleText = state.push("inline", "", 0)
      titleText.content = label
      titleText.children = []
      state.push("admonition_title_close", collapsible ? "summary" : "div", -1)
    }

    const bodyOpen = state.push("admonition_body_open", "div", 1)
    bodyOpen.attrSet("class", "admonition-body")

    if (bodyLines.length > 0) {
      const inner = md.parse(bodyLines.join("\n"), state.env)
      for (const tok of inner) state.tokens.push(tok)
    }

    state.push("admonition_body_close", "div", -1)
    state.push("admonition_close", collapsible ? "details" : "div", -1)

    state.line = nextLine
    return true
  }

  md.block.ruler.before("fence", "mkdocs_admonition", rule, {
    alt: ["paragraph", "reference", "blockquote", "list"],
  })
}

function registerGitHubAlertsPlugin(md: MdInstance): void {
  md.core.ruler.after("block", "github_alerts", (state) => {
    const tokens = state.tokens
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i]!.type !== "blockquote_open") continue
      let depth = 1
      let closeIdx = -1
      for (let j = i + 1; j < tokens.length; j++) {
        if (tokens[j]!.type === "blockquote_open") depth++
        else if (tokens[j]!.type === "blockquote_close") {
          depth--
          if (depth === 0) {
            closeIdx = j
            break
          }
        }
      }
      if (closeIdx === -1) continue

      // Look for first inline token inside the first paragraph.
      const pOpen = tokens[i + 1]
      const inline = tokens[i + 2]
      if (!pOpen || pOpen.type !== "paragraph_open" || !inline || inline.type !== "inline") continue
      const match = inline.content.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\r?\n|$)/i)
      if (!match) continue

      const kind = match[1]!.toLowerCase()
      const tone = ADMONITION_TONE[kind] ?? "info"
      const label = ADMONITION_LABELS[kind] ?? kind.toUpperCase()
      inline.content = inline.content.slice(match[0].length)

      const openTok = tokens[i]!
      openTok.type = "admonition_open"
      openTok.tag = "div"
      openTok.attrSet("class", `admonition admonition-${tone}`)
      openTok.attrSet("data-admonition", kind)

      const closeTok = tokens[closeIdx]!
      closeTok.type = "admonition_close"
      closeTok.tag = "div"

      const titleOpen = new state.Token("admonition_title_open", "div", 1)
      titleOpen.attrSet("class", "admonition-title")
      const titleText = new state.Token("text", "", 0)
      titleText.content = label
      const titleClose = new state.Token("admonition_title_close", "div", -1)
      const bodyOpen = new state.Token("admonition_body_open", "div", 1)
      bodyOpen.attrSet("class", "admonition-body")
      const bodyClose = new state.Token("admonition_body_close", "div", -1)

      tokens.splice(closeIdx, 0, bodyClose)
      tokens.splice(i + 1, 0, titleOpen, titleText, titleClose, bodyOpen)
      i += 5
    }
  })
}

function registerTaskListPlugin(md: MdInstance): void {
  md.core.ruler.after("inline", "task_lists", (state) => {
    const tokens = state.tokens
    for (let i = 2; i < tokens.length; i++) {
      if (tokens[i]!.type !== "inline") continue
      if (tokens[i - 1]!.type !== "paragraph_open") continue
      if (tokens[i - 2]!.type !== "list_item_open") continue
      const children = tokens[i]!.children
      if (!children || children.length === 0) continue
      const first = children[0]!
      if (first.type !== "text") continue
      const match = first.content.match(/^\[([ xX])\]\s+/)
      if (!match) continue

      const checked = match[1]!.toLowerCase() === "x"
      first.content = first.content.slice(match[0].length)
      const checkbox = new state.Token("html_inline", "", 0)
      checkbox.content = `<input class="task-list-checkbox" type="checkbox" disabled${checked ? " checked" : ""} /> `
      children.unshift(checkbox)
      tokens[i - 2]!.attrJoin("class", "task-list-item")
    }
  })
}

function registerHeadingCollectorPlugin(md: MdInstance, toc: TocItem[]): void {
  const seen = new Map<string, number>()

  md.core.ruler.after("inline", "heading_slugs", (state) => {
    const tokens = state.tokens
    for (let i = 0; i < tokens.length - 1; i++) {
      if (tokens[i]!.type !== "heading_open") continue
      const open = tokens[i]!
      const inline = tokens[i + 1]!
      if (inline.type !== "inline") continue
      const level = Number(open.tag.slice(1))
      const text = (inline.children ?? [])
        .filter((t) => t.type === "text" || t.type === "code_inline")
        .map((t) => t.content)
        .join("")
        .trim()
      const base = slugifyHeading(text)
      const count = seen.get(base) ?? 0
      seen.set(base, count + 1)
      const id = count === 0 ? base : `${base}-${count}`
      open.attrSet("id", id)
      if (text && level >= 1 && level <= 4) {
        toc.push({ level, id, text })
      }
      const anchor = new state.Token("html_inline", "", 0)
      anchor.content = `<a class="heading-anchor" href="#${escapeHtml(id)}" aria-label="段落锚点">#</a>`
      inline.children = inline.children ?? []
      inline.children.push(anchor)
    }
  })
}

const SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  parser: {
    lowerCaseAttributeNames: false,
  },
  allowedTags: [
    ...sanitizeHtml.defaults.allowedTags,
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "img",
    "del",
    "ins",
    "mark",
    "sub",
    "sup",
    "kbd",
    "details",
    "summary",
    "input",
    "section",
    "dl",
    "dt",
    "dd",
    "button",
    "figure",
    "figcaption",
    // MathML + SVG for KaTeX and monochrome inline buttons
    "math",
    "semantics",
    "mrow",
    "mi",
    "mo",
    "mn",
    "msup",
    "msub",
    "msubsup",
    "mfrac",
    "msqrt",
    "mroot",
    "mtable",
    "mtr",
    "mtd",
    "mtext",
    "mspace",
    "mover",
    "munder",
    "munderover",
    "annotation",
    "mpadded",
    "mstyle",
    "menclose",
    "mphantom",
    "svg",
    "path",
    "line",
    "rect",
    "polyline",
    "polygon",
    "circle",
    "g",
  ],
  allowedAttributes: {
    "*": ["id", "class", "title", "aria-hidden", "aria-label", "role", "tabindex", "data-*"],
    a: ["href", "target", "rel"],
    img: ["src", "alt", "width", "height", "loading"],
    input: ["type", "checked", "disabled"],
    details: ["open"],
    button: ["type"],
    th: ["colspan", "rowspan", "align"],
    td: ["colspan", "rowspan", "align"],
    ol: ["start"],
    // Allow Shiki CSS vars and KaTeX layout inline styles
    span: ["style"],
    pre: ["style"],
    code: ["style"],
    div: ["style"],
    math: ["xmlns", "display"],
    annotation: ["encoding"],
    mspace: ["width", "height", "depth"],
    mpadded: ["width", "height", "depth", "lspace", "voffset"],
    mstyle: ["mathsize", "mathvariant", "displaystyle", "scriptlevel"],
    mo: ["stretchy", "fence", "separator", "lspace", "rspace", "minsize", "maxsize", "symmetric"],
    svg: ["xmlns", "width", "height", "viewBox", "preserveAspectRatio", "fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin"],
    path: ["d", "fill", "stroke"],
    line: ["x1", "y1", "x2", "y2", "stroke"],
    rect: ["x", "y", "width", "height", "rx", "ry"],
    polyline: ["points"],
    polygon: ["points"],
    circle: ["cx", "cy", "r"],
  },
  allowedSchemes: ["http", "https", "mailto", "tel"],
  allowProtocolRelative: false,
  allowedStyles: {
    "*": {
      "--shiki-light": [/^#[0-9a-fA-F]{3,8}$/],
      "--shiki-dark": [/^#[0-9a-fA-F]{3,8}$/],
      "--shiki-light-bg": [/^#[0-9a-fA-F]{3,8}$/],
      "--shiki-dark-bg": [/^#[0-9a-fA-F]{3,8}$/],
      "--shiki-light-font-style": [/^(normal|italic|oblique)$/],
      "--shiki-dark-font-style": [/^(normal|italic|oblique)$/],
      "--shiki-light-font-weight": [/^(normal|bold|\d{3})$/],
      "--shiki-dark-font-weight": [/^(normal|bold|\d{3})$/],
      color: [/^#[0-9a-fA-F]{3,8}$/, /^rgb\([^)]+\)$/],
      "background-color": [/^#[0-9a-fA-F]{3,8}$/, /^rgb\([^)]+\)$/],
      height: [/^-?[\d.]+(em|ex|px|rem|%)$/],
      width: [/^-?[\d.]+(em|ex|px|rem|%)$/],
      "min-width": [/^-?[\d.]+(em|ex|px|rem|%)$/],
      top: [/^-?[\d.]+(em|ex|px|rem|%)$/],
      left: [/^-?[\d.]+(em|ex|px|rem|%)$/],
      "margin-left": [/^-?[\d.]+(em|ex|px|rem|%)$/],
      "margin-right": [/^-?[\d.]+(em|ex|px|rem|%)$/],
      "margin-top": [/^-?[\d.]+(em|ex|px|rem|%)$/],
      "margin-bottom": [/^-?[\d.]+(em|ex|px|rem|%)$/],
      "padding-left": [/^-?[\d.]+(em|ex|px|rem|%)$/],
      "padding-right": [/^-?[\d.]+(em|ex|px|rem|%)$/],
      "vertical-align": [/^-?[\d.]+(em|ex|px|rem|%)$/, /^(baseline|middle|top|bottom|sub|super)$/],
      "border-bottom-width": [/^-?[\d.]+(em|ex|px|rem|%)$/],
      "border-top-width": [/^-?[\d.]+(em|ex|px|rem|%)$/],
      "font-size": [/^-?[\d.]+(em|ex|px|rem|%)$/],
    },
  },
}

function stripTagsToPlainText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<math[\s\S]*?<\/math>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim()
}

export class MarkdownRenderer {
  private highlighterPromise: Promise<Highlighter> | null = null
  private loadedLangs = new Set<string>()

  private async getHighlighter(): Promise<Highlighter> {
    if (!this.highlighterPromise) {
      this.highlighterPromise = createHighlighter({
        themes: ["github-light", "github-dark"],
        langs: [],
      })
    }
    return this.highlighterPromise
  }

  private async highlightCode(code: string, lang: string, highlightLines: Set<number>): Promise<string> {
    const trimmedCode = code.endsWith("\n") ? code.slice(0, -1) : code
    const displayLang = lang || "text"
    const normalizedLang = lang === "sh" ? "bash" : lang === "yml" ? "yaml" : lang
    const isBundled = normalizedLang in bundledLanguages

    let linesHtml: string[] = []
    if (isBundled) {
      try {
        const hl = await this.getHighlighter()
        if (!this.loadedLangs.has(normalizedLang)) {
          await hl.loadLanguage(normalizedLang as BundledLanguage)
          this.loadedLangs.add(normalizedLang)
        }
        const raw = hl.codeToHtml(trimmedCode, {
          lang: normalizedLang,
          themes: { light: "github-light", dark: "github-dark" },
          defaultColor: false,
        })
        const codeMatch = raw.match(/<code[^>]*>([\s\S]*?)<\/code>/)
        if (codeMatch) {
          linesHtml = codeMatch[1]!.split(/\r?\n/)
        }
      } catch {
        linesHtml = []
      }
    }

    if (linesHtml.length === 0) {
      linesHtml = trimmedCode.split(/\r?\n/).map((line) => `<span class="line">${escapeHtml(line)}</span>`)
    }

    const numbered = linesHtml
      .map((lineHtml, idx) => {
        const lineNo = idx + 1
        const hlClass = highlightLines.has(lineNo) ? " code-line-highlight" : ""
        return `<span class="code-line${hlClass}"><span class="code-ln" aria-hidden="true">${lineNo}</span><span class="code-content">${lineHtml || " "}</span></span>`
      })
      .join("")

    return `<div class="code-block" data-lang="${escapeHtml(displayLang)}"><div class="code-header"><span class="code-lang">${escapeHtml(displayLang)}</span><button type="button" class="code-copy-btn" data-action="copy-code" aria-label="复制代码">${COPY_ICON_SVG}<span>复制</span></button></div><pre class="shiki"><code>${numbered}</code></pre></div>`
  }

  async renderMarkdown(source: string, absPath: string, isMdx = false): Promise<RenderedMarkdown> {
    const { frontmatter, body: rawBody } = extractFrontmatter(source)
    const body = isMdx ? preprocessMdx(rawBody) : rawBody

    const toc: TocItem[] = []
    let hasMermaid = false
    let hasMath = false

    // Async code highlighting via placeholders resolved before sanitization.
    const pendingBlocks: Array<{ placeholder: string; code: string; lang: string; highlightLines: Set<number> }> = []

    const md = new MarkdownIt({
      html: true,
      linkify: true,
      typographer: false,
    })

    md.use(footnotePlugin)
    md.use(deflistPlugin)
    md.use(markPlugin)
    md.use(subPlugin)
    md.use(supPlugin)
    registerMathPlugin(md, () => {
      hasMath = true
    })
    registerMkdocsAdmonitionPlugin(md)
    registerGitHubAlertsPlugin(md)
    registerTaskListPlugin(md)
    registerHeadingCollectorPlugin(md, toc)

    md.renderer.rules.table_open = () => '<div class="table-wrap"><table>\n'
    md.renderer.rules.table_close = () => "</table></div>\n"

    md.renderer.rules.fence = (tokens, idx) => {
      const token = tokens[idx]!
      const { lang, highlightLines } = parseCodeFenceInfo(token.info)
      if (lang === "mermaid") {
        hasMermaid = true
        const escaped = escapeHtml(token.content.trim())
        return `<div class="mermaid-block"><div class="mermaid-toolbar"><span class="mermaid-label">Mermaid</span><button type="button" class="mermaid-zoom-btn" data-action="mermaid-zoom" aria-label="全屏查看图表">${ZOOM_ICON_SVG}<span>放大</span></button></div><div class="mermaid-stage"><pre class="mermaid-source"><code>${escaped}</code></pre></div></div>\n`
      }
      const placeholder = `<!--CODE_BLOCK_${pendingBlocks.length}-->`
      pendingBlocks.push({ placeholder, code: token.content, lang, highlightLines })
      return `${placeholder}\n`
    }

    let rendered = md.render(body)

    if (pendingBlocks.length > 0) {
      const highlighted = await Promise.all(
        pendingBlocks.map((b) => this.highlightCode(b.code, b.lang, b.highlightLines)),
      )
      for (let i = 0; i < pendingBlocks.length; i++) {
        rendered = rendered.replace(pendingBlocks[i]!.placeholder, highlighted[i]!)
      }
    }

    const sanitized = sanitizeHtml(rendered, SANITIZE_OPTIONS)

    const fmTitle = typeof frontmatter.title === "string" && frontmatter.title.trim() ? frontmatter.title.trim() : ""
    const firstH1 = toc.find((item) => item.level === 1)?.text ?? ""
    const title = fmTitle || firstH1 || path.basename(absPath)
    const plainText = stripTagsToPlainText(sanitized)

    return {
      html: sanitized,
      toc,
      frontmatter,
      title,
      hasMermaid,
      hasMath,
      plainText,
    }
  }

  dispose(): void {
    const p = this.highlighterPromise
    this.highlighterPromise = null
    this.loadedLangs.clear()
    if (p) {
      void p.then((hl) => hl.dispose()).catch(() => {})
    }
  }
}

const zhSegmenter = new Intl.Segmenter("zh", { granularity: "word" })

export function tokenizeText(input: string): string[] {
  const tokens = new Set<string>()
  const lowered = input.toLowerCase()

  for (const seg of zhSegmenter.segment(lowered)) {
    if (!seg.isWordLike) continue
    const word = seg.segment.trim()
    if (!word) continue
    tokens.add(word)
    // Add CJK bigrams & individual chars for reliable Chinese substring search.
    if (/[\u4e00-\u9fff]/.test(word)) {
      const chars = Array.from(word)
      for (let i = 0; i < chars.length; i++) {
        if (/[\u4e00-\u9fff]/.test(chars[i]!)) {
          tokens.add(chars[i]!)
          if (i + 1 < chars.length && /[\u4e00-\u9fff]/.test(chars[i + 1]!)) {
            tokens.add(chars[i]! + chars[i + 1]!)
          }
        }
      }
    }
  }

  for (const match of lowered.matchAll(/[a-z0-9_./-]{2,}/g)) {
    const raw = match[0]
    tokens.add(raw)
    for (const part of raw.split(/[./_-]+/)) {
      if (part.length >= 2) tokens.add(part)
    }
  }

  return Array.from(tokens)
}

export function tokenizeDocument(source: string, absPath: string, format: "md" | "html"): TokenizedDocument {
  const fallback = path.basename(absPath)
  const headings: Array<{ id: string; text: string }> = []
  let title = fallback
  let plainText = ""

  if (format === "md") {
    const { frontmatter, body } = extractFrontmatter(source)
    if (typeof frontmatter.title === "string" && frontmatter.title.trim()) {
      title = frontmatter.title.trim()
    }
    const seen = new Map<string, number>()
    let inFence = false
    const plainLines: string[] = []
    for (const line of body.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
        inFence = !inFence
        continue
      }
      if (!inFence) {
        const h = line.match(/^(#{1,4})\s+(.+?)\s*#*\s*$/)
        if (h) {
          const text = h[2]!.trim()
          const base = slugifyHeading(text)
          const count = seen.get(base) ?? 0
          seen.set(base, count + 1)
          const id = count === 0 ? base : `${base}-${count}`
          headings.push({ id, text })
          if (h[1]!.length === 1 && title === fallback) title = text
        }
      }
      plainLines.push(
        line
          .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
          .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
          .replace(/[`*_~>#]/g, " "),
      )
    }
    plainText = plainLines.join(" ").replace(/\s+/g, " ").trim()
  } else {
    const titleTag = source.match(/<title[^>]*>([^<]+)<\/title>/i)
    if (titleTag && titleTag[1]!.trim()) title = titleTag[1]!.trim()
    for (const m of source.matchAll(/<h([1-4])[^>]*>([\s\S]*?)<\/h\1>/gi)) {
      const text = stripTagsToPlainText(m[2]!)
      if (text) {
        headings.push({ id: slugifyHeading(text), text })
        if (m[1] === "1" && title === fallback) title = text
      }
    }
    plainText = stripTagsToPlainText(source)
  }

  const combined = `${title} ${headings.map((h) => h.text).join(" ")} ${plainText.slice(0, 120_000)}`
  return {
    title,
    headings,
    plainText: plainText.slice(0, 60_000),
    tokens: tokenizeText(combined),
  }
}
