import { createHash } from "node:crypto"
import type { RenderedMarkdown, TocItem } from "./protocol"
import { escapeHtml } from "./renderer"
import { encodeRelPath, type DirNode, type FileNode } from "./tree"
import { ASSET_VERSION } from "./ui-assets"

export function computeDocVersion(doc: RenderedMarkdown, tocHtml: string, frontmatterHtml: string): string {
  return createHash("sha1")
    .update(doc.title)
    .update("\0")
    .update(doc.html)
    .update("\0")
    .update(tocHtml)
    .update("\0")
    .update(frontmatterHtml)
    .digest("hex")
    .slice(0, 16)
}

export interface ProjectSummary {
  projectDir: string
  docsRoot: string
  status: "ready" | "missing_docs"
  docCount: { md: number; html: number }
  previewItems: string[]
}

const ICONS = {
  home: '<svg class="icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5"/></svg>',
  search: '<svg class="icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
  theme: '<svg class="icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>',
  width: '<svg class="icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>',
  chevronRight: '<svg class="icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>',
  chevronDown: '<svg class="icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>',
  arrowUpRight: '<svg class="icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="7" y1="17" x2="17" y2="7"/><polyline points="7 7 17 7 17 17"/></svg>',
  menu: '<svg class="icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>',
  external: '<svg class="icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
}

function projectPageUrl(projectDir: string, relPath = "", trailingSlash = false): string {
  const encoded = encodeRelPath(relPath)
  const suffix = encoded ? `${encoded}${trailingSlash ? "/" : ""}` : ""
  return `/p${projectDir}/docs/${suffix}`
}

function rawFileUrl(projectDir: string, relPath: string): string {
  return `/raw${projectDir}/docs/${encodeRelPath(relPath)}`
}

function formatDate(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

function renderEarlyThemeScript(): string {
  return `<script>try{var t=localStorage.getItem("docs.theme")||(window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light");document.documentElement.setAttribute("data-theme",t);var w=localStorage.getItem("docs.width");if(w==="compact")document.documentElement.setAttribute("data-width","compact");var sw=parseInt(localStorage.getItem("docs.sidebarWidth")||"",10);if(sw>=160&&sw<=560)document.documentElement.style.setProperty("--sidebar-w",sw+"px");var tw=parseInt(localStorage.getItem("docs.tocWidth")||"",10);if(tw>=160&&tw<=440)document.documentElement.style.setProperty("--toc-w",tw+"px");}catch(e){}</script>`
}

function renderSidebarAside(sidebarHtml: string): string {
  return `<aside class="sidebar" id="docs-sidebar">
    <div class="sidebar-scroll">
      <input type="text" id="sidebar-filter" class="sidebar-filter" placeholder="筛选文件..." autocomplete="off" />
      <div id="sidebar-tree-root">${sidebarHtml}</div>
    </div>
    <div class="resizer resizer-sidebar" id="sidebar-resizer" role="separator" aria-orientation="vertical" aria-label="调整目录树宽度" tabindex="0" title="拖拽调整宽度 · 双击重置"></div>
  </aside>`
}

function renderSearchModal(projectDir?: string): string {
  const scopeRow = projectDir
    ? `<div class="search-scope-row"><span>范围</span><button type="button" class="scope-pill active" data-search-scope="project">当前项目 ${escapeHtml(projectDir)}</button><button type="button" class="scope-pill" data-search-scope="all">全部项目</button></div>`
    : `<div class="search-scope-row"><span>范围</span><button type="button" class="scope-pill active" data-search-scope="all">全部项目</button></div>`
  return `<div class="modal-backdrop" id="search-backdrop" role="dialog" aria-modal="true" aria-label="文档搜索">
  <div class="search-modal">
    <div class="search-input-row">
      ${ICONS.search}
      <input type="text" id="search-modal-input" class="search-modal-input" placeholder="搜索文档标题、章节与正文..." autocomplete="off" />
      <span class="kbd">ESC</span>
    </div>
    ${scopeRow}
    <div class="search-results" id="search-results">
      <div style="padding:20px;color:var(--text-3);font-size:13px;">输入关键词检索文档标题与正文</div>
    </div>
    <div class="search-footer">
      <span>上下键选择 · Enter 打开${projectDir ? " · Tab 切换范围" : ""}</span>
      <span class="search-count" id="search-count">0 条结果</span>
    </div>
  </div>
</div>`
}

function renderLightboxModal(): string {
  return `<div class="lightbox-backdrop" id="mermaid-lightbox" role="dialog" aria-modal="true" aria-label="图表全屏视图">
  <div class="lightbox-bar">
    <span>滚轮缩放 · 拖拽平移</span>
    <div class="status-banner-actions">
      <button type="button" class="banner-link" data-action="lightbox-reset">重置视图</button>
      <button type="button" class="banner-link" data-action="lightbox-close">关闭</button>
    </div>
  </div>
  <div class="lightbox-canvas" id="lightbox-canvas">
    <div class="lightbox-inner" id="lightbox-inner"></div>
  </div>
</div>`
}

export function renderTocListHtml(toc: TocItem[]): string {
  if (toc.length === 0) {
    return '<li style="font-size:12px;color:var(--text-3);padding:4px 8px;">无章节标题</li>'
  }
  return toc
    .map(
      (item) =>
        `<li><a class="toc-link" data-level="${item.level}" href="#${escapeHtml(item.id)}">${escapeHtml(item.text)}</a></li>`,
    )
    .join("")
}

export function renderSidebarTreeHtml(
  projectDir: string,
  root: DirNode,
  activeRelPath: string,
  depth = 0,
): string {
  if (root.children.length === 0) {
    return '<div style="padding:8px 10px;font-size:13px;color:var(--text-3);">当前 docs 目录暂无文档</div>'
  }

  const renderNodes = (nodes: DirNode["children"], level: number): string => {
    const cls = level === 0 ? "tree-list" : level >= 4 ? "tree-children deep" : "tree-children"
    const items = nodes
      .map((node) => {
        if (node.kind === "dir") {
          const isCurrentDir = activeRelPath === node.relPath
          const isAncestor = Boolean(activeRelPath && (activeRelPath.startsWith(`${node.relPath}/`) || isCurrentDir))
          const open = level === 0 || isAncestor
          const href = projectPageUrl(projectDir, node.relPath, true)
          return `<li class="tree-dir-item" data-rel="${escapeHtml(node.relPath)}" data-open="${open ? "true" : "false"}" data-has-active="${isAncestor ? "true" : "false"}">
            <div class="tree-dir-row${isCurrentDir ? " active" : ""}">
              <button type="button" class="tree-toggle" aria-label="展开或折叠目录">${ICONS.chevronRight}</button>
              <a class="tree-dir-link" href="${escapeHtml(href)}" title="${escapeHtml(node.relPath)}">${escapeHtml(node.name)}</a>
            </div>
            ${renderNodes(node.children, level + 1)}
          </li>`
        }
        const active = node.relPath === activeRelPath
        const href = projectPageUrl(projectDir, node.relPath, false)
        const htmlTag = node.format === "html" ? '<span class="tag-html">HTML</span>' : ""
        const searchText = `${node.name} ${node.title} ${node.relPath}`
        return `<li class="tree-file-item" data-search="${escapeHtml(searchText)}">
          <a class="tree-file-link${active ? " active" : ""}" href="${escapeHtml(href)}" data-rel="${escapeHtml(node.relPath)}" title="${escapeHtml(node.relPath)}">
            <span class="tree-file-title">${escapeHtml(node.title)}</span>${htmlTag}
          </a>
        </li>`
      })
      .join("")
    return `<ul class="${cls}">${items}</ul>`
  }

  return renderNodes(root.children, depth)
}

function renderProjectSwitcher(projects: ProjectSummary[], currentDir: string): string {
  const options = projects
    .filter((p) => p.status === "ready")
    .map((p) => {
      const selected = p.projectDir === currentDir ? " selected" : ""
      return `<option value="${escapeHtml(projectPageUrl(p.projectDir))}"${selected}>${escapeHtml(p.projectDir)}</option>`
    })
    .join("")
  return `<div class="project-select-wrap">
    <select id="project-switcher" class="project-select" aria-label="切换项目">${options}</select>
    <span class="project-select-chevron">${ICONS.chevronDown}</span>
  </div>`
}

function renderBreadcrumbs(projectDir: string, relPath: string, isDir: boolean): string {
  if (!relPath) return ""
  const segs = relPath.split("/").filter(Boolean)
  const parts: string[] = []
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!
    const partial = segs.slice(0, i + 1).join("/")
    const isLast = i === segs.length - 1
    parts.push('<span class="crumb-sep">/</span>')
    if (isLast && !isDir) {
      parts.push(`<span class="crumb-current" title="${escapeHtml(relPath)}">${escapeHtml(seg)}</span>`)
    } else if (isLast && isDir) {
      parts.push(`<span class="crumb-current">${escapeHtml(seg)}</span>`)
    } else {
      parts.push(`<a href="${escapeHtml(projectPageUrl(projectDir, partial, true))}">${escapeHtml(seg)}</a>`)
    }
  }
  return `<nav class="breadcrumbs" aria-label="路径导航">${parts.join("")}</nav>`
}

function renderDocTopbar(params: {
  siteTitle: string
  projects: ProjectSummary[]
  projectDir: string
  relPath: string
  isDir: boolean
  showWidthToggle: boolean
}): string {
  return `<header class="topbar">
  <div class="topbar-left">
    <button type="button" class="icon-btn menu-btn" data-action="toggle-sidebar" aria-label="展开目录">${ICONS.menu}</button>
    <a class="icon-btn" href="/" aria-label="返回项目列表" title="${escapeHtml(params.siteTitle)}">${ICONS.home}</a>
    ${renderProjectSwitcher(params.projects, params.projectDir)}
    ${renderBreadcrumbs(params.projectDir, params.relPath, params.isDir)}
  </div>
  <div class="topbar-right">
    <button type="button" class="sync-btn" data-action="toggle-sync" data-state="live" title="点击暂停或恢复实时同步"><span class="sync-dot"></span><span class="sync-label">实时</span></button>
    <button type="button" class="search-trigger" data-action="open-search">${ICONS.search}<span>搜索</span><span class="kbd">Cmd K</span></button>
    ${params.showWidthToggle ? `<button type="button" class="icon-btn" data-action="toggle-width" aria-label="切换阅读宽度" title="切换宽屏阅读">${ICONS.width}</button>` : ""}
    <button type="button" class="icon-btn" data-action="toggle-theme" aria-label="切换深浅色主题" title="切换深浅色">${ICONS.theme}</button>
  </div>
</header>`
}

function renderDocumentShell(params: {
  pageTitle: string
  includeKatexCss: boolean
  bodyHtml: string
  pageMeta: Record<string, unknown>
}): string {
  const katexLink = params.includeKatexCss
    ? `<link rel="stylesheet" href="/_assets/${ASSET_VERSION}/katex.min.css" />`
    : ""
  const serializedMeta = JSON.stringify({ ...params.pageMeta, assetVer: ASSET_VERSION }).replace(/</g, "\\u003c")
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(params.pageTitle)}</title>
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%232E63FF' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20'/%3E%3C/svg%3E" />
  ${renderEarlyThemeScript()}
  <link rel="stylesheet" href="/_assets/${ASSET_VERSION}/app.css" />
  ${katexLink}
</head>
<body>
${params.bodyHtml}
<script>window.__DOCS_PAGE__=${serializedMeta};</script>
<script src="/_assets/${ASSET_VERSION}/app.js" defer></script>
</body>
</html>`
}

export function renderHomePage(siteTitle: string, projects: ProjectSummary[], homeHash = ""): string {
  const ready = projects.filter((p) => p.status === "ready")
  const missing = projects.filter((p) => p.status === "missing_docs")

  const readyCards =
    ready.length > 0
      ? `<div class="card-grid">${ready
          .map((p) => {
            const preview = p.previewItems.length > 0 ? `<span class="project-preview">· ${escapeHtml(p.previewItems.join(", "))}</span>` : ""
            return `<a class="project-card" data-project-card="1" data-project-dir="${escapeHtml(p.projectDir)}" href="${escapeHtml(projectPageUrl(p.projectDir))}">
              <div class="project-card-top">
                <div class="project-path">${escapeHtml(p.projectDir)}</div>
                <span class="card-arrow" aria-hidden="true">${ICONS.arrowUpRight}</span>
              </div>
              <div class="project-docs-sub">${escapeHtml(p.docsRoot)}</div>
              <div class="project-meta tabular">
                <span>${p.docCount.md} md · ${p.docCount.html} html</span>${preview}
              </div>
            </a>`
          })
          .join("")}</div>`
      : `<div class="empty-state">
          <p>暂无已挂载的文档项目</p>
          <p>在 ~/.config/opencode/my-opencode-config.jsonc 的 docs.include 中添加项目完整路径，保存后自动生效。</p>
        </div>`

  const missingHtml =
    missing.length > 0
      ? `<section class="missing-section">
          <h2 class="missing-title">未检测到 docs 目录 <span class="count-pill">${missing.length}</span></h2>
          <ul class="missing-list">${missing
            .map((p) => `<li><span class="dot-muted"></span><span>${escapeHtml(p.projectDir)}</span></li>`)
            .join("")}</ul>
        </section>`
      : ""

  const bodyHtml = `<header class="topbar">
  <div class="topbar-left">
    <a class="brand" href="/">${escapeHtml(siteTitle)}</a>
  </div>
  <div class="topbar-right">
    <button type="button" class="search-trigger" data-action="open-search">${ICONS.search}<span>搜索文档</span><span class="kbd">Cmd K</span></button>
    <button type="button" class="icon-btn" data-action="toggle-theme" aria-label="切换深浅色主题" title="切换深浅色">${ICONS.theme}</button>
  </div>
</header>
<main class="home-container">
  <div class="home-header">
    <div class="home-heading">
      <h1>项目列表</h1>
      <span class="count-pill">${ready.length}</span>
    </div>
    <input type="text" id="home-filter" class="filter-input mono" placeholder="按完整路径筛选..." autocomplete="off" />
  </div>
  ${readyCards}
  ${missingHtml}
</main>
${renderSearchModal()}`

  return renderDocumentShell({
    pageTitle: siteTitle,
    includeKatexCss: false,
    bodyHtml,
    pageMeta: { kind: "home", siteTitle, homeHash, liveEnabled: true },
  })
}

export function renderFrontmatterTags(frontmatter: Record<string, unknown>): string {
  const tags: string[] = []
  const rawTags = frontmatter.tags
  if (Array.isArray(rawTags)) {
    for (const item of rawTags) {
      if (typeof item === "string" && item.trim()) tags.push(item.trim())
    }
  } else if (typeof rawTags === "string" && rawTags.trim()) {
    tags.push(rawTags.trim())
  }
  for (const key of ["date", "author", "category", "status"]) {
    const val = frontmatter[key]
    if (typeof val === "string" && val.trim()) tags.push(`${key}: ${val.trim()}`)
  }
  if (tags.length === 0) return ""
  return `<div class="frontmatter-tags">${tags.slice(0, 8).map((t) => `<span class="fm-tag">${escapeHtml(t)}</span>`).join("")}</div>`
}

function renderPagerHtml(projectDir: string, neighbors: { prev?: FileNode; next?: FileNode }): string {
  const { prev, next } = neighbors
  if (!prev && !next) return ""
  return `<nav class="pager" aria-label="相邻文档">
    ${
      prev
        ? `<a class="pager-link prev" href="${escapeHtml(projectPageUrl(projectDir, prev.relPath))}"><span class="pager-label">上一篇</span><span class="pager-title">${escapeHtml(prev.title)}</span></a>`
        : "<span></span>"
    }
    ${
      next
        ? `<a class="pager-link next" href="${escapeHtml(projectPageUrl(projectDir, next.relPath))}"><span class="pager-label">下一篇</span><span class="pager-title">${escapeHtml(next.title)}</span></a>`
        : ""
    }
  </nav>`
}

export function renderMarkdownNavigation(projectDir: string, relPath: string, neighbors: { prev?: FileNode; next?: FileNode }) {
  return {
    rawUrl: rawFileUrl(projectDir, relPath),
    breadcrumbsHtml: renderBreadcrumbs(projectDir, relPath, false),
    pagerHtml: renderPagerHtml(projectDir, neighbors),
  }
}

export function renderMarkdownPage(params: {
  siteTitle: string
  projects: ProjectSummary[]
  projectDir: string
  relPath: string
  tree: DirNode
  treeHash?: string
  doc: RenderedMarkdown
  neighbors: { prev?: FileNode; next?: FileNode }
}): string {
  const rawUrl = rawFileUrl(params.projectDir, params.relPath)
  const tocHtml = renderTocListHtml(params.doc.toc)
  const frontmatterHtml = renderFrontmatterTags(params.doc.frontmatter)
  const docVersion = computeDocVersion(params.doc, tocHtml, frontmatterHtml)
  const sidebarHtml = renderSidebarTreeHtml(params.projectDir, params.tree, params.relPath)
  const pagerHtml = renderPagerHtml(params.projectDir, params.neighbors)

  const bodyHtml = `${renderDocTopbar({
    siteTitle: params.siteTitle,
    projects: params.projects,
    projectDir: params.projectDir,
    relPath: params.relPath,
    isDir: false,
    showWidthToggle: true,
  })}
<div class="layout">
  ${renderSidebarAside(sidebarHtml)}
  <main class="main-surface">
    <div class="article-wrap">
      <div id="live-banner-slot"></div>
      <div class="article-meta-bar">
        <div id="doc-frontmatter-slot">${frontmatterHtml}</div>
        <div class="doc-actions">
          <a class="action-pill" href="${escapeHtml(rawUrl)}" target="_blank" rel="noopener">原始 .md</a>
          <button type="button" class="action-pill" data-action="copy-md">复制 MD</button>
        </div>
      </div>
      <details class="toc-inline">
        <summary>本页目录</summary>
        <ul class="toc-list" id="doc-toc-inline-list">${tocHtml}</ul>
      </details>
      <article class="prose" id="doc-article-body">${params.doc.html || '<p style="color:var(--text-3);">文档内容为空</p>'}</article>
      ${pagerHtml}
    </div>
  </main>
  <aside class="toc-aside" id="docs-toc" aria-label="本页目录">
    <div class="resizer resizer-toc" id="toc-resizer" role="separator" aria-orientation="vertical" aria-label="调整本页目录宽度" tabindex="0" title="拖拽调整宽度 · 双击重置"></div>
    <div class="toc-scroll">
      <h2 class="toc-title">本页目录</h2>
      <ul class="toc-list" id="doc-toc-list">${tocHtml}</ul>
    </div>
  </aside>
</div>
${renderSearchModal(params.projectDir)}
${renderLightboxModal()}`

  return renderDocumentShell({
    pageTitle: `${params.doc.title} · ${params.siteTitle}`,
    includeKatexCss: true,
    bodyHtml,
    pageMeta: {
      kind: "md",
      siteTitle: params.siteTitle,
      projectDir: params.projectDir,
      relPath: params.relPath,
      rawUrl,
      docVersion,
      treeHash: params.treeHash ?? "",
      liveEnabled: true,
    },
  })
}

export function renderDirectoryPage(params: {
  siteTitle: string
  projects: ProjectSummary[]
  projectDir: string
  tree: DirNode
  treeHash?: string
  dirNode: DirNode
}): string {
  const sidebarHtml = renderSidebarTreeHtml(params.projectDir, params.tree, params.dirNode.relPath)
  const subdirs = params.dirNode.children.filter((c): c is DirNode => c.kind === "dir")
  const files = params.dirNode.children.filter((c): c is FileNode => c.kind === "file")

  const countSub = (d: DirNode): { md: number; html: number } => {
    let md = 0
    let html = 0
    for (const c of d.children) {
      if (c.kind === "file") {
        if (c.format === "md") md++
        else html++
      } else {
        const inner = countSub(c)
        md += inner.md
        html += inner.html
      }
    }
    return { md, html }
  }

  const subdirsHtml =
    subdirs.length > 0
      ? `<h2 class="dir-section-title">子目录</h2>
         <div class="card-grid">${subdirs
           .map((sub) => {
             const counts = countSub(sub)
             return `<a class="project-card" href="${escapeHtml(projectPageUrl(params.projectDir, sub.relPath, true))}">
               <div class="project-card-top">
                 <div class="project-path">${escapeHtml(sub.name)}</div>
                 <span class="card-arrow" aria-hidden="true">${ICONS.arrowUpRight}</span>
               </div>
               <div class="project-meta tabular">${counts.md} md · ${counts.html} html</div>
             </a>`
           })
           .join("")}</div>`
      : ""

  const filesHtml =
    files.length > 0
      ? `<h2 class="dir-section-title">文档</h2>
         <ul class="dir-file-list">${files
           .map(
             (f) => `<li><a class="dir-file-row" href="${escapeHtml(projectPageUrl(params.projectDir, f.relPath))}">
               <span class="dir-file-name">${escapeHtml(f.name)}</span>
               <span class="dir-file-title">${escapeHtml(f.title)}</span>
               <span class="doc-date">${formatDate(f.mtimeMs)}</span>
             </a></li>`,
           )
           .join("")}</ul>`
      : ""

  const emptyHtml =
    subdirs.length === 0 && files.length === 0
      ? `<div class="empty-state"><p>此目录暂无可展示文档</p><p>支持的文档格式为 .md、.mdx、.html 与 .htm。</p></div>`
      : ""

  const fullPathLabel = params.dirNode.relPath
    ? `${params.projectDir}/docs/${params.dirNode.relPath}`
    : `${params.projectDir}/docs`
  const heading = params.dirNode.relPath ? params.dirNode.name : params.projectDir

  const bodyHtml = `${renderDocTopbar({
    siteTitle: params.siteTitle,
    projects: params.projects,
    projectDir: params.projectDir,
    relPath: params.dirNode.relPath,
    isDir: true,
    showWidthToggle: true,
  })}
<div class="layout no-toc">
  ${renderSidebarAside(sidebarHtml)}
  <main class="main-surface">
    <div class="article-wrap">
      <div id="live-banner-slot"></div>
      <div class="prose">
        <h1>${escapeHtml(heading)}</h1>
        <p class="mono" style="font-size:13px;color:var(--text-3);">${escapeHtml(fullPathLabel)}</p>
      </div>
      ${subdirsHtml}
      ${filesHtml}
      ${emptyHtml}
    </div>
  </main>
</div>
${renderSearchModal(params.projectDir)}`

  return renderDocumentShell({
    pageTitle: `${heading} · ${params.siteTitle}`,
    includeKatexCss: false,
    bodyHtml,
    pageMeta: {
      kind: "dir",
      siteTitle: params.siteTitle,
      projectDir: params.projectDir,
      relPath: params.dirNode.relPath,
      treeHash: params.treeHash ?? "",
      liveEnabled: true,
    },
  })
}

export function renderHtmlShellPage(params: {
  siteTitle: string
  projects: ProjectSummary[]
  projectDir: string
  relPath: string
  tree: DirNode
  treeHash?: string
}): string {
  const rawUrl = rawFileUrl(params.projectDir, params.relPath)
  const sidebarHtml = renderSidebarTreeHtml(params.projectDir, params.tree, params.relPath)
  const fullPath = `${params.projectDir}/docs/${params.relPath}`

  const bodyHtml = `${renderDocTopbar({
    siteTitle: params.siteTitle,
    projects: params.projects,
    projectDir: params.projectDir,
    relPath: params.relPath,
    isDir: false,
    showWidthToggle: false,
  })}
<div class="layout no-toc">
  ${renderSidebarAside(sidebarHtml)}
  <main class="html-shell">
    <div id="live-banner-slot"></div>
    <div class="html-bar">
      <div class="html-bar-left">
        <span class="tag-html">HTML</span>
        <span class="html-bar-path" title="${escapeHtml(fullPath)}">${escapeHtml(fullPath)}</span>
      </div>
      <a class="action-pill" href="${escapeHtml(rawUrl)}" target="_blank" rel="noopener">${ICONS.external}<span>新页全屏</span></a>
    </div>
    <iframe id="html-doc-iframe" class="html-iframe" src="${escapeHtml(rawUrl)}" title="${escapeHtml(params.relPath)}"></iframe>
  </main>
</div>
${renderSearchModal(params.projectDir)}`

  return renderDocumentShell({
    pageTitle: `${params.relPath} · ${params.siteTitle}`,
    includeKatexCss: false,
    bodyHtml,
    pageMeta: {
      kind: "html",
      siteTitle: params.siteTitle,
      projectDir: params.projectDir,
      relPath: params.relPath,
      rawUrl,
      treeHash: params.treeHash ?? "",
      liveEnabled: true,
    },
  })
}

export function renderNotFoundPage(params: {
  siteTitle: string
  projects: ProjectSummary[]
  projectDir?: string
  tree?: DirNode
  requestedPath: string
  nearestDir?: string
}): string {
  if (params.projectDir && params.tree) {
    const sidebarHtml = renderSidebarTreeHtml(params.projectDir, params.tree, "")
    const nearestUrl = projectPageUrl(params.projectDir, params.nearestDir ?? "", true)
    const bodyHtml = `${renderDocTopbar({
      siteTitle: params.siteTitle,
      projects: params.projects,
      projectDir: params.projectDir,
      relPath: "",
      isDir: true,
      showWidthToggle: false,
    })}
<div class="layout no-toc">
  ${renderSidebarAside(sidebarHtml)}
  <main class="main-surface">
    <div class="article-wrap">
      <div class="empty-state">
        <p style="font-weight:600;color:var(--text-1);">页面不存在或已从磁盘移除</p>
        <p class="mono">${escapeHtml(params.requestedPath)}</p>
        <div class="status-banner-actions" style="margin-top:16px;">
          <a class="banner-link" href="${escapeHtml(nearestUrl)}">前往最近目录</a>
          <a class="banner-link" href="${escapeHtml(projectPageUrl(params.projectDir))}">项目首页</a>
          <a class="banner-link" href="/">全部项目</a>
        </div>
      </div>
    </div>
  </main>
</div>
${renderSearchModal(params.projectDir)}`
    return renderDocumentShell({
      pageTitle: `未找到页面 · ${params.siteTitle}`,
      includeKatexCss: false,
      bodyHtml,
      pageMeta: { kind: "notfound", siteTitle: params.siteTitle, projectDir: params.projectDir, liveEnabled: false },
    })
  }

  const bodyHtml = `<header class="topbar">
  <div class="topbar-left">
    <a class="brand" href="/">${escapeHtml(params.siteTitle)}</a>
  </div>
  <div class="topbar-right">
    <button type="button" class="icon-btn" data-action="toggle-theme" aria-label="切换深浅色主题">${ICONS.theme}</button>
  </div>
</header>
<main class="home-container">
  <div class="empty-state">
    <p style="font-weight:600;color:var(--text-1);">页面不存在</p>
    <p class="mono">${escapeHtml(params.requestedPath)}</p>
    <div class="status-banner-actions" style="margin-top:16px;">
      <a class="banner-link" href="/">返回项目列表</a>
    </div>
  </div>
</main>`

  return renderDocumentShell({
    pageTitle: `未找到页面 · ${params.siteTitle}`,
    includeKatexCss: false,
    bodyHtml,
    pageMeta: { kind: "notfound", siteTitle: params.siteTitle, liveEnabled: false },
  })
}
