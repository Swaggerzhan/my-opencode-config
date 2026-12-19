import assert from "node:assert/strict"
import test from "node:test"
import {
  escapeHtml,
  extractFrontmatter,
  MarkdownRenderer,
  parseCodeFenceInfo,
  preprocessMdx,
  slugifyHeading,
  tokenizeDocument,
  tokenizeText,
} from "../src/docs/renderer"

test("helper parsers handle frontmatter, broken AI frontmatter, MDX, slugs, and fence ranges", () => {
  assert.equal(escapeHtml(`<a href="x">&'`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;")
  assert.equal(slugifyHeading("1. 架构 概览!"), "1-架构-概览")
  assert.equal(slugifyHeading("!!!"), "section")

  const fmOk = extractFrontmatter("\uFEFF---\ntitle: Hello\ntags: [a, b]\n---\nBody\n")
  assert.equal(fmOk.frontmatter.title, "Hello")
  assert.equal(fmOk.body, "Body\n")

  // Half-written / broken YAML frontmatter during AI edits must not throw.
  const fmBroken = extractFrontmatter("---\ntitle: [unclosed\n---\nBody\n")
  assert.deepEqual(fmBroken.frontmatter, {})
  assert.match(fmBroken.body, /Body/)

  // Non-object YAML frontmatter (e.g. scalar list) degrades cleanly.
  const fmArray = extractFrontmatter("---\n- a\n- b\n---\nBody\n")
  assert.deepEqual(fmArray.frontmatter, {})
  assert.equal(fmArray.body, "Body\n")

  const mdx = preprocessMdx(
    'import Foo from "./foo"\nexport const x = 1\n<CustomCard>hi</CustomCard>\n```tsx\nimport Keep from "keep"\n<Keep />\n```\n',
  )
  assert.doesNotMatch(mdx, /^import Foo/m)
  assert.match(mdx, /&lt;CustomCard&gt;hi&lt;\/CustomCard&gt;/)
  assert.match(mdx, /import Keep from "keep"/)

  const f1 = parseCodeFenceInfo("ts {2,4-6}")
  assert.equal(f1.lang, "ts")
  assert.deepEqual(Array.from(f1.highlightLines).sort((a, b) => a - b), [2, 4, 5, 6])
  const f2 = parseCodeFenceInfo("")
  assert.equal(f2.lang, "")
  assert.equal(f2.highlightLines.size, 0)
})

test("MarkdownRenderer renders GFM, KaTeX, Shiki, Mermaid, Alerts, MkDocs Admonitions, and sanitizes XSS", async () => {
  const renderer = new MarkdownRenderer()
  try {
    const source = `---
title: 全特性测试文档
tags:
  - raft
  - storage
---

# 重复标题

## 重复标题

正文支持 ==高亮==、H~2~O、X^2^、~~删除线~~ 与脚注[^1]。

- [x] 已完成任务
- [ ] 待完成任务

术语
:   定义列表说明

| 指标 | 数值 |
| --- | --- |
| 延迟 | 12ms |

行内公式：$E = mc^2$ 与 \\(a^2 + b^2 = c^2\\)，价格 $10 and $20 不应误判。

$$\\sum_{i=1}^n w_i$$

\\[
\\int_0^1 x^2 dx = \\frac{1}{3}
\\]

> [!NOTE]
> GitHub 提示块内容

> [!WARNING]
> 注意事项

> 普通引用保持原样

!!! tip "自定义提示"
    第一段内容

    第二段内容

??? warning
\t默认折叠块

???+ danger "展开警示"
    默认展开的危险块

\`\`\`ts {2}
const a = 1
const b = a + 2
\`\`\`

\`\`\`unknownlang
plain text <script>alert(1)</script>
\`\`\`

\`\`\`mermaid
sequenceDiagram
    A->>B: ping
\`\`\`

<script>window.pwned = 1</script>
<a href="javascript:alert(1)">bad</a>
<img src="x.png" onerror="alert(1)" />

[^1]: 脚注正文
`
    const res = await renderer.renderMarkdown(source, "/project/demo/docs/full.md", false)
    assert.equal(res.title, "全特性测试文档")
    assert.equal(res.hasMath, true)
    assert.equal(res.hasMermaid, true)
    assert.equal(res.toc.length, 2)
    assert.equal(res.toc[0]!.id, "重复标题")
    assert.equal(res.toc[1]!.id, "重复标题-1")

    // Extended syntax
    assert.match(res.html, /<mark>高亮<\/mark>/)
    assert.match(res.html, /<sub>2<\/sub>/)
    assert.match(res.html, /<sup>2<\/sup>/)
    assert.match(res.html, /<dl>/)
    assert.match(res.html, /task-list-checkbox/)
    assert.match(res.html, /checked/)
    assert.match(res.html, /footnote/)

    // KaTeX SSR + currency non-math preservation
    assert.match(res.html, /class="katex"/)
    assert.match(res.html, /\$10 and \$20/)

    // GitHub Alerts + MkDocs Admonitions
    assert.match(res.html, /data-admonition="note"/)
    assert.match(res.html, /data-admonition="warning"/)
    assert.match(res.html, /<blockquote>/)
    assert.match(res.html, /自定义提示/)
    assert.match(res.html, /<details class="admonition admonition-warning"/)
    assert.match(res.html, /<details class="admonition admonition-danger"[^>]*open/)

    // Shiki dual-theme + highlight line + fallback plain code
    assert.match(res.html, /--shiki-light/)
    assert.match(res.html, /--shiki-dark/)
    assert.match(res.html, /code-line-highlight/)
    assert.match(res.html, /data-lang="unknownlang"/)

    // Mermaid block preserved cleanly
    assert.match(res.html, /class="mermaid-block"/)
    assert.match(res.html, /sequenceDiagram/)

    // Strict XSS sanitization
    assert.doesNotMatch(res.html, /<script>/i)
    assert.doesNotMatch(res.html, /javascript:/i)
    assert.doesNotMatch(res.html, /onerror=/i)

    // AI intermediate state tolerance: unclosed $$ and invalid LaTeX command
    const intermediate = await renderer.renderMarkdown(
      "# Draft\n\n$$\n\\undefinedcommand{1\n",
      "/project/demo/docs/draft.md",
      true,
    )
    assert.equal(intermediate.title, "Draft")
    assert.match(intermediate.html, /Draft/)

    // Fallback title to filename when neither frontmatter nor H1 exists
    const noTitle = await renderer.renderMarkdown("just a paragraph", "/project/demo/docs/notes.md", false)
    assert.equal(noTitle.title, "notes.md")
  } finally {
    renderer.dispose()
  }
})

test("tokenizeText and tokenizeDocument cover Chinese/English markdown and HTML", () => {
  const tokens = tokenizeText("分布式共识算法 Raft-Consensus v2.0")
  assert.ok(tokens.includes("分布"))
  assert.ok(tokens.includes("共识"))
  assert.ok(tokens.includes("raft"))
  assert.ok(tokens.includes("consensus"))

  const htmlTok = tokenizeDocument(
    "<html><body><h1>标题一</h1><p>内容片段</p><script>ignore()</script></body></html>",
    "/p/docs/page.html",
    "html",
  )
  assert.equal(htmlTok.title, "标题一")
  assert.equal(htmlTok.headings.length, 1)
  assert.doesNotMatch(htmlTok.plainText, /ignore/)
})
