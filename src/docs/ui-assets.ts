import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import path from "node:path"

const require = createRequire(import.meta.url)

let cachedKatexDist: string | null = null
let cachedMermaidFile: string | null = null

function getKatexDistDir(): string {
  if (!cachedKatexDist) {
    cachedKatexDist = path.dirname(require.resolve("katex/dist/katex.min.css"))
  }
  return cachedKatexDist
}

function getMermaidFile(): string {
  if (!cachedMermaidFile) {
    cachedMermaidFile = require.resolve("mermaid/dist/mermaid.min.js")
  }
  return cachedMermaidFile
}

export type ResolvedAsset =
  | { kind: "memory"; contentType: string; body: string }
  | { kind: "file"; contentType: string; filePath: string }

export function resolveBuiltinAsset(assetRel: string): ResolvedAsset | null {
  if (assetRel === "app.css") {
    return { kind: "memory", contentType: "text/css; charset=utf-8", body: SITE_CSS }
  }
  if (assetRel === "app.js") {
    return { kind: "memory", contentType: "application/javascript; charset=utf-8", body: SITE_JS }
  }
  if (assetRel === "katex.min.css") {
    return {
      kind: "file",
      contentType: "text/css; charset=utf-8",
      filePath: path.join(getKatexDistDir(), "katex.min.css"),
    }
  }
  if (assetRel === "mermaid.min.js") {
    return {
      kind: "file",
      contentType: "application/javascript; charset=utf-8",
      filePath: getMermaidFile(),
    }
  }
  if (assetRel.startsWith("fonts/")) {
    const fileName = assetRel.slice("fonts/".length)
    if (!/^[A-Za-z0-9_.-]+\.(woff2|woff|ttf)$/.test(fileName)) return null
    const ext = path.extname(fileName)
    const contentType = ext === ".woff2" ? "font/woff2" : ext === ".woff" ? "font/woff" : "font/ttf"
    return {
      kind: "file",
      contentType,
      filePath: path.join(getKatexDistDir(), "fonts", fileName),
    }
  }
  return null
}

// de-ai-ui compliant stylesheet:
// - 8px spatial grid, L0/L1/L2 pure neutral light/dark surfaces, single accent <= 5% area
// - No heavy card borders, concentric radii (16 -> 12 -> 8 -> 6), 1.5px linear SVG icons, 0 emoji
// - Modern CJK/Latin sans + mono stacks, mandatory tabular-nums on counts/dates/lines/tables
export const SITE_CSS = `:root {
  --l0: #F7F7F8;
  --l1: #FFFFFF;
  --l2: #EFEFF1;
  --line: rgba(15, 23, 42, 0.07);
  --line-strong: rgba(15, 23, 42, 0.12);
  --text-1: #111827;
  --text-2: #4B5563;
  --text-3: #8E95A2;
  --accent: #2E63FF;
  --accent-soft: rgba(46, 99, 255, 0.09);
  --ok-dot: #22C55E;
  --warn-stripe: #D97706;
  --warn-bg: rgba(217, 119, 6, 0.07);
  --danger-stripe: #DC2626;
  --danger-bg: rgba(220, 38, 38, 0.07);
  --tip-stripe: #059669;
  --tip-bg: rgba(5, 150, 105, 0.07);
  --info-bg: rgba(46, 99, 255, 0.06);
  --shadow-modal: 0 20px 48px rgba(15, 23, 42, 0.14);
  --shadow-card-hover: 0 2px 10px rgba(15, 23, 42, 0.05);
  --font-sans: "Plus Jakarta Sans", "Inter", "Geist", "MiSans", "PingFang SC", "HarmonyOS Sans SC", "Noto Sans SC", -apple-system, BlinkMacSystemFont, sans-serif;
  --font-mono: "JetBrains Mono", "Geist Mono", "Roboto Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  --radius-modal: 16px;
  --radius-card: 12px;
  --radius-ctrl: 8px;
  --radius-tag: 6px;
  --header-h: 56px;
  --sidebar-w: 224px;
  --toc-w: 208px;
  --article-max: 100%;
}

:root[data-theme="dark"] {
  --l0: #0C0C0D;
  --l1: #151517;
  --l2: #222225;
  --line: rgba(255, 255, 255, 0.06);
  --line-strong: rgba(255, 255, 255, 0.12);
  --text-1: #FAFAFA;
  --text-2: #A1A1AA;
  --text-3: #71717A;
  --accent: #5B82FF;
  --accent-soft: rgba(91, 130, 255, 0.13);
  --ok-dot: #34D399;
  --warn-stripe: #F59E0B;
  --warn-bg: rgba(245, 158, 11, 0.10);
  --danger-stripe: #F87171;
  --danger-bg: rgba(248, 113, 113, 0.10);
  --tip-stripe: #34D399;
  --tip-bg: rgba(52, 211, 153, 0.10);
  --info-bg: rgba(91, 130, 255, 0.10);
  --shadow-modal: 0 24px 64px rgba(0, 0, 0, 0.55);
  --shadow-card-hover: 0 4px 16px rgba(0, 0, 0, 0.25);
}

:root[data-width="compact"] {
  --article-max: 84ch;
}

* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; min-height: 100%; }
body {
  font-family: var(--font-sans);
  font-size: 15px;
  line-height: 1.7;
  color: var(--text-1);
  background: var(--l0);
  -webkit-font-smoothing: antialiased;
}

a { color: inherit; text-decoration: none; }
button, input, select { font-family: inherit; color: inherit; }
.tabular, .count, .code-ln, .doc-date, .search-count, .prose td, .prose th {
  font-variant-numeric: tabular-nums lining-nums;
}
.mono { font-family: var(--font-mono); }

.icon {
  display: inline-block;
  flex-shrink: 0;
  vertical-align: middle;
  color: var(--text-3);
  transition: color 120ms ease;
}
button:hover .icon, a:hover .icon { color: var(--text-1); }

/* Topbar (56px = 7 * 8px) */
.topbar {
  position: sticky;
  top: 0;
  z-index: 40;
  height: var(--header-h);
  background: var(--l0);
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 0 24px;
}

.topbar-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.topbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.brand {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.015em;
  color: var(--text-1);
  white-space: nowrap;
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  min-width: 32px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--radius-ctrl);
  background: transparent;
  color: var(--text-2);
  font-size: 13px;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.icon-btn:hover { background: var(--l2); color: var(--text-1); }
.icon-btn.active { background: var(--l2); color: var(--text-1); }

.menu-btn { display: none; }

.project-select-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  max-width: 320px;
}
.project-select {
  appearance: none;
  height: 32px;
  max-width: 100%;
  padding: 0 28px 0 10px;
  border: 0;
  border-radius: var(--radius-ctrl);
  background: var(--l2);
  color: var(--text-1);
  font-family: var(--font-mono);
  font-size: 12px;
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
}
.project-select-chevron {
  position: absolute;
  right: 8px;
  pointer-events: none;
}

.breadcrumbs {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  overflow: hidden;
  font-size: 13px;
  color: var(--text-2);
}
.breadcrumbs a {
  padding: 2px 6px;
  border-radius: var(--radius-tag);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 180px;
}
.breadcrumbs a:hover { background: var(--l2); color: var(--text-1); }
.breadcrumbs .crumb-sep { color: var(--text-3); user-select: none; }
.breadcrumbs .crumb-current {
  color: var(--text-1);
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.search-trigger {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 32px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--radius-ctrl);
  background: var(--l2);
  color: var(--text-2);
  font-size: 13px;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.search-trigger:hover { color: var(--text-1); }
.kbd {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 6px;
  border-radius: var(--radius-tag);
  background: var(--l1);
  color: var(--text-3);
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.02em;
}

.sync-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--radius-ctrl);
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
}
.sync-btn:hover { background: var(--l2); color: var(--text-1); }
.sync-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--ok-dot);
  flex-shrink: 0;
}
.sync-btn[data-state="paused"] .sync-dot,
.sync-btn[data-state="reconnecting"] .sync-dot { background: var(--text-3); }

/* Homepage (/) */
.home-container {
  width: 100%;
  max-width: 100%;
  margin: 0 auto;
  padding: 28px 28px 64px;
}
.home-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 24px;
  flex-wrap: wrap;
}
.home-heading {
  display: flex;
  align-items: baseline;
  gap: 12px;
}
.home-heading h1 {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.015em;
}
.count-pill {
  font-size: 13px;
  color: var(--text-3);
  font-variant-numeric: tabular-nums lining-nums;
}
.filter-input {
  height: 36px;
  width: 280px;
  max-width: 100%;
  padding: 0 12px;
  border: 0;
  border-radius: var(--radius-ctrl);
  background: var(--l1);
  color: var(--text-1);
  font-size: 13px;
  outline: none;
}
.filter-input:focus { box-shadow: 0 0 0 2px var(--accent-soft); }

.card-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}
.project-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 20px;
  border-radius: var(--radius-card);
  background: var(--l1);
  transition: background 120ms ease, box-shadow 120ms ease;
}
.project-card:hover {
  box-shadow: var(--shadow-card-hover);
}
.project-card-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.project-path {
  font-family: var(--font-mono);
  font-size: 14px;
  font-weight: 600;
  color: var(--text-1);
  word-break: break-all;
}
.card-arrow {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--radius-ctrl);
  flex-shrink: 0;
  color: var(--text-3);
  transition: background 120ms ease, color 120ms ease;
}
.project-card:hover .card-arrow {
  background: var(--l2);
  color: var(--text-1);
}
.project-docs-sub {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-3);
  word-break: break-all;
}
.project-meta {
  font-size: 13px;
  color: var(--text-2);
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.project-preview {
  color: var(--text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}

.missing-section {
  margin-top: 32px;
  padding-top: 24px;
  border-top: 1px solid var(--line);
}
.missing-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-2);
  margin: 0 0 12px;
  display: flex;
  align-items: center;
  gap: 8px;
}
.missing-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.missing-list li {
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: var(--font-mono);
  font-size: 13px;
  color: var(--text-3);
}
.dot-muted {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--text-3);
  opacity: 0.5;
  flex-shrink: 0;
}

.empty-state {
  padding: 40px 24px;
  border-radius: var(--radius-card);
  background: var(--l1);
  color: var(--text-2);
  font-size: 14px;
}
.empty-state p { margin: 0 0 8px; }
.empty-state p:last-child { margin: 0; color: var(--text-3); font-size: 13px; }

/* 3-Column Documentation Layout */
.layout {
  display: grid;
  grid-template-columns: var(--sidebar-w) minmax(0, 1fr) var(--toc-w);
  min-height: calc(100vh - var(--header-h));
}
.layout.no-toc {
  grid-template-columns: var(--sidebar-w) minmax(0, 1fr);
}

.sidebar {
  position: sticky;
  top: var(--header-h);
  z-index: 10;
  height: calc(100vh - var(--header-h));
  display: flex;
  flex-direction: column;
  min-width: 0;
  background: var(--l0);
  border-right: 1px solid var(--line);
}
.sidebar-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 16px 12px 32px;
}

.resizer {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 9px;
  z-index: 25;
  cursor: col-resize;
  touch-action: none;
  outline: none;
}
.resizer-sidebar { right: -5px; }
.resizer-toc { left: -5px; }
.resizer::after {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  width: 2px;
  transform: translateX(-50%);
  background: transparent;
  transition: background 120ms ease;
}
.resizer:hover::after,
.resizer:focus-visible::after {
  background: var(--line-strong);
}
.resizer.dragging::after {
  background: var(--accent);
}
body.is-resizing {
  cursor: col-resize !important;
  user-select: none !important;
}
body.is-resizing iframe {
  pointer-events: none !important;
}

.sidebar-filter {
  width: 100%;
  height: 32px;
  padding: 0 10px;
  margin-bottom: 12px;
  border: 0;
  border-radius: var(--radius-ctrl);
  background: var(--l2);
  color: var(--text-1);
  font-size: 13px;
  outline: none;
}
.sidebar-filter:focus { box-shadow: 0 0 0 2px var(--accent-soft); }

.tree-list {
  list-style: none;
  margin: 0;
  padding: 0;
}
.tree-children {
  list-style: none;
  margin: 2px 0 2px 10px;
  padding: 0 0 0 8px;
  border-left: 1px solid var(--line);
}
.tree-children.deep {
  margin-left: 6px;
  padding-left: 6px;
}
.tree-dir-row {
  display: flex;
  align-items: center;
  gap: 2px;
  border-radius: var(--radius-ctrl);
  min-height: 30px;
}
.tree-dir-row:hover { background: var(--l2); }
.tree-dir-row.active { background: var(--l2); }
.tree-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 0;
  background: transparent;
  cursor: pointer;
  flex-shrink: 0;
  border-radius: var(--radius-tag);
}
.tree-toggle svg { transition: transform 120ms ease; }
.tree-dir-item[data-open="true"] > .tree-dir-row > .tree-toggle svg { transform: rotate(90deg); }
.tree-dir-item[data-open="false"] > .tree-children { display: none; }

.tree-dir-link {
  flex: 1;
  min-width: 0;
  padding: 4px 6px 4px 2px;
  font-size: 13px;
  font-weight: 500;
  color: var(--text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tree-dir-row.active .tree-dir-link,
.tree-dir-link:hover { color: var(--text-1); }

.tree-file-link {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 30px;
  padding: 4px 10px 4px 12px;
  border-radius: var(--radius-ctrl);
  font-size: 13px;
  color: var(--text-2);
  transition: background 120ms ease, color 120ms ease;
}
.tree-file-link:hover { background: var(--l2); color: var(--text-1); }
.tree-file-link.active {
  background: var(--l2);
  color: var(--text-1);
  font-weight: 500;
}
.tree-file-link.active::before {
  content: "";
  position: absolute;
  left: 0;
  top: 6px;
  bottom: 6px;
  width: 2px;
  border-radius: 2px;
  background: var(--accent);
}
.tree-file-title {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tag-html {
  font-family: var(--font-mono);
  font-size: 10px;
  line-height: 16px;
  padding: 0 5px;
  border-radius: var(--radius-tag);
  background: var(--l1);
  color: var(--text-3);
  flex-shrink: 0;
  letter-spacing: 0.04em;
}

/* Main Content Surface (L1) */
.main-surface {
  background: var(--l1);
  min-width: 0;
}
.article-wrap {
  width: 100%;
  max-width: var(--article-max);
  margin: 0 auto;
  padding: 20px 24px 56px;
}

/* Live Banners (Deleted Snapshot / Pending Update) */
#live-banner-slot {
  position: sticky;
  top: calc(var(--header-h) + 8px);
  z-index: 30;
}
.status-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 14px;
  margin-bottom: 16px;
  border-radius: var(--radius-ctrl);
  font-size: 13px;
  color: var(--text-1);
  background: var(--l1);
  border: 1px solid var(--line-strong);
  border-left: 3px solid var(--warn-stripe);
  box-shadow: var(--shadow-card-hover);
}
.status-banner.info {
  border-left-color: var(--accent);
}
.status-banner-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.banner-link {
  display: inline-flex;
  align-items: center;
  height: 28px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--radius-tag);
  background: var(--l2);
  color: var(--text-1);
  font-size: 12px;
  cursor: pointer;
}
.banner-link:hover { opacity: 0.88; }

.article-meta-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 16px;
  min-height: 28px;
}
.frontmatter-tags {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.fm-tag {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: var(--radius-tag);
  background: var(--l2);
  color: var(--text-2);
}
.doc-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}
.action-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--radius-ctrl);
  background: var(--l2);
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}
.action-pill:hover { color: var(--text-1); }

/* Mobile/Medium TOC bar */
.toc-inline {
  display: none;
  margin-bottom: 16px;
  border-radius: var(--radius-ctrl);
  background: var(--l0);
  padding: 8px 12px;
}
.toc-inline summary {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-2);
  cursor: pointer;
}

/* Right TOC */
.toc-aside {
  position: sticky;
  top: var(--header-h);
  z-index: 10;
  height: calc(100vh - var(--header-h));
  display: flex;
  flex-direction: column;
  min-width: 0;
  background: var(--l0);
  border-left: 1px solid var(--line);
}
.toc-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 24px 16px 32px;
}
.toc-title {
  margin: 0 0 12px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-3);
}
.toc-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.toc-link {
  display: block;
  padding: 3px 8px;
  border-left: 2px solid transparent;
  font-size: 13px;
  line-height: 1.45;
  color: var(--text-2);
  overflow-wrap: anywhere;
  word-break: break-word;
  transition: color 120ms ease, border-color 120ms ease;
}
.toc-link:hover { color: var(--text-1); }
.toc-link.active {
  color: var(--accent);
  border-left-color: var(--accent);
  font-weight: 500;
}
.toc-link[data-level="3"] { padding-left: 18px; font-size: 12px; }
.toc-link[data-level="4"] { padding-left: 28px; font-size: 12px; }

/* Markdown Prose Typography */
.prose h1 {
  margin: 0 0 20px;
  font-size: 28px;
  line-height: 1.25;
  font-weight: 600;
  letter-spacing: -0.02em;
}
.prose h2 {
  margin: 32px 0 12px;
  padding-top: 8px;
  font-size: 20px;
  line-height: 1.35;
  font-weight: 600;
  letter-spacing: -0.015em;
  border-top: 1px solid var(--line);
}
.prose h3 { margin: 24px 0 8px; font-size: 16px; font-weight: 600; }
.prose h4 { margin: 20px 0 8px; font-size: 15px; font-weight: 600; color: var(--text-2); }
.prose h1, .prose h2, .prose h3, .prose h4, .prose h5, .prose h6 { scroll-margin-top: calc(var(--header-h) + 16px); }
.heading-anchor {
  margin-left: 8px;
  color: var(--text-3);
  opacity: 0;
  font-weight: 400;
  transition: opacity 120ms ease;
}
.prose h1:hover .heading-anchor,
.prose h2:hover .heading-anchor,
.prose h3:hover .heading-anchor,
.prose h4:hover .heading-anchor { opacity: 1; }

.prose p { margin: 0 0 16px; color: var(--text-1); }
.prose a { color: var(--accent); text-decoration: none; }
.prose a:hover { text-decoration: underline; }
.prose ul, .prose ol { margin: 0 0 16px; padding-left: 24px; }
.prose li { margin: 4px 0; }
.prose li.task-list-item { list-style: none; margin-left: -20px; }
.task-list-checkbox { margin-right: 6px; accent-color: var(--accent); }
.prose hr { border: 0; border-top: 1px solid var(--line); margin: 24px 0; }
.prose blockquote {
  margin: 16px 0;
  padding: 8px 16px;
  border-left: 2px solid var(--line-strong);
  color: var(--text-2);
  background: var(--l0);
  border-radius: 0 var(--radius-ctrl) var(--radius-ctrl) 0;
}
.prose blockquote > :last-child { margin-bottom: 0; }
.prose img { max-width: 100%; height: auto; border-radius: var(--radius-ctrl); }
.prose :not(pre) > code {
  font-family: var(--font-mono);
  font-size: 0.88em;
  padding: 2px 6px;
  border-radius: var(--radius-tag);
  background: var(--l2);
}
.prose kbd {
  font-family: var(--font-mono);
  font-size: 12px;
  padding: 1px 6px;
  border-radius: var(--radius-tag);
  background: var(--l2);
  color: var(--text-1);
}
.prose mark {
  background: var(--accent-soft);
  color: var(--text-1);
  padding: 0 4px;
  border-radius: 4px;
}
.table-wrap {
  width: 100%;
  overflow-x: auto;
  margin: 16px 0;
}
.prose table {
  width: 100%;
  border-collapse: collapse;
  display: table;
  margin: 0;
  font-size: 14px;
}
.prose th, .prose td {
  padding: 8px 12px;
  border-bottom: 1px solid var(--line);
  text-align: left;
}
.prose th {
  font-weight: 600;
  font-size: 12px;
  color: var(--text-2);
  background: var(--l0);
}

/* Admonitions (no 4-side box cage, left 2px stripe + soft fill) */
.admonition {
  margin: 16px 0;
  padding: 12px 16px;
  border-radius: var(--radius-ctrl);
  border-left: 2px solid var(--accent);
  background: var(--info-bg);
}
.admonition-tip { border-left-color: var(--tip-stripe); background: var(--tip-bg); }
.admonition-warning { border-left-color: var(--warn-stripe); background: var(--warn-bg); }
.admonition-danger { border-left-color: var(--danger-stripe); background: var(--danger-bg); }
.admonition-title {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--text-2);
  margin-bottom: 6px;
}
details.admonition > summary.admonition-title { cursor: pointer; }
.admonition-body > :last-child { margin-bottom: 0; }

/* Code Blocks (L2 neutral surface, no fake traffic lights) */
.code-block {
  margin: 16px 0;
  border-radius: var(--radius-card);
  background: var(--l2);
  overflow: hidden;
}
.code-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 12px;
  border-bottom: 1px solid var(--line);
  font-size: 12px;
  color: var(--text-3);
}
.code-lang { font-family: var(--font-mono); }
.code-copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--radius-tag);
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}
.code-copy-btn:hover { background: var(--l1); color: var(--text-1); }
.code-block pre.shiki {
  margin: 0;
  padding: 12px 0;
  overflow-x: auto;
  font-family: var(--font-mono);
  font-size: 13px;
  line-height: 1.45;
  background: transparent !important;
}
.code-block pre.shiki code { display: block; padding: 0; background: transparent; }
.code-line { display: flex; align-items: baseline; padding: 0 16px 0 0; min-width: max-content; }
.code-line-highlight { background: var(--accent-soft); }
.code-ln {
  width: 36px;
  padding-right: 10px;
  text-align: right;
  color: var(--text-3);
  user-select: none;
  flex-shrink: 0;
  opacity: 0.7;
}
.code-content { white-space: pre; flex: 1; }
.shiki span[style*="--shiki-light"] { color: var(--shiki-light); }
:root[data-theme="dark"] .shiki span[style*="--shiki-dark"] { color: var(--shiki-dark); }

/* KaTeX Math */
.math-block {
  margin: 16px 0;
  padding: 8px 0;
  overflow-x: auto;
  text-align: center;
}

/* Mermaid Neutral Surface + Zoom Lightbox */
.mermaid-block {
  margin: 16px 0;
  border-radius: var(--radius-card);
  background: var(--l0);
  overflow: hidden;
}
.mermaid-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 12px;
  border-bottom: 1px solid var(--line);
  font-size: 12px;
  color: var(--text-3);
}
.mermaid-zoom-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--radius-tag);
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}
.mermaid-zoom-btn:hover { background: var(--l2); color: var(--text-1); }
.mermaid-stage {
  padding: 16px;
  overflow-x: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
}
.mermaid-stage svg { max-width: 100%; height: auto; cursor: zoom-in; }
.mermaid-source {
  margin: 0;
  width: 100%;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-2);
  white-space: pre-wrap;
}
.mermaid-note {
  align-self: flex-start;
  margin-bottom: 8px;
  font-size: 12px;
  color: var(--text-3);
}

/* Prev / Next Navigation */
.pager {
  margin-top: 40px;
  padding-top: 20px;
  border-top: 1px solid var(--line);
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}
.pager-link {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px 16px;
  border-radius: var(--radius-card);
  background: var(--l0);
  transition: background 120ms ease;
}
.pager-link:hover { background: var(--l2); }
.pager-link.next { text-align: right; grid-column: 2; }
.pager-label { font-size: 12px; color: var(--text-3); }
.pager-title { font-size: 14px; font-weight: 500; color: var(--text-1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* Directory Index Page */
.dir-section-title {
  margin: 24px 0 12px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-2);
}
.dir-file-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dir-file-row {
  display: grid;
  grid-template-columns: minmax(140px, 1fr) minmax(0, 2fr) auto;
  gap: 12px;
  align-items: center;
  padding: 10px 12px;
  border-radius: var(--radius-ctrl);
  transition: background 120ms ease;
}
.dir-file-row:hover { background: var(--l0); }
.dir-file-name { font-family: var(--font-mono); font-size: 13px; color: var(--text-1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dir-file-title { font-size: 13px; color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.doc-date { font-family: var(--font-mono); font-size: 12px; color: var(--text-3); }

/* HTML Document Shell (Full-height iframe) */
.html-shell {
  display: flex;
  flex-direction: column;
  height: calc(100vh - var(--header-h));
  background: var(--l1);
}
.html-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--line);
  background: var(--l0);
  font-size: 12px;
}
.html-bar-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.html-bar-path {
  font-family: var(--font-mono);
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.html-iframe {
  flex: 1;
  width: 100%;
  border: 0;
  background: #FFFFFF;
}

/* Search Modal (Cmd K) & Lightbox Modal */
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  background: rgba(12, 12, 13, 0.48);
  display: none;
  align-items: flex-start;
  justify-content: center;
  padding: 80px 16px 32px;
}
.modal-backdrop.open { display: flex; }
.search-modal {
  width: 100%;
  max-width: 640px;
  border-radius: var(--radius-modal);
  background: var(--l1);
  box-shadow: var(--shadow-modal);
  overflow: hidden;
  display: flex;
  flex-direction: column;
  max-height: calc(100vh - 140px);
}
.search-input-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--line);
}
.search-modal-input {
  flex: 1;
  border: 0;
  background: transparent;
  font-size: 15px;
  color: var(--text-1);
  outline: none;
}
.search-scope-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--line);
  background: var(--l0);
  font-size: 12px;
  color: var(--text-2);
}
.scope-pill {
  height: 24px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--radius-tag);
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}
.scope-pill.active {
  background: var(--l1);
  color: var(--text-1);
  font-weight: 500;
}
.search-results {
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.search-hit {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border-radius: var(--radius-ctrl);
  border-left: 2px solid transparent;
}
.search-hit.selected, .search-hit:hover {
  background: var(--l2);
  border-left-color: var(--accent);
}
.search-hit-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.search-hit-title { font-size: 14px; font-weight: 500; color: var(--text-1); }
.search-hit-path { font-family: var(--font-mono); font-size: 12px; color: var(--text-3); }
.search-hit-snippet { font-size: 13px; color: var(--text-2); line-height: 1.5; }
.search-hit-snippet mark { background: var(--accent-soft); color: var(--text-1); padding: 0 3px; border-radius: 3px; }
.search-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 16px;
  border-top: 1px solid var(--line);
  background: var(--l0);
  font-size: 12px;
  color: var(--text-3);
}

.lightbox-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
  background: rgba(12, 12, 13, 0.72);
  display: none;
  flex-direction: column;
}
.lightbox-backdrop.open { display: flex; }
.lightbox-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 20px;
  background: var(--l1);
  border-bottom: 1px solid var(--line);
  font-size: 13px;
}
.lightbox-canvas {
  flex: 1;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: grab;
  background: var(--l0);
}
.lightbox-canvas:active { cursor: grabbing; }
.lightbox-inner { transform-origin: center center; transition: transform 60ms linear; }

/* Responsive Breakpoints */
@media (max-width: 1279px) {
  .layout { grid-template-columns: var(--sidebar-w) minmax(0, 1fr); }
  .toc-aside { display: none; }
  .toc-inline { display: block; }
}
@media (max-width: 899px) {
  .topbar { padding: 0 12px; }
  .menu-btn { display: inline-flex; }
  .layout, .layout.no-toc { grid-template-columns: minmax(0, 1fr); }
  .sidebar {
    position: fixed;
    left: 0;
    top: var(--header-h);
    width: min(300px, 84vw);
    z-index: 60;
    transform: translateX(-100%);
    transition: transform 160ms ease;
    box-shadow: var(--shadow-modal);
  }
  .sidebar.open { transform: translateX(0); }
  .resizer { display: none; }
  .article-wrap { padding: 20px 16px 48px; }
  .card-grid { grid-template-columns: minmax(0, 1fr); }
  .project-select-wrap { max-width: 160px; }
}
`

export const SITE_JS = `(() => {
  const root = document.documentElement;
  const page = window.__DOCS_PAGE__ || {};
  const assetVer = page.assetVer || "v1";

  function getTheme() {
    return root.getAttribute("data-theme") === "dark" ? "dark" : "light";
  }

  function applyTheme(theme) {
    root.setAttribute("data-theme", theme);
    try { localStorage.setItem("docs.theme", theme); } catch {}
    renderAllMermaid(true);
  }

  const themeBtn = document.querySelector('[data-action="toggle-theme"]');
  if (themeBtn) {
    themeBtn.addEventListener("click", () => {
      applyTheme(getTheme() === "dark" ? "light" : "dark");
    });
  }

  const widthBtn = document.querySelector('[data-action="toggle-width"]');
  if (widthBtn) {
    widthBtn.addEventListener("click", () => {
      const next = root.getAttribute("data-width") === "compact" ? "full" : "compact";
      root.setAttribute("data-width", next);
      try { localStorage.setItem("docs.width", next); } catch {}
    });
  }

  const menuBtn = document.querySelector('[data-action="toggle-sidebar"]');
  const sidebarEl = document.getElementById("docs-sidebar");
  if (menuBtn && sidebarEl) {
    menuBtn.addEventListener("click", () => sidebarEl.classList.toggle("open"));
  }

  // Resizable sidebar & TOC panels (drag edge, double-click reset, keyboard arrows, persisted)
  function wireResizer(opts) {
    const handle = document.getElementById(opts.handleId);
    const panel = document.getElementById(opts.panelId);
    if (!handle || !panel) return;

    function clampWidth(raw) {
      const other = opts.otherPanelId ? document.getElementById(opts.otherPanelId) : null;
      const otherW = other && getComputedStyle(other).display !== "none" ? other.getBoundingClientRect().width : 0;
      const maxByViewport = Math.max(opts.min, window.innerWidth - otherW - 360);
      const upper = Math.min(opts.max, maxByViewport);
      return Math.round(Math.min(upper, Math.max(opts.min, raw)));
    }

    function applyWidth(px, persist) {
      const clamped = clampWidth(px);
      root.style.setProperty(opts.cssVar, clamped + "px");
      handle.setAttribute("aria-valuenow", String(clamped));
      handle.setAttribute("aria-valuemin", String(opts.min));
      handle.setAttribute("aria-valuemax", String(opts.max));
      if (persist) {
        try { localStorage.setItem(opts.storageKey, String(clamped)); } catch {}
      }
      return clamped;
    }

    function resetWidth() {
      root.style.removeProperty(opts.cssVar);
      try { localStorage.removeItem(opts.storageKey); } catch {}
      handle.setAttribute("aria-valuenow", String(opts.defaultWidth));
    }

    function syncCurrentWidth() {
      if (window.innerWidth <= 899) return;
      let saved = null;
      try {
        const raw = localStorage.getItem(opts.storageKey);
        if (raw !== null) {
          const n = parseInt(raw, 10);
          if (!Number.isNaN(n)) saved = n;
        }
      } catch {}
      if (saved !== null) applyWidth(saved, false);
      else handle.setAttribute("aria-valuenow", String(Math.round(panel.getBoundingClientRect().width) || opts.defaultWidth));
    }
    syncCurrentWidth();
    window.addEventListener("resize", syncCurrentWidth);

    let activePointerId = null;
    let startX = 0;
    let startW = 0;
    let lastApplied = opts.defaultWidth;

    function finishDrag() {
      if (activePointerId === null) return;
      activePointerId = null;
      handle.classList.remove("dragging");
      document.body.classList.remove("is-resizing");
      applyWidth(lastApplied, true);
    }

    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || window.innerWidth <= 899) return;
      e.preventDefault();
      activePointerId = e.pointerId;
      startX = e.clientX;
      startW = panel.getBoundingClientRect().width;
      lastApplied = startW;
      handle.classList.add("dragging");
      document.body.classList.add("is-resizing");
      try { handle.setPointerCapture(e.pointerId); } catch {}
    });

    window.addEventListener("pointermove", (e) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      const delta = opts.side === "left" ? (e.clientX - startX) : (startX - e.clientX);
      lastApplied = applyWidth(startW + delta, false);
    });

    window.addEventListener("pointerup", (e) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      finishDrag();
    });

    window.addEventListener("pointercancel", (e) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      finishDrag();
    });

    handle.addEventListener("dblclick", (e) => {
      e.preventDefault();
      resetWidth();
    });

    handle.addEventListener("keydown", (e) => {
      const cur = panel.getBoundingClientRect().width;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        applyWidth(opts.side === "left" ? cur - 16 : cur + 16, true);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        applyWidth(opts.side === "left" ? cur + 16 : cur - 16, true);
      } else if (e.key === "Home") {
        e.preventDefault();
        resetWidth();
      }
    });
  }

  wireResizer({
    handleId: "sidebar-resizer",
    panelId: "docs-sidebar",
    otherPanelId: "docs-toc",
    cssVar: "--sidebar-w",
    storageKey: "docs.sidebarWidth",
    side: "left",
    min: 160,
    max: 560,
    defaultWidth: 224,
  });
  wireResizer({
    handleId: "toc-resizer",
    panelId: "docs-toc",
    otherPanelId: "docs-sidebar",
    cssVar: "--toc-w",
    storageKey: "docs.tocWidth",
    side: "right",
    min: 160,
    max: 440,
    defaultWidth: 208,
  });

  const projectSelect = document.getElementById("project-switcher");
  if (projectSelect) {
    projectSelect.addEventListener("change", (e) => {
      const target = e.target.value;
      if (target) window.location.href = target;
    });
  }

  // Homepage project filter
  const homeFilter = document.getElementById("home-filter");
  if (homeFilter) {
    homeFilter.addEventListener("input", () => {
      const q = homeFilter.value.trim().toLowerCase();
      document.querySelectorAll("[data-project-card]").forEach((card) => {
        const dir = (card.getAttribute("data-project-dir") || "").toLowerCase();
        card.style.display = !q || dir.includes(q) ? "" : "none";
      });
    });
  }

  // Sidebar tree folding & filtering
  function collapseStorageKey() {
    return "docs.fold:" + (page.projectDir || "");
  }
  function loadFoldState() {
    try { return JSON.parse(localStorage.getItem(collapseStorageKey()) || "{}"); } catch { return {}; }
  }
  function saveFoldState(map) {
    try { localStorage.setItem(collapseStorageKey(), JSON.stringify(map)); } catch {}
  }

  function wireSidebarTree() {
    const foldMap = loadFoldState();
    document.querySelectorAll(".tree-dir-item[data-rel]").forEach((li) => {
      const rel = li.getAttribute("data-rel");
      if (rel && Object.prototype.hasOwnProperty.call(foldMap, rel) && li.getAttribute("data-has-active") !== "true") {
        li.setAttribute("data-open", foldMap[rel] ? "true" : "false");
      }
      const btn = li.querySelector(":scope > .tree-dir-row > .tree-toggle");
      if (btn && !btn.dataset.wired) {
        btn.dataset.wired = "1";
        btn.addEventListener("click", () => {
          const next = li.getAttribute("data-open") !== "true";
          li.setAttribute("data-open", next ? "true" : "false");
          const cur = loadFoldState();
          if (rel) cur[rel] = next;
          saveFoldState(cur);
        });
      }
    });
  }
  wireSidebarTree();

  function highlightCurrentFile() {
    sidebarEl.querySelectorAll(".tree-file-link").forEach((link) => {
      link.classList.toggle("active", link.dataset.rel === page.relPath);
    });
    sidebarEl.querySelectorAll(".tree-dir-item").forEach((dir) => {
      const active = page.relPath.startsWith(dir.dataset.rel + "/");
      dir.dataset.hasActive = String(active);
      if (active) dir.dataset.open = "true";
    });
  }

  const sidebarFilter = document.getElementById("sidebar-filter");
  function applySidebarFilter() {
    if (!sidebarFilter) return;
    const q = sidebarFilter.value.trim().toLowerCase();
    document.querySelectorAll(".tree-file-item").forEach((li) => {
      const hay = ((li.getAttribute("data-search") || "")).toLowerCase();
      li.style.display = !q || hay.includes(q) ? "" : "none";
    });
    document.querySelectorAll(".tree-dir-item").forEach((li) => {
      if (!q) {
        li.style.display = "";
        return;
      }
      const anyVisible = Array.from(li.querySelectorAll(".tree-file-item")).some((f) => f.style.display !== "none");
      li.style.display = anyVisible ? "" : "none";
      if (anyVisible) li.setAttribute("data-open", "true");
    });
  }
  if (sidebarFilter) sidebarFilter.addEventListener("input", applySidebarFilter);

  // Code copy + Raw MD copy
  document.addEventListener("click", async (e) => {
    const copyBtn = e.target.closest('[data-action="copy-code"]');
    if (copyBtn) {
      const block = copyBtn.closest(".code-block");
      const lines = block ? Array.from(block.querySelectorAll(".code-content")).map((el) => el.textContent || "") : [];
      try {
        await navigator.clipboard.writeText(lines.join("\\n"));
        const label = copyBtn.querySelector("span");
        if (label) {
          label.textContent = "已复制";
          setTimeout(() => { label.textContent = "复制"; }, 1400);
        }
      } catch {}
      return;
    }

    const copyMdBtn = e.target.closest('[data-action="copy-md"]');
    if (copyMdBtn && page.rawUrl) {
      try {
        const resp = await fetch(page.rawUrl);
        if (resp.ok) {
          await navigator.clipboard.writeText(await resp.text());
          copyMdBtn.textContent = "已复制源码";
          setTimeout(() => { copyMdBtn.textContent = "复制 MD"; }, 1400);
        }
      } catch {}
      return;
    }

    const zoomBtn = e.target.closest('[data-action="mermaid-zoom"]');
    if (zoomBtn) {
      const block = zoomBtn.closest(".mermaid-block");
      const svg = block && block.querySelector(".mermaid-stage svg");
      if (svg) openLightbox(svg);
      return;
    }

    const clickedSvg = e.target.closest(".mermaid-stage svg");
    if (clickedSvg) {
      openLightbox(clickedSvg);
    }
  });

  // Mermaid custom neutral theme (de-ai-ui) + resilient error fallback + lightbox
  let mermaidLoaded = null;
  let mermaidCounter = 0;
  const lastValidMermaidSvg = new Map();

  function loadMermaid() {
    if (window.mermaid) return Promise.resolve(window.mermaid);
    if (mermaidLoaded) return mermaidLoaded;
    mermaidLoaded = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "/_assets/" + assetVer + "/mermaid.min.js";
      script.onload = () => resolve(window.mermaid);
      script.onerror = reject;
      document.head.appendChild(script);
    });
    return mermaidLoaded;
  }

  function mermaidThemeVars() {
    const dark = getTheme() === "dark";
    return dark
      ? {
          background: "#151517",
          primaryColor: "#222225",
          primaryTextColor: "#FAFAFA",
          primaryBorderColor: "#3F3F46",
          lineColor: "#71717A",
          secondaryColor: "#18181B",
          tertiaryColor: "#151517",
          edgeLabelBackground: "#151517",
          clusterBkg: "#18181B",
          clusterBorder: "#2E2E32",
          fontFamily: "var(--font-sans)",
        }
      : {
          background: "#FFFFFF",
          primaryColor: "#FFFFFF",
          primaryTextColor: "#111827",
          primaryBorderColor: "#CBD5E1",
          lineColor: "#64748B",
          secondaryColor: "#F7F7F8",
          tertiaryColor: "#EFEFF1",
          edgeLabelBackground: "#F7F7F8",
          clusterBkg: "#F7F7F8",
          clusterBorder: "#E2E8F0",
          fontFamily: "var(--font-sans)",
        };
  }

  async function renderAllMermaid(force) {
    const blocks = Array.from(document.querySelectorAll(".mermaid-block"));
    if (blocks.length === 0) return;
    let m;
    try { m = await loadMermaid(); } catch { return; }
    if (!m) return;
    m.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "base",
      themeVariables: mermaidThemeVars(),
      suppressErrorRendering: true,
    });
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      if (!block.isConnected) continue;
      const stage = block.querySelector(".mermaid-stage");
      const srcEl = block.querySelector(".mermaid-source code");
      if (!stage || !srcEl) continue;
      const source = srcEl.textContent || "";
      if (!force && block.dataset.renderedTheme === getTheme() && block.dataset.renderedSrc === source) continue;
      try {
        const id = "mmd-" + (++mermaidCounter);
        const { svg } = await m.render(id, source);
        if (!block.isConnected) continue;
        lastValidMermaidSvg.set(i, svg);
        stage.innerHTML = svg + '<pre class="mermaid-source" hidden><code></code></pre>';
        stage.querySelector("code").textContent = source;
        block.dataset.renderedTheme = getTheme();
        block.dataset.renderedSrc = source;
      } catch {
        // Intermediate state during AI edit: preserve previous valid SVG or show quiet source fallback.
        const prevSvg = lastValidMermaidSvg.get(i);
        if (prevSvg) {
          stage.innerHTML = '<div class="mermaid-note">图表正在编辑，暂保留上一版本</div>' + prevSvg + '<pre class="mermaid-source" hidden><code></code></pre>';
          stage.querySelector("code").textContent = source;
        } else {
          stage.innerHTML = '<div class="mermaid-note">图表语法未完成</div><pre class="mermaid-source"><code></code></pre>';
          stage.querySelector("code").textContent = source;
        }
      }
    }
  }
  renderAllMermaid(false);

  // Lightbox Pan & Zoom
  const lightbox = document.getElementById("mermaid-lightbox");
  const lightboxInner = document.getElementById("lightbox-inner");
  const lightboxCanvas = document.getElementById("lightbox-canvas");
  let lbScale = 1, lbX = 0, lbY = 0, dragging = false, startX = 0, startY = 0;

  function updateLightboxTransform() {
    if (lightboxInner) lightboxInner.style.transform = "translate(" + lbX + "px," + lbY + "px) scale(" + lbScale + ")";
  }
  function openLightbox(svgEl) {
    if (!lightbox || !lightboxInner) return;
    lightboxInner.innerHTML = "";
    lightboxInner.appendChild(svgEl.cloneNode(true));
    lbScale = 1; lbX = 0; lbY = 0;
    updateLightboxTransform();
    lightbox.classList.add("open");
  }
  function closeLightbox() {
    if (lightbox) lightbox.classList.remove("open");
    flushPendingIfIdle();
  }
  if (lightbox) {
    lightbox.querySelector('[data-action="lightbox-close"]')?.addEventListener("click", closeLightbox);
    lightbox.querySelector('[data-action="lightbox-reset"]')?.addEventListener("click", () => {
      lbScale = 1; lbX = 0; lbY = 0; updateLightboxTransform();
    });
    lightboxCanvas?.addEventListener("wheel", (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      lbScale = Math.min(6, Math.max(0.3, lbScale * factor));
      updateLightboxTransform();
    }, { passive: false });
    lightboxCanvas?.addEventListener("mousedown", (e) => {
      dragging = true; startX = e.clientX - lbX; startY = e.clientY - lbY;
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      lbX = e.clientX - startX; lbY = e.clientY - startY;
      updateLightboxTransform();
    });
    window.addEventListener("mouseup", () => { dragging = false; });
  }

  // Active TOC spy
  let tocObserver = null;
  function wireTocSpy() {
    if (tocObserver) {
      tocObserver.disconnect();
      tocObserver = null;
    }
    const links = Array.from(document.querySelectorAll(".toc-aside .toc-link"));
    if (links.length === 0) return;
    const headings = links
      .map((a) => document.getElementById(decodeURIComponent((a.getAttribute("href") || "").slice(1))))
      .filter(Boolean);
    if (headings.length === 0) return;
    tocObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const id = entry.target.id;
          links.forEach((l) => l.classList.toggle("active", l.getAttribute("href") === "#" + encodeURIComponent(id) || l.getAttribute("href") === "#" + id));
        }
      }
    }, { rootMargin: "-64px 0px -75% 0px", threshold: 0 });
    headings.forEach((h) => tocObserver.observe(h));
  }
  wireTocSpy();

  // Cmd K Search Modal
  const searchBackdrop = document.getElementById("search-backdrop");
  const searchInput = document.getElementById("search-modal-input");
  const searchResultsEl = document.getElementById("search-results");
  const searchCountEl = document.getElementById("search-count");
  let searchScope = page.projectDir ? "project" : "all";
  let searchHits = [];
  let selectedIdx = 0;
  let searchTimer = null;

  function renderScopePills() {
    document.querySelectorAll("[data-search-scope]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-search-scope") === searchScope);
    });
  }
  function openSearch() {
    if (!searchBackdrop || !searchInput) return;
    searchBackdrop.classList.add("open");
    renderScopePills();
    searchInput.focus();
    searchInput.select();
  }
  function closeSearch() {
    if (searchBackdrop) searchBackdrop.classList.remove("open");
  }
  function renderSearchHits() {
    if (!searchResultsEl) return;
    if (searchCountEl) searchCountEl.textContent = searchHits.length + " 条结果";
    if (!searchInput.value.trim()) {
      searchResultsEl.innerHTML = '<div style="padding:20px;color:var(--text-3);font-size:13px;">输入关键词检索文档标题与正文</div>';
      return;
    }
    if (searchHits.length === 0) {
      searchResultsEl.innerHTML = '<div style="padding:20px;color:var(--text-3);font-size:13px;">未找到匹配文档</div>';
      return;
    }
    searchResultsEl.innerHTML = searchHits.map((hit, idx) => {
      const href = "/p" + hit.projectDir + "/docs/" + hit.relPath.split("/").map(encodeURIComponent).join("/") + (hit.heading ? "#" + encodeURIComponent(hit.heading.id) : "");
      const tag = hit.format === "html" ? "HTML" : "MD";
      return '<a class="search-hit' + (idx === selectedIdx ? " selected" : "") + '" href="' + href + '">' +
        '<div class="search-hit-top"><span class="search-hit-title"></span><span class="tag-html">' + tag + '</span></div>' +
        '<div class="search-hit-path"></div>' +
        '<div class="search-hit-snippet">' + hit.snippetHtml + '</div>' +
      '</a>';
    }).join("");
    searchResultsEl.querySelectorAll(".search-hit").forEach((el, idx) => {
      const hit = searchHits[idx];
      el.querySelector(".search-hit-title").textContent = hit.title;
      el.querySelector(".search-hit-path").textContent = hit.projectDir + " / " + hit.relPath + (hit.heading ? "  #" + hit.heading.text : "");
    });
  }
  async function runSearch() {
    const q = searchInput ? searchInput.value.trim() : "";
    if (!q) { searchHits = []; selectedIdx = 0; renderSearchHits(); return; }
    const params = new URLSearchParams({ q });
    if (searchScope === "project" && page.projectDir) params.set("project", page.projectDir);
    try {
      const resp = await fetch("/_api/search?" + params.toString());
      if (!resp.ok) return;
      const data = await resp.json();
      searchHits = data.hits || [];
      selectedIdx = 0;
      renderSearchHits();
    } catch {}
  }

  document.querySelectorAll('[data-action="open-search"]').forEach((b) => b.addEventListener("click", openSearch));
  searchBackdrop?.addEventListener("click", (e) => { if (e.target === searchBackdrop) closeSearch(); });
  document.querySelectorAll("[data-search-scope]").forEach((btn) => {
    btn.addEventListener("click", () => {
      searchScope = btn.getAttribute("data-search-scope") || "all";
      renderScopePills();
      runSearch();
    });
  });
  searchInput?.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 120);
  });

  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (searchBackdrop?.classList.contains("open")) closeSearch();
      else openSearch();
      return;
    }
    if (e.key === "Escape") {
      if (lightbox?.classList.contains("open")) closeLightbox();
      else if (searchBackdrop?.classList.contains("open")) closeSearch();
      else if (sidebarEl?.classList.contains("open")) sidebarEl.classList.remove("open");
      return;
    }
    if (!searchBackdrop?.classList.contains("open")) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (searchHits.length > 0) { selectedIdx = (selectedIdx + 1) % searchHits.length; renderSearchHits(); }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (searchHits.length > 0) { selectedIdx = (selectedIdx - 1 + searchHits.length) % searchHits.length; renderSearchHits(); }
    } else if (e.key === "Tab" && page.projectDir) {
      e.preventDefault();
      searchScope = searchScope === "project" ? "all" : "project";
      renderScopePills();
      runSearch();
    } else if (e.key === "Enter" && searchHits[selectedIdx]) {
      e.preventDefault();
      const active = searchResultsEl?.querySelectorAll(".search-hit")[selectedIdx];
      active?.click();
    }
  });

  // Live Sync (SSE) with reconnect resync, sequence guards, and intermediate/deletion protection
  const syncBtn = document.querySelector('[data-action="toggle-sync"]');
  let syncPaused = false;
  try { syncPaused = localStorage.getItem("docs.syncPaused") === "1"; } catch {}
  let pendingUpdate = false;
  let currentTreeHash = page.treeHash || "";
  let docFetchSeq = 0;
  let docFetchController = null;
  let docRetryTimer = null;
  let selectionTimer = null;

  function setSyncIndicator(state, label) {
    if (!syncBtn) return;
    syncBtn.setAttribute("data-state", state);
    const labelEl = syncBtn.querySelector(".sync-label");
    if (labelEl) labelEl.textContent = label;
  }

  function removeBanner(id) {
    const el = document.getElementById(id);
    if (el) el.remove();
  }

  function showPendingBanner() {
    const host = document.getElementById("live-banner-slot");
    if (!host || document.getElementById("banner-pending")) return;
    const div = document.createElement("div");
    div.id = "banner-pending";
    div.className = "status-banner info";
    div.innerHTML = '<span>文档已更新</span><div class="status-banner-actions"><button type="button" class="banner-link" id="apply-pending-btn">点击应用</button></div>';
    host.prepend(div);
    document.getElementById("apply-pending-btn")?.addEventListener("click", () => {
      removeBanner("banner-pending");
      pendingUpdate = false;
      void fetchAndPatchDoc({ conditional: false });
    });
  }

  function showDeletedBanner(nearestDir) {
    const host = document.getElementById("live-banner-slot");
    if (!host) return;
    removeBanner("banner-pending");
    removeBanner("banner-deleted");
    const parentUrl = "/p" + page.projectDir + "/docs/" + (nearestDir ? nearestDir.split("/").map(encodeURIComponent).join("/") + "/" : "");
    const homeUrl = "/p" + page.projectDir + "/docs/";
    const div = document.createElement("div");
    div.id = "banner-deleted";
    div.className = "status-banner";
    div.innerHTML = '<span>该文件已从磁盘移除 · 当前展示最后一次快照</span><div class="status-banner-actions">' +
      '<a class="banner-link" href="' + parentUrl + '">返回上级目录</a>' +
      '<a class="banner-link" href="' + homeUrl + '">项目首页</a></div>';
    host.prepend(div);
  }

  function isUserBusyReading() {
    if (syncPaused) return true;
    if (lightbox?.classList.contains("open")) return true;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return true;
    return false;
  }

  function flushPendingIfIdle() {
    if (!pendingUpdate || isUserBusyReading()) return;
    pendingUpdate = false;
    removeBanner("banner-pending");
    void fetchAndPatchDoc({ conditional: true });
  }

  document.addEventListener("selectionchange", () => {
    if (!pendingUpdate) return;
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(flushPendingIfIdle, 180);
  });

  function cancelDocFetch() {
    if (docRetryTimer) { clearTimeout(docRetryTimer); docRetryTimer = null; }
    if (docFetchController) { try { docFetchController.abort(); } catch {} }
    docFetchSeq++;
  }

  function patchMarkdown(data, scrollY) {
    if (data.version) page.docVersion = data.version;
    removeBanner("banner-deleted");
    removeBanner("banner-pending");
    const articleEl = document.getElementById("doc-article-body");
    if (articleEl && typeof data.html === "string") {
      articleEl.innerHTML = data.html || '<p style="color:var(--text-3);">文档内容为空</p>';
    }
    const fmSlot = document.getElementById("doc-frontmatter-slot");
    if (fmSlot && typeof data.frontmatterHtml === "string") {
      fmSlot.innerHTML = data.frontmatterHtml;
    }
    const tocEl = document.getElementById("doc-toc-list");
    const tocInlineEl = document.getElementById("doc-toc-inline-list");
    if (typeof data.tocHtml === "string") {
      if (tocEl) tocEl.innerHTML = data.tocHtml;
      if (tocInlineEl) tocInlineEl.innerHTML = data.tocHtml;
    }
    if (data.title && page.siteTitle) document.title = data.title + " · " + page.siteTitle;
    window.scrollTo(0, scrollY);
    wireTocSpy();
    return renderAllMermaid(false);
  }

  async function fetchAndPatchDoc(opts) {
    const conditional = Boolean(opts && opts.conditional);
    const attempt = (opts && opts.attempt) || 0;
    if (!page.projectDir || !page.relPath) return;
    if (page.kind === "html") {
      const iframe = document.getElementById("html-doc-iframe");
      if (iframe && page.rawUrl) {
        removeBanner("banner-deleted");
        iframe.src = page.rawUrl + "?v=" + Date.now();
      }
      return;
    }
    if (page.kind !== "md") return;
    cancelDocFetch();
    const seq = docFetchSeq;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    docFetchController = controller;
    const params = new URLSearchParams({ project: page.projectDir, path: page.relPath });
    if (conditional && page.docVersion) params.set("since", page.docVersion);
    try {
      const resp = await fetch("/_api/doc?" + params.toString(), {
        cache: "no-store",
        signal: controller ? controller.signal : undefined,
      });
      if (seq !== docFetchSeq) return;
      if (resp.status === 304) {
        removeBanner("banner-deleted");
        removeBanner("banner-pending");
        return;
      }
      if (!resp.ok) {
        if ((resp.status === 404 || resp.status === 503) && attempt < 2) {
          docRetryTimer = setTimeout(() => {
            if (seq === docFetchSeq) void fetchAndPatchDoc({ conditional, attempt: attempt + 1 });
          }, 450 * (attempt + 1));
        }
        return;
      }
      const data = await resp.json();
      if (seq !== docFetchSeq) return;
      await patchMarkdown(data, window.scrollY);
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (seq === docFetchSeq && attempt < 2) {
        docRetryTimer = setTimeout(() => {
          if (seq === docFetchSeq) void fetchAndPatchDoc({ conditional, attempt: attempt + 1 });
        }, 450 * (attempt + 1));
      }
    }
  }

  // Keep the visible document live until the latest navigation is ready to commit.
  if (page.kind === "md" && typeof AbortController !== "undefined") {
    const prefix = "/p" + page.projectDir + "/docs/";
    const entryPath = location.pathname;
    const entryDoc = page.relPath;
    let navigation = null;

    function markdownPath(url) {
      if (url.origin !== location.origin || !url.pathname.startsWith(prefix)) return null;
      // A directory URL can be the original server-rendered README or index.md.
      if (url.pathname === entryPath) return entryDoc;
      const path = url.pathname.slice(prefix.length);
      if (!/\\.mdx?$/i.test(path) || /%2f/i.test(path)) return null;
      try { return decodeURIComponent(path); } catch { return null; }
    }

    async function navigate(url, relPath, fromHistory) {
      navigation?.abort();
      const controller = new AbortController();
      navigation = controller;
      try {
        const params = new URLSearchParams({ project: page.projectDir, path: relPath, navigation: "1" });
        const resp = await fetch("/_api/doc?" + params.toString(), { cache: "no-store", signal: controller.signal });
        if (!resp.ok) throw new Error("Document unavailable");
        const data = await resp.json();
        if (controller.signal.aborted) return;
        const nav = data.navigation;
        if (!nav || typeof data.html !== "string") throw new Error("Missing navigation fragment");

        // Set the base URL before inserting relative links and images.
        if (!fromHistory) {
          history.replaceState({ scrollY: window.scrollY }, "");
          history.pushState(null, "", url);
        }
        cancelDocFetch();
        clearTimeout(selectionTimer);
        pendingUpdate = false;
        closeLightbox();
        lastValidMermaidSvg.clear();
        page.relPath = relPath;
        page.rawUrl = nav.rawUrl;
        document.querySelector(".topbar .breadcrumbs").outerHTML = nav.breadcrumbsHtml;
        document.querySelector(".doc-actions a").href = nav.rawUrl;
        document.querySelector(".article-wrap > .pager")?.remove();
        document.getElementById("doc-article-body").insertAdjacentHTML("afterend", nav.pagerHtml);
        document.querySelector(".toc-inline").open = false;
        document.querySelector(".toc-scroll").scrollTop = 0;
        highlightCurrentFile();
        void patchMarkdown(data, history.state?.scrollY ?? 0);
        if (url.hash && history.state?.scrollY == null) {
          document.getElementById(decodeURIComponent(url.hash.slice(1)))?.scrollIntoView();
        }
        connectLiveSync(true);
      } catch {
        if (controller.signal.aborted) return;
        if (location.href === url.href) location.reload();
        else location.assign(url.href);
      } finally {
        if (navigation === controller) navigation = null;
      }
    }

    document.addEventListener("click", (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      const link = e.target.closest("a[href]");
      if (!(link instanceof HTMLAnchorElement) || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
      const relPath = markdownPath(link);
      if (!relPath) return;
      const url = new URL(link.href);
      closeSearch();
      sidebarEl.classList.remove("open");
      if (relPath === page.relPath && url.pathname === location.pathname && url.search === location.search) {
        navigation?.abort();
        if (url.hash) return;
        e.preventDefault();
        if (location.hash) history.pushState(null, "", url);
        window.scrollTo(0, 0);
        return;
      }
      e.preventDefault();
      void navigate(url, relPath, false);
    });

    window.addEventListener("popstate", () => {
      navigation?.abort();
      const url = new URL(location.href);
      const relPath = markdownPath(url);
      if (relPath && relPath !== page.relPath) void navigate(url, relPath, true);
    });
  }

  async function refreshSidebarTree(opts) {
    const conditional = Boolean(opts && opts.conditional);
    const container = document.getElementById("sidebar-tree-root");
    if (!container || !page.projectDir) return false;
    const params = new URLSearchParams({ project: page.projectDir, active: page.relPath || "" });
    if (conditional && currentTreeHash) params.set("since", currentTreeHash);
    try {
      const resp = await fetch("/_api/tree?" + params.toString(), { cache: "no-store" });
      if (resp.status === 304) return false;
      if (!resp.ok) return false;
      const nextHash = resp.headers.get("X-Docs-Tree-Hash");
      if (nextHash) currentTreeHash = nextHash;
      container.innerHTML = await resp.text();
      if (page.kind === "md" && params.get("active") !== page.relPath) highlightCurrentFile();
      wireSidebarTree();
      applySidebarFilter();
      return true;
    } catch {
      return false;
    }
  }

  async function resyncAll(docOnly = false) {
    if (syncPaused || !page.liveEnabled) return;
    if (page.kind === "home") {
      try {
        const resp = await fetch("/_api/health", { cache: "no-store" });
        if (!resp.ok) return;
        const health = await resp.json();
        if (health && health.homeHash && page.homeHash && health.homeHash !== page.homeHash) {
          window.location.reload();
        }
      } catch {}
      return;
    }
    if (page.kind === "dir") {
      const changed = await refreshSidebarTree({ conditional: true });
      if (changed && !syncPaused) window.location.reload();
      return;
    }
    if (page.kind === "md") {
      if (isUserBusyReading()) {
        try {
          const seq = docFetchSeq;
          const params = new URLSearchParams({ project: page.projectDir, path: page.relPath });
          if (page.docVersion) params.set("since", page.docVersion);
          const resp = await fetch("/_api/doc?" + params.toString(), { method: "HEAD", cache: "no-store" });
          if (seq === docFetchSeq && resp.status === 200) {
            pendingUpdate = true;
            showPendingBanner();
          }
        } catch {}
      } else {
        void fetchAndPatchDoc({ conditional: true });
      }
      if (!docOnly) void refreshSidebarTree({ conditional: true });
      return;
    }
    if (page.kind === "html") {
      const changed = await refreshSidebarTree({ conditional: true });
      if (changed && !isUserBusyReading()) {
        void fetchAndPatchDoc({ conditional: false });
      }
    }
  }

  if (syncBtn) {
    setSyncIndicator(syncPaused ? "paused" : "live", syncPaused ? "已暂停" : "实时");
    syncBtn.addEventListener("click", () => {
      syncPaused = !syncPaused;
      try { localStorage.setItem("docs.syncPaused", syncPaused ? "1" : "0"); } catch {}
      setSyncIndicator(syncPaused ? "paused" : "live", syncPaused ? "已暂停" : "实时");
      if (!syncPaused && pendingUpdate) {
        pendingUpdate = false;
        removeBanner("banner-pending");
        void fetchAndPatchDoc({ conditional: false });
      } else if (!syncPaused) {
        void resyncAll();
      }
    });
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      void resyncAll();
    }
  });
  window.addEventListener("online", () => {
    void resyncAll();
  });

  let liveSource = null;
  function connectLiveSync(afterNavigation = false) {
    if (typeof EventSource === "undefined" || !page.liveEnabled) return;
    liveSource?.close();
    const params = new URLSearchParams();
    if (page.projectDir) params.set("project", page.projectDir);
    if (page.relPath) params.set("path", page.relPath);
    const es = new EventSource("/_api/events?" + params.toString());
    liveSource = es;
    let hasOpenedOnce = false;
    es.onopen = () => {
      if (!syncPaused) setSyncIndicator("live", "实时");
      if (hasOpenedOnce) {
        void resyncAll();
      } else if (afterNavigation) {
        // Catch edits between reading the target and subscribing, without rescanning the tree.
        void resyncAll(true);
      }
      hasOpenedOnce = true;
    };
    es.onerror = () => {
      if (!syncPaused) setSyncIndicator("reconnecting", "重连中");
    };
    es.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === "doc.updated" && msg.projectDir === page.projectDir && msg.relPath === page.relPath) {
        if (isUserBusyReading()) {
          pendingUpdate = true;
          showPendingBanner();
        } else {
          void fetchAndPatchDoc({ conditional: false });
        }
      } else if (msg.type === "doc.deleted" && msg.projectDir === page.projectDir && msg.relPath === page.relPath) {
        showDeletedBanner(msg.nearestDir || "");
        void refreshSidebarTree({ conditional: false });
      } else if (msg.type === "tree.updated") {
        if (page.kind === "home" && !syncPaused) {
          window.location.reload();
        } else if (msg.projectDir === page.projectDir) {
          void refreshSidebarTree({ conditional: false });
          if (page.kind === "dir" && !syncPaused) window.location.reload();
        }
      } else if (msg.type === "asset.updated" && msg.projectDir === page.projectDir) {
        if (page.kind === "html") {
          const iframe = document.getElementById("html-doc-iframe");
          if (iframe && !syncPaused && page.rawUrl) iframe.src = page.rawUrl + "?v=" + encodeURIComponent(msg.version);
        } else {
          document.querySelectorAll("#doc-article-body img").forEach((img) => {
            const raw = img.getAttribute("src") || "";
            if (!raw || raw.startsWith("http://") || raw.startsWith("https://") || raw.startsWith("data:")) return;
            const base = raw.split("?")[0];
            if (base.endsWith(msg.relPath.split("/").pop())) {
              img.setAttribute("src", base + "?v=" + encodeURIComponent(msg.version));
            }
          });
        }
      } else if (msg.type === "project.updated") {
        if (page.kind === "home" && !syncPaused) window.location.reload();
        else if (msg.projectDir === page.projectDir && msg.status === "missing_docs") {
          showDeletedBanner("");
        }
      }
    };
  }
  connectLiveSync();
})();
`

export const ASSET_VERSION = createHash("sha1").update(SITE_CSS).update("\0").update(SITE_JS).digest("hex").slice(0, 10)

