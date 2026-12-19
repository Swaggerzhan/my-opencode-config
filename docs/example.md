---
title: Markdown 全特性展示（Example）
tags:
  - example
  - markdown
  - katex
  - mermaid
date: "2026-12-19"
author: my-opencode-config
status: ready
---

# Markdown 全特性展示

本页面用于集中验证 Docs Server 的全部渲染特性、排版密度、宽屏填充、深浅双主题与交互能力[^1]。

## 1. 文本样式与扩展行内语法

支持标准 Markdown 与扩展行内语法：**加粗**、*斜体*、***粗斜体***、~~删除线~~、==高亮标记==、化学式 H~2~O、上标 2^10^ = 1024、行内代码 `const rev = 42`，以及快捷键 <kbd>Cmd</kbd> + <kbd>K</kbd> 打开全局搜索。

自动链接同样生效：访问 [OpenCode 架构文档](./docs-server.md) 查看设计说明。

### 任务列表

- [x] `markdown-it` + GFM 表格与任务列表
- [x] KaTeX 服务端公式直出（零闪烁、完全离线）
- [x] Shiki 双主题语法高亮 + 行号 + 重点行高亮 + 一键复制
- [x] Mermaid 离线图表 + 中性灰阶主题 + 全屏缩放灯箱
- [x] SSE 实时同步（支持 AI 高频改写防抖与删文件快照保留）
- [ ] `mode: "exclude"` 自动发现模式（二期预留）

### 定义列表

HttpWorker
:   独立子线程，承载 HTTP I/O、路由、目录监听（`DocsWatcher`）、LRU 缓存与 SSE 推送。

RenderPool
:   可热扩缩容的渲染子线程池，专门执行 `markdown-it` + KaTeX + Shiki + 中文分词，零阻塞主线程。

## 2. 数学公式（KaTeX SSR）

行内公式支持 `$...$` 与 `\(...\)` 两种写法：质能方程 $E = mc^2$，勾股定理 \(a^2 + b^2 = c^2\)，欧拉恒等式 $e^{i\pi} + 1 = 0$。同时普通货币文本如 $10 and $20 不会被误识别为公式。

块级公式支持 `$$...$$`：

$$
\mathcal{L}(\theta) = -\frac{1}{N} \sum_{i=1}^{N} \left[ y_i \log \hat{y}_i + (1 - y_i) \log(1 - \hat{y}_i) \right] + \lambda \|\theta\|_2^2
$$

以及 `\[...\]` 矩阵与积分写法：

\[
\mathbf{A} = \begin{pmatrix}
a_{11} & a_{12} & a_{13} \\
a_{21} & a_{22} & a_{23} \\
a_{31} & a_{32} & a_{33}
\end{pmatrix}, \qquad
\int_{0}^{+\infty} e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}
\]

## 3. 代码高亮、重点行高亮与纯文本架构图

### TypeScript（含第 2、5-7 行高亮）

```ts {2,5-7}
export async function renderCached(path: string, maxBytes: number) {
  const snap = await readConsistentFile(path, maxBytes)
  const key = `${path}\0${snap.stat.ino}\0${snap.stat.mtimeMs}\0${snap.stat.size}`

  if (snap.cacheable) {
    const cached = renderCache.get(key)
    if (cached) return cached
  }
  return dispatchToRenderPool(path, snap.raw)
}
```

### Rust

```rust
use std::collections::HashMap;

pub fn longest_prefix_match<'a>(path: &str, roots: &'a [String]) -> Option<&'a str> {
    roots
        .iter()
        .find(|root| path == root.as_str() || path.starts_with(&format!("{root}/")))
        .map(String::as_str)
}
```

### Diff 与 Shell

```diff
- "port": 8000,
+ "port": 8001,
  "workers": 2
```

```bash
curl -sf http://127.0.0.1:8001/_api/health | jq .
```

### 纯文本 ASCII 图（检验紧凑行距与宽屏不裁切）

```text
my-opencode-config.jsonc                         浏览器 (仅 GET / HEAD)
        |                                                  |
        | fs.watch (100ms 防抖)                            | HTTP :8001 + SSE
        v                                                  v
+----------------------------------+             +----------------------------------+
| OpenCode 主线程 / DocsRuntime    |  控制通道   | HttpWorker 子线程                |
|  · 进程级单例 + refs 引用计数    | ----------> |  · 独立事件循环 + node:http      |
|  · loadConfig + 校验 + 串行队列  | MessagePort |  · 路由 / LRU 缓存 / 倒排索引    |
+----------------------------------+             +--------+----------------+--------+
                                                          |                |
                                                          | 异步只读 I/O   | MessagePort
                                                          v                v
                                               +--------------------+  +----------------------+
                                               | 磁盘只读数据源     |  | RenderPool 线程池    |
                                               | · ${project}/docs  |  | · Shiki + KaTeX + MD |
                                               +--------------------+  +----------------------+
```

## 4. Mermaid 离线图表（点击任意图表可全屏缩放拖拽）

### 时序图（Sequence Diagram）

```mermaid
sequenceDiagram
    participant AI as AI Agent
    participant FS as Disk (docs/)
    participant W as DocsWatcher
    participant H as HttpWorker
    participant B as Browser

    AI->>FS: 高频改写 example.md
    FS->>W: fs.watch 事件流
    W->>W: 350ms 防抖 + 400ms 宽限确认
    W->>H: doc.updated
    H-->>B: SSE 推送 doc.updated
    B->>H: GET /_api/doc
    H-->>B: 增量 HTML + TOC（保持滚动位置）
```

### 流程图（Flowchart）

```mermaid
flowchart LR
    Req["HTTP GET /p/..."] --> Check{"逐段 lstat 无软链?"}
    Check -- 否 --> NotFound["404 外壳页"]
    Check -- 是 --> Type{"文件类型"}
    Type -- ".md / .mdx" --> Cache{"LRU 缓存命中?"}
    Cache -- 命中 --> RenderPage["直接返回三栏页面"]
    Cache -- 未命中 --> Pool["RenderPool 并行渲染"] --> RenderPage
    Type -- ".html / .htm" --> Iframe["Shell + iframe(/raw)"]
    Type -- "图片 / PDF" --> Stream["异步流式直出"]
```

### 状态图（State Diagram）

```mermaid
stateDiagram-v2
    [*] --> Live: SSE 已连接
    Live --> Pending: 划词中 / 灯箱打开收到更新
    Pending --> Live: 点击应用或取消选区
    Live --> Snapshot: 文件被删除 (doc.deleted)
    Snapshot --> Live: 文件重新创建 (doc.updated)
    Live --> Paused: 手动暂停同步
    Paused --> Live: 手动恢复同步
```

## 5. 表格排版（全宽自适应与等宽数字 `tabular-nums`）

| 模块 | 运行线程 | 典型延迟 | 内存占用 | 核心职责 |
|---|---|---:|---:|---|
| `DocsRuntime` | OpenCode 主线程 | < 0.1 ms | < 1 MiB | 进程单例、配置校验、热重载串行队列 |
| `HttpWorker` | 独立子线程 | < 1 ms | ~20 MiB | HTTP 服务、路由、目录树、LRU 缓存、SSE、索引查询 |
| `RenderPool` | 1..8 子线程池 | 5 ~ 40 ms | ~25 MiB/线程 | `markdown-it` + KaTeX + Shiki + 中文分词 |
| `DocsWatcher` | `HttpWorker` 内 | 350 ms 防抖 | < 1 MiB | 无软链目录监听、中间态宽限确认、超限降级轮询 |

## 6. 双风格提示块（GitHub Alerts + MkDocs Admonitions）

### GitHub Alerts

> [!NOTE]
> 默认完全只读，仅放行 `GET` 与 `HEAD`，不会向磁盘写入任何缓存或日志文件。

> [!TIP]
> 按 `Cmd K`（或 `Ctrl K`）随时检索全部挂载项目的标题、章节与正文，按 `Tab` 在当前项目与全部项目间切换。

> [!IMPORTANT]
> 路径校验严格执行逐段 `lstat`，任何层级的软链接都会直接返回 404，避免越界读取。

> [!WARNING]
> 若修改 `port` 时目标端口已被占用，服务端会保留旧监听与旧 SSE 连接，不会中断当前阅读。

> [!CAUTION]
> 超过 `maxFileBytes`（默认 5 MiB）的超大文件会返回 `413`，避免撑爆工作线程内存。

### MkDocs Admonitions（含折叠块）

!!! info "标准信息块"
    支持 MkDocs 风格的 `!!! type "标题"` 语法，内部可继续嵌套列表与行内代码 `docs.include`。

??? note "默认折叠块（点击展开）"
    使用 `???` 渲染为原生 `<details>` 折叠面板，适合收纳较长的排查日志或推导过程。

???+ tip "默认展开折叠块"
    使用 `???+` 默认处于展开状态，同时仍允许读者手动收起。

### 普通引用

> 简洁的阅读界面不需要多余的装饰边框、荧光渐变或表情符号，把空间留给正文、代码、公式和图表本身。

---

[^1]: 脚注会自动收集到文档底部，并支持与正文之间的双向跳转。
