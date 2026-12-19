# Docs Server 设计文档

**设计草案，面向 `my-opencode-config`（OpenCode V2 插件）。** 在本插件内新增一个与 `opencode service` 绑定生命周期的**纯只读、无鉴权**文档服务器：按配置的完整 `project_dir` 路径暴露 `${project_dir}/docs/` 下的全部 Markdown 与 HTML 内容，支持丰富 Markdown 语法与离线渲染、独立子线程池并发处理，以及修改 `my-opencode-config.jsonc` 后的全链路热重载。

## 1. 背景与现状

**已观察**：
- 现有 `/project/docs_center` 基于 Python `mkdocs serve`（Material 主题）+ `nohup` 监听 `0.0.0.0:8000`，依赖外网 `unpkg.com` 加载 KaTeX，靠手工软链接聚合多项目文档。
- 本插件（`Plugin.define`，见 `index.ts`）通过 `opencode plugin add github:...` 分发，受 `test/packaging.test.ts` 约束不含 `build`/`prepare`/`install` 编译脚本；OpenCode V2（实测 v2.5.1，内置 Bun 运行时）按项目目录（`ctx.location`）多次调用 `setup(ctx)`。
- `loadConfig` / `watchConfig`（见 `src/config.ts`）已实现包内默认与 `~/.config/opencode/my-opencode-config.jsonc` 的递归合并（对象合并、数组与标量覆盖）及 100ms 防抖监听。
- 实测在 Bun 1.4.2、Node 24 与 `tsx` 下，直接 `new Worker(new URL("./*.ts", import.meta.url))` 启动嵌套 `node:worker_threads` 线程运行 `node:http`，以及通过 `closeIdleConnections()` + `close()` 热切换监听端口均正常工作。

## 2. 总体方案

### 2.1 架构视图：主线程零阻塞 + HTTP I/O 子线程 + 渲染线程池

插件主线程仅维护进程级单例与配置监听；全部 HTTP 连接、文件读取、树扫描、搜索查询运行在独立 **HTTP I/O 子线程（`HttpWorker`）**，CPU 密集的 Markdown/公式/代码高亮渲染与中文分词卸给 **渲染子线程池（`RenderPool`）**。

```text
my-opencode-config.jsonc                         浏览器 (仅 GET / HEAD)
        |                                                  |
        | fs.watch (100ms 防抖)                            | HTTP :port (数据)
        v                                                  v
+----------------------------------+             +----------------------------------+
| OpenCode 主线程 / DocsRuntime (2)|  控制通道   | HttpWorker 子线程 (1)            |
|  · 进程级单例 + refs 引用计数    | ----------> |  · 独立事件循环 + node:http      |
|  · loadConfig + 校验 + 串行队列  | MessagePort |  · 路由 / LRU 缓存 / 倒排索引    |
+----------------------------------+ (reload /   +--------+----------------+--------+
                                      rebind /            |                |
                                      shutdown)           | 异步只读 I/O   | MessagePort (渲染/分词)
                                                          v                v
                                               +--------------------+  +----------------------+
                                               | 磁盘只读数据源     |  | RenderPool 线程池 (3)|
                                               | · ${project}/docs  |  | · Worker 1..N (Shiki |
                                               | · 包内静态资产     |  |   + KaTeX + MD + 分词|
                                               +--------------------+  +----------------------+
```

- `(1)` **单 HTTP I/O 子线程并发能力**：`HttpWorker` 拥有独立事件循环，单线程通过异步 I/O 可并发承载数千 HTTP 连接；静态文件走流式 I/O、缓存命中走 O(1) 内存查找，CPU 密集渲染全部并发卸给 `RenderPool` 并做 Singleflight 去重，不阻塞网络响应，也完全不接触 OpenCode 主事件循环。
- `(2)` **进程级单例与生命周期绑定**：`DocsRuntime` 挂在 `globalThis[Symbol.for("my-opencode-config.docsRuntime")]` 并维护活跃 `setup(ctx)` 引用计数 `refs`；全进程仅存在一个 `watchConfig` 与一个 `HttpWorker`，全部 `Location` 释放或 `opencode service` 退出时统一销毁线程，不留孤儿进程。
- `(3)` **`HttpWorker` 直管 `RenderPool`**：Markdown 源码与渲染 HTML 全在子线程间流转，零流量经过 OpenCode 主线程；缓存、搜索索引、端口监听收敛在 `HttpWorker` 单点，保证热重载与扩缩容原子执行。

### 2.2 `HttpWorker` 内部模块与代码布局

```text
+--------------------------------------------------------------------------------------+
|                                HttpWorker (独立子线程)                               |
|                                                                                      |
|  [控制入口]  ControlChannel (接收 Main 控制指令)                                     |
|              ├─ server.rebind ──> HTTP Server (先绑新端口，断开旧 SSE 后关旧端口)    |
|              ├─ config.update ──> ProjectRegistry + 同步增删 Watcher + 清理缓存索引  |
|              └─ pool.resize   ──> RenderPoolMgr (动态扩缩 Worker 数量)               |
|                                                                                      |
|  [变更监听]  DocsWatcher (按实目录非递归 fs.watch，不跟软链，防抖 + 宽限确认)        |
|              └─ 触发缓存淘汰 / 树重扫 / 索引增量更新 ──> LiveHub (SSE 广播至浏览器)  |
|                                                                                      |
|  [数据入口]  HTTP Server (仅 GET / HEAD)                                             |
|                    |  路径解码 + 无软链校验 + ignore 过滤                            |
|                    v                                                                 |
|              Router (按 docsRoot 最长前缀匹配)                                       |
|        +-----------+------------+-------------+--------------+--------------+        |
|        | 首页 / 树 | MD / _api  | MD 未命中   | /_api/search | /raw & 资产  |        |
|        | & SSE 流  | 命中缓存   |             |              |              |        |
|        v           v            v             v              v              |        |
|  +-----------+ +-----------+ +------------+ +-----------+ +--------------+  |        |
|  |ProjectReg | |RenderCache| |RenderPool  | |SearchIndex| |StaticStreamer|  |        |
|  |+LiveHub   | | (内存 LRU)| |Mgr(去重/队)| |(内存倒排) | | (异步流式)   |  |        |
|  +-----------+ +-----------+ +-----+------+ +-----------+ +--------------+  |        |
|                                    |                                                 |
+------------------------------------|-------------------------------------------------+
                                     v
                           RenderPool (1..N 线程)
```

```text
src/
├── config.ts               # 扩展 PluginConfig.docs 解析与合并
└── docs/
    ├── index.ts            # setupDocs + 进程级单例 DocsRuntime + watchConfig 联动
    ├── config.ts           # DocsConfig 校验、默认值与 diff 计算
    ├── protocol.ts         # Main <-> HttpWorker <-> RenderWorker 消息类型
    ├── http-worker.ts      # HttpWorker 入口：HTTP Server、路由、缓存、SSE、池管理
    ├── watcher.ts          # DocsWatcher：无软链目录监听、防抖/宽限确认、超限降级轮询
    ├── render-worker.ts    # RenderWorker 入口：markdown-it + KaTeX + Shiki + 分词
    ├── tree.ts             # 无软链校验、目录树扫描、剪枝与单链压缩
    ├── search.ts           # 内存倒排索引与片段高亮抽取
    └── ui.ts               # HTML 页面模板、站内 CSS/JS、局部无刷新同步与离线资产
```

### 2.3 配置契约（`my-opencode-config.jsonc`）

包内默认 `docs.enabled: false`，用户开启后保存即热生效：

```jsonc
{
  "docs": {
    "enabled": false,          // true: 热启动；false: 热关闭并释放端口与线程
    "host": "127.0.0.1",       // 局域网访问设为 "0.0.0.0"
    "port": 8000,              // 改动后先绑定新端口成功再关旧端口
    "title": "Docs Center",
    "workers": 2,              // RenderPool 线程数（1..8），支持热扩缩容
    "mode": "include",         // "include"（第一期实现）| "exclude"（预留）
    "include": [               // mode="include"：显式完整 project_dir 路径列表
      "/project/ofs",
      "/project/ask",
      "/project/lumen"
    ],
    "exclude": [],             // mode="exclude"（预留）：自动发现后排除的目录/glob
    "ignore": [".*", "node_modules", "__pycache__", "*.tmp", "*.swp", "*~"], // docs/ 内忽略的名称与临时文件模式
    "maxFileBytes": 5242880    // 单文件读取上限，默认 5 MiB
  }
}
```

- **`mode: "include"`（当前期）**：仅挂载 `include` 中显式列出的 `project_dir`（自动检测 `${project_dir}/docs/`），直接支持任何本机真实目录，不依赖 OpenCode 的 `project.list`。
- **`mode: "exclude"`（预留）**：后续扩展时由主线程拉取 OpenCode 项目/会话目录并扣除 `exclude` 后推送至 `HttpWorker`，共用同一套 `ProjectRegistry` 与前端视图。

### 2.4 URL 路由与完整 `project_dir` 映射

项目身份就是规范化后的**完整绝对路径 `project_dir`**（如 `/project/ofs`、`/work/clone2/ofs`），URL 直接包含完整路径，以 `${project_dir}/docs` 作为根边界做**最长前缀匹配**：

| 路由 | 对应磁盘路径 | 响应行为 |
|---|---|---|
| `GET /` | 全部配置项 | 全局项目列表页（展示完整 `project_dir`） |
| `GET /p<project_dir>/docs/` | `${project_dir}/docs/` | 有 `README.md`/`index.md` 则渲染文档，否则渲染目录索引页 |
| `GET /p<project_dir>/docs/<rel>.md`（含 `.mdx`） | `${project_dir}/docs/<rel>.md` | 三栏 Markdown 阅读页（按需渲染 + 内存 LRU） |
| `GET /p<project_dir>/docs/<rel>.html`（含 `.htm`） | `${project_dir}/docs/<rel>.html` | 文档外壳 + 全高 `<iframe src="/raw...">` + 顶栏全屏入口 |
| `GET /p<project_dir>/docs/<dir>/` | `${project_dir}/docs/<dir>/` | 有 `README.md`/`index.md` 则渲染文档，否则渲染目录索引页 |
| `GET /p<project_dir>/docs/<rel>.<asset>` | 非 MD/HTML 白名单资源 | 直接流式返回（Markdown 内相对 `./img.png`、`./a.pdf` 原样生效） |
| `GET /raw<project_dir>/docs/<rel>` | 白名单原始文件流 | 供 HTML `<iframe>`、HTML 内部相对 CSS/JS/子页、查看原始 `.md` |
| `GET /_assets/<ver>/<file>` | 插件内置静态资产 | 站内 CSS/JS、KaTeX CSS+woff2、Mermaid JS（本地离线，强缓存） |
| `GET /_api/doc?project=...&path=...` | 指定文档增量渲染 | 返回最新正文 HTML、TOC、元信息与摘要，供前端无刷新局部替换 |
| `GET /_api/events?project=...&path=...` | 实时变更流（SSE） | 推送文档更新、删除、目录树变动与资源更新，无需手工刷新 |
| `GET /_api/search?q=...&project=...` | 内存索引查询 | `project` 为完整 `project_dir`，省略时搜全部项目 |
| `GET /_api/health` | 运行态状态 | 返回 `revision`、监听地址、已挂载项目数、池大小、SSE 连接数 |

### 2.5 纯只读、无鉴权与无软链规则

1. **纯只读表面**：仅接受 `GET` / `HEAD`，其余方法直接返回 `405 Method Not Allowed`（`Allow: GET, HEAD`）且不读取请求体；零磁盘写入、零落盘日志、零临时文件。
2. **明确不跟随软链接**：目录扫描跳过 `dirent.isSymbolicLink()`；请求校验从 `project_dir` 经 `docs` 到目标文件逐段 `lstat`，任一段为软链接直接返回 `404`。
3. **路径与后缀白名单**：解码每段路径并拒绝空字节、反斜杠、`.`/`..` 及命中 `ignore` 的路径段；静态流仅放行白名单扩展名（`.html` `.htm` `.md` `.mdx` `.css` `.js` `.mjs` `.json` `.png` `.jpg` `.jpeg` `.gif` `.webp` `.svg` `.ico` `.pdf` `.woff` `.woff2` `.ttf` `.otf` `.txt` `.csv` `.xml` `.map`），`.svg` 附加 `Content-Security-Policy: sandbox`。
4. **渲染安全清洗**：Markdown 经白名单 HTML Sanitizer 保留 KaTeX、Shiki、Admonition、表格、`<details>`/`<kbd>`，清除 `<script>`、`<iframe>`、`on*`、`javascript:`；全站附加 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 与严格 `CSP`。

### 2.6 Markdown 渲染与离线能力

- **语法管线（`RenderWorker`）**：`markdown-it` + GFM（表格、删除线、任务列表、脚注、自动链接）+ 定义列表 + `==高亮==`/`^上标^`/`~下标~` + YAML Frontmatter（复用 `yaml` 解析为顶部元信息徽标）。
- **公式（KaTeX SSR）**：支持 `$...$`、`$$...$$`、`\(...\)`、`\[...\]`，服务端直出 HTML+MathML（`trust: false`），CSS/woff2 从包依赖本地提供，离线零闪烁。
- **代码高亮（Shiki 双主题）**：按需懒加载语言语法，生成 `github-light` / `github-dark` CSS 变量，切换深浅色无需重渲染；支持行号、重点行高亮（`{2,4-6}`）、diff、语言徽标与一键复制。
- **图表（Mermaid 离线）**：仅在含 ` ```mermaid ` 的页面按需加载 `/_assets/.../mermaid.min.js`，跟随主题重绘，支持点击全屏拖拽/缩放灯箱。
- **双风格提示块与 `.mdx`**：同时支持 GitHub Alerts（`> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION]`）与 MkDocs Admonitions（`!!! note "标题"`、`???`/`???+` 折叠）；`.mdx` 剥离顶层 `import`/`export`，未知 JSX 标签温和转义。

## 3. UI 设计与交互逻辑（遵循 `de-ai-ui` 工程规范）

从零构建即前置执行「秩序 → 降噪 → 图标/图表精修 → 文案/排版提纯」四步规范，确保阅读器达到生产级克制质感。

### 3.1 视觉系统与 Design Tokens

#### 1) `8px` 空间栅格与对称对齐
- **结构尺寸全部落于 `8px` 基准**：顶栏高度 `56px`、左侧目录栏 `256px`、右侧 TOC `224px`、正文内边距 `24px / 32px`、主区块间距 `16px`、紧凑列表项 `8px`；仅图标与相邻文字微距允许 `4px`。
- **对称等宽与基线对齐**：首页项目卡片（宽屏 `grid-cols-2` 等分轨道）与目录索引卡片强制等宽对齐，顶栏、侧栏、正文、底栏左右外边界落于同一垂直基准线。

#### 2) 纯中性底色阶梯 + 90 / 8 / 2 单主色纪律
同时完整支持浅色与深色极性（跟随系统或手动切换），严禁蓝紫/荧光色偏渐变底与多主色撞色：

| 表面 / 层级 | 浅色极性（纯中性雾白） | 深色极性（纯中性炭黑） | 用途 |
|---|---|---|---|
| `L0` 画布底色 | `#F7F7F8` | `#0C0C0D` | 首页底层、侧边栏、顶栏底 |
| `L1` 内容表面 | `#FFFFFF` | `#151517` | 正文阅读区、项目/目录卡片、搜索弹窗底 |
| `L2` 悬浮与控件 | `#EFEFF1` | `#222225` | 悬停行、激活底、输入框、代码块、微标签 |
| 极弱结构线 | `rgba(15, 23, 42, 0.07)` | `rgba(255, 255, 255, 0.06)` | 仅用于三栏分界、表头与顶栏底线，卡片靠 `L0/L1` 明度差立层级 |
| 文字主 / 次 / 辅 | `#111827` / `#4B5563` / `#8E95A2` | `#FAFAFA` / `#A1A1AA` / `#71717A` | 严格拉开标题、正文、路径元信息与辅助图标主次 |
| 单产品主色（≤5% 面积） | `#2E63FF` | `#5B82FF` | 仅用于当前激活文档指示条、TOC 激活项、正文链接、搜索命中高亮 |

- **去描边牢笼**：卡片、侧栏分组、目录项不套高存在感 `1px` 彩色外框；Admonition 提示块采用极淡低饱和底色 + 左侧 `2px` 低饱和语义色条（emerald / amber / rose / primary），不画四周硬边框。
- **同心圆角阶梯**：搜索弹窗 `16px` → 项目/目录卡片、代码块、Mermaid 容器 `12px` → 按钮、输入框、侧栏激活行 `8px` → `HTML` 微标签、快捷键徽标 `6px`。

#### 3) 图标、图表与代码区精修
- **全页零 Emoji + 统一线性 SVG**：导航、搜索、主题、宽屏、折叠、复制、全屏图标统一采用 Lucide 风格内联单色 SVG，锁定 **`stroke-width="1.5"`**、`stroke="currentColor"`，尺寸与字号配对（`14px` 树节点 / `16px` 按钮 / `18px` 顶栏），默认采用辅助灰，仅 hover/active 提亮。
- **极简几何点替代多余图标**：项目就绪状态、侧栏激活态优先用 `6px` 几何圆点或左侧 `2px` 竖条表达；首页项目卡片整卡可点，右上角收敛为 `32px` 无框 hover 箭头图标（`ArrowUpRight`）。
- **Mermaid 定制中性皮肤**：初始化使用 `theme: "base"` 并把 `themeVariables` 绑定到当前极性的 `L1/L2` 中性灰阶、极弱线条与单主色，消除默认刺眼紫黄皮肤。
- **代码块去装饰**：无伪交通灯圆点，仅保留 L2 中性底、单行低对比头部（左语言名 + 右线性 SVG 复制按钮）与淡灰等宽行号。

#### 4) 文案提纯、字体栈与 `tabular-nums` 铁律
- **克制真实文案**：全页零营销口号、零感叹号、零全大写嘶吼标题（如用 `本页目录` 而非 `ON THIS PAGE`）；仅快捷键微标与极小表头允许 `11–12px` 低对比大写。
- **中英文无衬线 + 等宽字体栈**：
  - `--font-sans`: `"Plus Jakarta Sans", "Inter", "Geist", "MiSans", "PingFang SC", "HarmonyOS Sans SC", "Noto Sans SC", -apple-system, sans-serif`（正文 `15px / line-height 1.7`，H1 `28px / 600 / -0.02em`，H2 `20px / 600 / -0.015em`）；
  - `--font-mono`: `"JetBrains Mono", "Geist Mono", "Roboto Mono", ui-monospace, monospace`（代码、`project_dir` 路径、文件名）。
- **强制等宽数字**：首页文档计数、目录文件数、更新时间、代码行号、搜索结果计数与 Markdown 表格数值列全部启用 `font-variant-numeric: tabular-nums lining-nums`。

### 3.2 全局项目首页（`/`）

`L0` 画布承托对称等宽 `L1` 项目卡片（宽屏 2 列，窄屏 1 列），无重描边，右上角悬停显现极简跳转图标；未建 `docs/` 的配置项在底部弱提示。

```text
+--------------------------------------------------------------------------------------------+
| Docs Center                                          [ 搜索文档...   Cmd K ]    [theme]    |
+--------------------------------------------------------------------------------------------+
|  项目列表  4                                                   [ 按完整路径筛选...      ]  |
|                                                                                            |
|  +------------------------------------------+  +----------------------------------------+  |
|  | /project/ofs                       [↗]   |  | /project/ask                     [↗]   |  |
|  | /project/ofs/docs                        |  | /project/ask/docs                      |  |
|  | 12 md · 0 html · master, raft, tikv      |  | 3 md · 0 html · idea.md, idea2.md      |  |
|  +------------------------------------------+  +----------------------------------------+  |
|                                                                                            |
|  +------------------------------------------+  +----------------------------------------+  |
|  | /work/clone2/ofs                   [↗]   |  | /project/Mooncake                [↗]   |  |
|  | /work/clone2/ofs/docs                    |  | /project/Mooncake/docs                 |  |
|  | 12 md · 0 html · master, raft, tikv      |  | 4 md · 28 html · build/html, source    |  |
|  +------------------------------------------+  +----------------------------------------+  |
|                                                                                            |
|  未检测到 docs 目录  1                                                                     |
|  · /project/not-ready                                                                      |
+--------------------------------------------------------------------------------------------+
```

### 3.3 Markdown 三栏阅读页（`/p/project/ofs/docs/dir1/dir2/dir3/xxx.md`）

**深层目录交互逻辑**：左侧栏（`L0`，`256px`）仅展示当前 `project_dir` 的 `docs/` 树，跨项目通过顶栏完整路径选择器切换；不含 `.md`/`.mdx`/`.html` 的目录自动剪枝；无直属文件且仅有唯一子目录的链条压缩显示为 `dir1 / dir2/`（面包屑仍逐级可点）；默认展开顶层目录与当前文档的所有祖先路径，其余折叠；每层绘极弱竖引导线（`rgba(..., 0.07)`），4 层以上收窄步进。

```text
+--------------------------------------------------------------------------------------------+
| [home] [/project/ofs v] / dir1 / dir2 / dir3 / xxx.md   [● 实时] [搜索 Cmd K] [width] [theme] |
+-----------------------+--------------------------------------------------+-----------------+
| [筛选文件]            | raft  storage              [Raw .md]  [Copy MD]  | 本页目录        |
|                       | (删文件时此处展示弱提示条：已从磁盘移除·快照)    |                 |
|   AGENTS.md           | Region 状态机设计                                | ▌ 1. 架构概览   |
| > master              |                                                  |   1.1 节点角色  |
| v dir1 / dir2     (1) | 正文排版（76ch 标准 / 95rem 宽屏，宽表横滚）。   |   1.2 状态流转  |
| | v dir3              |                                                  |   2. 共识算法   |
| | | ▌ xxx.md      (2) | │ NOTE                                           |   3. 性能推导   |
| | |   yyy.md          | │ 支持 GitHub Alerts 与 MkDocs 折叠块（无外框）  |                 |
| | |   demo.html  HTML |                                                  |                 |
| | > other             | +----------------------------------------------+ |                 |
| > raft                | | Mermaid 图表（中性灰阶+主色皮肤）    [zoom]  | |                 |
| > tikv                | |   Client ---> Leader ---> Follower           | |                 |
|                       | +----------------------------------------------+ |                 |
|                       | 公式： P(x) = \sum_{i=1}^n w_i \cdot f_i(x)      |                 |
|                       |                                                  |                 |
|                       |   ts                                     [copy]  |                 |
|                       |   1  export function route(req: Request) {       |                 |
|                       |   2    return matchLongestPrefix(req.url)        |                 |
|                       |                                                  |                 |
|                       | 上一篇 dir3/aaa.md             下一篇 dir3/yyy.md |                 |
+-----------------------+--------------------------------------------------+-----------------+
```

- `(1)` 单链压缩节点：点折叠箭头仅展开/收起，点目录名进入 `/p/project/ofs/docs/dir1/dir2/` 目录索引页。
- `(2)` 文件名展示优先级：`frontmatter.title` → 首个 `# H1` → 文件名；悬停显示完整相对路径；激活项用单主色左竖条 + `L2` 柔和底色标记。

### 3.4 目录索引页（`/p/.../dir1/dir2/`）与 HTML 文档页（`/p/.../index.html`）

```text
[目录索引页：目录无 README.md / index.md 时渲染，等宽 2 列子目录卡 + 简洁文档列表]
+--------------------------------------------------------------------------------------------+
| [home] [/project/ofs v] / dir1 / dir2 /                      [搜索 Cmd K] [width] [theme]  |
+-----------------------+--------------------------------------------------------------------+
| (左侧树同上，          | dir1 / dir2                                                        |
|  当前目录高亮)         | /project/ofs/docs/dir1/dir2                                        |
|                       |                                                                    |
|                       | 子目录                                                             |
|                       | +------------------------------+  +------------------------------+ |
|                       | | dir3                     [↗] |  | other                    [↗] | |
|                       | | 2 md · 1 html                |  | 4 md · 0 html                | |
|                       | +------------------------------+  +------------------------------+ |
|                       | 文档                                                               |
|                       | overview.md          总览说明                          2026-12-18  |
+-----------------------+--------------------------------------------------------------------+

[HTML 文档页：隐藏右侧 TOC 释放全宽，iframe 隔离样式并保留站内相对跳转]
+--------------------------------------------------------------------------------------------+
| [home] [/project/Mooncake v] / build / html / index.html     [搜索 Cmd K]         [theme]  |
+-----------------------+--------------------------------------------------------------------+
| (左侧树同上，          | HTML  /project/Mooncake/docs/build/html/index.html      [新页全屏] |
|  index.html 高亮)     +--------------------------------------------------------------------+
|                       | <iframe src="/raw/project/Mooncake/docs/build/html/index.html" />  |
|                       |   (原 HTML 内容、自带 CSS/JS 与站内相对页面跳转完整可用)           |
+-----------------------+--------------------------------------------------------------------+
```

### 3.5 `Cmd K` 搜索弹窗、响应式与交付自检

```text
                  +--------------------------------------------------------+
                  | [search]  raft region                            [ESC] |
                  +--------------------------------------------------------+
                  | 范围:  [当前项目 /project/ofs]   [全部项目]            |
                  +--------------------------------------------------------+
                  | ▌ Region 状态机设计                               MD   |
                  |   /project/ofs / raft/region.md  #状态流转             |
                  |   ...处理 Raft 心跳与 Region 分裂...                   |
                  |                                                        |
                  |   Region API Reference                          HTML   |
                  |   /project/Mooncake / build/html/api.html              |
                  +--------------------------------------------------------+
                  | Up/Down 选择   Enter 打开   Tab 切换范围               |
                  +--------------------------------------------------------+
```

- **实时同步与阅读保护**：顶栏右侧提供极简实时状态切换（`6px` 中性/柔和绿几何圆点 + `实时` / `暂停`，无闪烁动效）；收到 SSE 变更后通过 `/_api/doc` 局部替换正文与 TOC 并保持滚动位置，无需手工 `F5`。当用户正在选中文本或打开 Mermaid 放大灯箱时暂缓替换，仅展示弱提示条「文档已更新 · 点击应用」避免打断阅读。
- **文件被删时的阅读体验**：当前打开的文件被 AI 删除时，**不直接跳转 404 或清空页面**——正文保留最后一次渲染快照，顶部出现弱提示条（`该文件已从磁盘移除 · 当前展示最后一次快照` + `返回上级目录` / `项目首页`），同时左侧目录树实时移除该节点；若文件后续被重建，提示条自动消失并恢复实时同步。直接访问或刷新已删 URL 时返回带完整外壳与最新左侧树的 `404` 页面。
- **响应式断点**：`≥1280px` 完整三栏；`900~1279px` 右侧 TOC 收折为正文顶部折叠条；`<900px` 左树收进顶栏抽屉。
- **前端状态**：主题极性、宽屏开关、实时同步开关、手动折叠状态仅存浏览器 `localStorage`，服务端零状态写入。
- **UI 交付自检项（`de-ai-ui` 红线）**：`8px` 栅格与等宽对齐；深浅两套纯中性灰阶无色偏渐变 + 仅 1 个主色（≤5% 面积）；无多余卡片描边、圆角按同心阶梯（卡片 ≤12px）；0 装饰 Emoji、全线性 `1.5px` SVG 图标与定制中性 Mermaid 皮肤；0 感叹号与 AI 废话；中英文现代无衬线字体栈 + 全部计数/日期/行号/表格数值启用 `tabular-nums`。

## 4. 实现设计

### 4.1 数据结构

#### 1) 配置与项目注册表（`DocsRuntime`、`HttpWorker`）

```ts
export interface DocsConfig {
  enabled: boolean
  host: string
  port: number
  title: string
  workers: number               // 1..8
  mode: "include" | "exclude"
  include: string[]             // 规范化 project_dir 绝对路径
  exclude: string[]             // 预留
  ignore: string[]
  maxFileBytes: number
}

export interface ProjectEntry {
  projectDir: string            // 唯一键：完整绝对路径
  docsRoot: string              // `${projectDir}/docs`
  status: "ready" | "missing_docs"
  docCount: { md: number; html: number }
  tree?: DirNode
  treeBuiltAt: number
}
// ProjectRegistry: byDir: Map<string, ProjectEntry>; rootsByLengthDesc: ProjectEntry[]
```

- **serves**：`/` 列表、URL 最长前缀路由、`/_api/search` 按项目过滤。
- **scale**：5~50 个项目，< 50 KB。
- **maintained by**：`DocsRuntime` 经 `config.update`/`server.rebind` 推送，`HttpWorker` 原子替换。
- **lifecycle**：随 `HttpWorker` 初始化，配置变更时重建。

#### 2) 目录树节点（`HttpWorker`）

```ts
export type TreeNode = DirNode | FileNode
export interface DirNode {
  kind: "dir"
  name: string                  // 单链压缩展示名，如 "dir1 / dir2"
  relPath: string               // 规范相对路径，如 "dir1/dir2"
  segments: string[]            // 逐级路径段，供面包屑生成链接
  hasIndexMd: boolean
  children: TreeNode[]          // 目录在前、文件在后，自然排序；已剪枝
}
export interface FileNode {
  kind: "file"
  format: "md" | "html"
  name: string                  // 文件名
  title: string                 // 提取标题
  relPath: string               // 如 "dir1/dir2/dir3/xxx.md"
  mtimeMs: number
  size: number
}
```

- **serves**：左侧递归树、目录索引页、上下篇邻接查找。
- **scale**：每项目 10~500 文件，每节点 ~200 B，单项目 < 150 KB。
- **maintained by**：`HttpWorker` 由 `DocsWatcher` 变更事件驱动重建（400ms 防抖），无监听覆盖时兜底 2000ms TTL；浏览器强制刷新（`Cache-Control: no-cache`/`max-age=0`）立即重扫。
- **lifecycle**：纯内存按需构建，项目移除时释放。

#### 3) 渲染 LRU 缓存与并发去重（`HttpWorker`）

```ts
export interface RenderCacheEntry {
  key: string                   // `${absPath}\0${ino}\0${mtimeMs}\0${ctimeMs}\0${size}\0${renderRev}`
  html: string
  toc: Array<{ level: number; id: string; text: string }>
  frontmatter: Record<string, unknown>
  title: string
  hasMermaid: boolean
  hasMath: boolean
  byteSize: number
}
// RenderCache: Map<string, RenderCacheEntry> (O(1) LRU，上限 64 MiB / 300 篇)
// InflightRenders: Map<string, Promise<RenderCacheEntry>> (同键 Singleflight)
```

- **serves**：重复访问 O(1) 响应；并发冷访问合并为单次渲染。
- **scale**：硬上限 64 MiB 或 300 条。
- **maintained by**：每次 `.md` 请求通过一致性快照校验命中缓存则返回，未命中经 `InflightRenders` 派发 `RenderPool` 回填；文件删除、项目移除或 `renderRev` 递增时立即淘汰失效项。
- **lifecycle**：纯内存，随进程销毁。

#### 4) 内存搜索索引（`HttpWorker` 持有，`RenderPool` 分词）

```ts
export interface SearchDoc {
  id: number
  projectDir: string
  relPath: string
  format: "md" | "html"
  title: string
  headings: Array<{ id: string; text: string }>
  plainText: string
  mtimeMs: number
  size: number
}
// SearchIndex: docs: Map<string, SearchDoc>; inverted: Map<string, Set<number>>
```

- **serves**：`/_api/search` 跨项目/单项目毫秒级中英文搜索。
- **scale**：1000 篇 10 KB 文档约 15~25 MiB。
- **maintained by**：`DocsWatcher` 或树扫描发现新增/修改/删除后，删除立即移除 `docId`，增改经 1500ms 防抖合并后低优先级分批交给 `RenderPool`（`Intl.Segmenter("zh")` + 英文分词 + CJK 二元组）增量更新；项目被热重载移除时删除关联 `docId`。
- **lifecycle**：纯内存后台增量维护。

#### 5) 实时变更监听与 SSE 订阅中心（`HttpWorker`）

```ts
export interface SseClient {
  id: number
  res: ServerResponse
  projectDir?: string           // 省略表示订阅首页全局项目状态
  relPath?: string              // 当前打开文档的相对路径（可选）
}
export type LiveEvent =
  | { type: "doc.updated"; projectDir: string; relPath: string; version: string }
  | { type: "doc.deleted"; projectDir: string; relPath: string; nearestDir: string }
  | { type: "tree.updated"; projectDir: string; treeHash: string }
  | { type: "asset.updated"; projectDir: string; relPath: string; version: string }
  | { type: "project.updated"; projectDir: string; status: "ready" | "missing_docs" }
// DocsWatcher: watchedDirs: Map<string, FSWatcher> (全局上限 512 目录，超限或 ENOSPC 降级轮询)
// LiveHub: clients: Set<SseClient> (附 25s 心跳保活，rebind/shutdown 时全部主动断开)
```

- **serves**：文档/目录/图片变动实时推送至浏览器，消除手工刷新。
- **scale**：单用户常见 1~20 个浏览器标签页、10~100 个监听目录，< 1 MiB。
- **maintained by**：`HttpWorker` 随 `ProjectRegistry` 同步增删目录监听；新建/删除子目录时动态挂载或释放句柄。
- **lifecycle**：随 `HttpWorker` 启停，`shutdown` 时关闭全部 `FSWatcher` 与 SSE 连接。

#### 6) 跨线程消息协议

```ts
export type ControlRequest =
  | { type: "start"; revision: number; config: DocsConfig }
  | { type: "config.update"; revision: number; config: DocsConfig }
  | { type: "server.rebind"; revision: number; config: DocsConfig }
  | { type: "pool.resize"; revision: number; workers: number }
  | { type: "shutdown"; revision: number }

export type ControlResponse =
  | { type: "ack"; revision: number; bound?: { host: string; port: number } }
  | { type: "error"; revision: number; message: string; keptPrevious: boolean }

export type RenderJob =
  | { id: number; type: "render.md"; absPath: string; source: string; renderRev: number }
  | { id: number; type: "tokenize"; absPath: string; format: "md" | "html"; source: string }
```

### 4.2 核心流程与算法

#### 流程 1：配置热重载（全场景覆盖，串行无竞态）

```mermaid
sequenceDiagram
    participant FS as my-opencode-config.jsonc
    participant Main as DocsRuntime (主线程)
    participant HTTP as HttpWorker
    participant Pool as RenderPool

    FS->>Main: fs.watch 触发，loadConfig(true) 并校验 (1)
    alt enabled: false -> true
        Main->>HTTP: 创建 HttpWorker 并发送 start(rev, cfg)
        HTTP->>Pool: 启动 workers 个 RenderWorker
        HTTP-->>Main: ack(rev, bound)
    else enabled: true -> false
        Main->>HTTP: shutdown(rev) (2)
        HTTP->>Pool: drain 并 terminate 全部 RenderWorker
        HTTP-->>Main: ack(rev) 并由主线程 terminate HttpWorker
    else host / port 变更
        Main->>HTTP: server.rebind(rev, cfg) (3)
        HTTP-->>Main: ack(rev, newBound) 或 error(keptPrevious=true)
    else workers 变更
        Main->>HTTP: pool.resize(rev, n)
        HTTP->>Pool: 扩容新 Worker 或 drain 后终止多余 Worker
        HTTP-->>Main: ack(rev)
    else include / title / ignore 等变更
        Main->>HTTP: config.update(rev, cfg) (4)
        HTTP-->>Main: ack(rev)
    end
```

- `(1)` 非法 JSONC 或非法字段（如 `port` 越界、`workers < 1`）在主线程拦截并告警，不向 Worker 发指令；`DocsRuntime` 用单条 `pendingReload` Promise 链串行化连续保存，附单调 `revision` 防止乱序竞态。
- `(2)` `HttpWorker` 主动关闭全部 `DocsWatcher` 句柄与活跃 `sseClients`（调用 `res.end()`），再调用 `closeAllConnections()` + `close()` 立即释放端口。
- `(3)` 先新建 `http.Server` 并 `listen(newHost, newPort)`，仅在绑定成功后切换引用、主动断开旧 server 上的 `sseClients` 并对旧 server 调 `closeIdleConnections()` + `close()`；若新端口被占（`EADDRINUSE`），旧服务与现有 SSE 保持原样运行。
- `(4)` `HttpWorker` 原子替换 `ProjectRegistry`，同步增删 `DocsWatcher` 目录监听，淘汰被移除项目的缓存与搜索索引，对新增项目异步启动低优先级索引，并向首页 SSE 客户端广播 `project.updated`。

#### 流程 2：HTTP 请求分发与无软链校验

```text
onRequest(req, res)
  if req.method not in ["GET", "HEAD"] -> return 405 (Allow: GET, HEAD)
  route = matchRoute(req.url, registry.rootsByLengthDesc)
  if route is "/" | "/_assets/..." | "/_api/..." -> handleBuiltinRoute(route)

  resolved = verifyPathNoSymlink(route.entry.projectDir, route.relSegments, config.ignore)
  if not resolved -> return 404                     # 越界、命中 ignore 或存在软链

  if route.prefix == "/raw" or (resolved.isFile and ext not in [".md", ".mdx", ".html", ".htm"])
    if ext not in RAW_ALLOWLIST -> return 403
    if resolved.stat.size > config.maxFileBytes -> return 413
    return streamFile(resolved.absPath)             # 纯异步流式输出

  tree = await ensureTree(route.entry, isForceReload(req))
  if resolved.isDir
    if hasIndexMd(resolved.absPath) -> renderMd(indexFile, tree)
    else -> renderDirIndex(dirNode, tree)
  if ext in [".html", ".htm"] -> renderHtmlShell(route, tree)   # Shell + iframe(/raw/...)
  # .md / .mdx：检查 LRU 缓存，未命中则做一致性快照读取并 Singleflight 派发 RenderWorker
  cacheKey = `${resolved.absPath}\0${st.ino}\0${st.mtimeMs}\0${st.ctimeMs}\0${st.size}\0${renderRev}`
  doc = renderCache.get(cacheKey) ?? await singleflight(cacheKey, () => readAndRender(resolved))
  return renderMdPage(doc, tree)
```

```text
verifyPathNoSymlink(projectDir, relSegments, ignorePatterns)
  st = await lstat(projectDir)                      # projectDir 本身不得为软链
  if not st.isDirectory() or st.isSymbolicLink() -> return null
  cur = projectDir
  for seg in ["docs", ...relSegments]
    if seg is "" or "." or ".." or matchesIgnore(seg, ignorePatterns) -> return null
    cur = path.join(cur, seg)
    st = await lstat(cur)
    if st.isSymbolicLink() -> return null           # 任一层软链直接拒绝
  return { absPath: cur, stat: st }

buildPrunedTree(docsRoot, relDir, depth)
  if depth > 16 -> return null
  dirs = [], files = []
  for e in await readdir(path.join(docsRoot, relDir), { withFileTypes: true })
    if e.isSymbolicLink() or matchesIgnore(e.name) -> continue
    if e.isDirectory()
      sub = await buildPrunedTree(docsRoot, joinRel(relDir, e.name), depth + 1)
      if sub != null -> dirs.push(sub)              # 剪枝空目录与纯代码目录
    else if e.isFile() and ext(e.name) in [".md", ".mdx", ".html", ".htm"]
      files.push(makeFileNode(e))
  if dirs.length == 0 and files.length == 0 -> return null
  if relDir != "" and files.length == 0 and dirs.length == 1
    return compactChain(relDir, dirs[0])            # 单链压缩："dir1 / dir2"
  return { kind: "dir", ..., children: [...sortNatural(dirs), ...sortNatural(files)] }
```

#### 流程 3：文档实时监听、AI 高频/中间态防抖与删文件处理

AI Agent 编辑文档常表现为**短时间高频连续修改、先截断（0 B）后写入、临时文件原子替换、尚未写完的半成品 Markdown，以及批量重命名/删除**。服务端按以下机制逐层处理：

```text
1. 无软链目录监听 (DocsWatcher)
   - 对每个 ready 项目仅在 ${project_dir}/docs/ 下的真实非忽略子目录逐个挂非递归 fs.watch
     (不依赖 recursive 误扫软链或 node_modules；忽略 .* / *.tmp / *.swp / *~)
   - 对 missing_docs 项目非递归监听 projectDir，检测到真实 docs/ 创建即自动挂载并广播 project.updated
   - 监听到新子目录创建自动挂载 watcher；目录被删立即 close 句柄防 fd 泄漏
   - 全局上限 512 个目录 watcher；超限或遇到 ENOSPC/EMFILE 时，对超出部分自动降级为
     「仅当存在活跃 SSE 连接时每 2s 轻量轮询」，不崩溃也不耗尽 Linux inotify 配额

2. 防抖、宽限确认与一致性快照读取（应对高频修改与中间态）
   fs.watch 原始事件
     ├─ 按文件防抖 350ms（持续流式写入时设 2000ms max-wait，定期刷新进度而非无限干等）
     ├─ 按项目树防抖 400ms（重算目录树，仅当 treeHash 变化才推送 tree.updated）
     └─ 搜索索引合并防抖 1500ms（低优先级入队，不抢占前台页面渲染）

   防抖到期后执行 settleCheck(absPath):
     st = lstat(absPath)
     if ENOENT or (st.isFile and st.size == 0):
       # 可能是原子替换重命名间隙，或 O_TRUNC 后尚未写完；宽限 400ms 二次确认
       sleep(400ms) -> re-lstat(absPath)
     if 仍 ENOENT -> 确认删除：立即淘汰 RenderCache + 删除 SearchIndex，推送 doc.deleted + tree.updated
     if 仍存在且非软链 -> 淘汰该路径旧缓存，按类型推送 doc.updated / asset.updated

   readConsistentFile(absPath)（防止读到写一半的撕裂内容污染缓存）:
     for attempt in 1..3:
       st1 = lstat(absPath); raw = readFile(absPath); st2 = lstat(absPath)
       if sameMeta(st1, st2) and raw.byteLength == st2.size:
         return { raw, stat: st2, cacheable: true }   # 快照一致，安全写入 RenderCache
       sleep(80ms * attempt)
     return { raw, stat: st2, cacheable: false }       # 仍在连续写入：可展示但绝不写入缓存

3. 半成品 Markdown 语法容错（中间态不炸页）
   - YAML Frontmatter 解析失败：降级忽略 frontmatter 直接渲染正文，不抛 500
   - KaTeX 未闭合或非法公式：throwOnError: false，安静渲染原公式文本
   - Mermaid 语法未写完：前端捕获 mermaid.render() 异常，实时同步时优先保留上一版有效 SVG，
     首次加载则退化为代码块 + 弱提示「图表语法未完成」，禁止渲染默认红色报错炸弹图
   - 未闭合代码围栏：markdown-it 自然渲染至文末，待下一轮防抖事件到达自动恢复

4. 删文件与删目录的前端行为
   - 正在阅读该文件的标签页收到 doc.deleted：
       保留当前屏幕最后一次渲染快照 + 正文顶部展示弱提示条「该文件已从磁盘移除」及上级目录/首页链接
       + 左侧目录树同步移除该项；若随后原路径重新创建，收到 doc.updated 自动消除提示条并恢复同步
   - 新访问或 F5 刷新已删路径：返回带完整外壳与最新左侧树的 404 页面（含最近存在祖先目录入口）
   - HTML 页及同目录资源更新：平滑刷新 iframe；图片等静态资源更新：给匹配 <img> 附加新版本参数原地刷新
```

## 5. 容量估算

假设：挂载 15 个项目、共 600 篇文档（平均 12 KB/篇），`workers = 2`，`RenderCache` 上限 64 MiB。

| 指标 | 估算值 | 依据 |
|---|---|---|
| 常驻内存（冷启动） | 60 ~ 90 MiB | 1 `HttpWorker`（~20 MiB）+ 2 `RenderWorker`（Shiki 按需加载常见语言各 ~20~35 MiB） |
| 常驻内存（满载稳态） | 130 ~ 180 MiB | 叠加 `RenderCache` ≤ 64 MiB + `SearchIndex` ~15 MiB + 目录树 < 2 MiB |
| 缓存命中延迟 / 吞吐 | < 1 ms / 数千 QPS | 单次 `lstat` + 内存 Map 读取 |
| 冷渲染延迟（单篇 MD） | 5 ~ 40 ms | `markdown-it` + KaTeX + Shiki（首次加载某语言约 60 ms，后续复用） |
| 磁盘写入量 | **0 B** | 无任何写盘路径 |

## 6. 边界情况处理

- **多 Location 并发 `setup(ctx)`**：进程级单例 `DocsRuntime` 共享首次启动 Promise，仅挂一个 `watchConfig` 与一个 `HttpWorker`。
- **编辑器原子保存配置文件（vim/VS Code）**：`watchConfig` 监听目录 `globalConfigDir()` 而非文件 inode（已观察，见 `src/config.ts`），保存后 100ms 内触发热重载。
- **配置项尚无 `docs/` 目录**：保留在 `ProjectRegistry`（`missing_docs`）并监听 `projectDir`，AI 创建 `docs/` 后自动挂载并推送至首页，无需重启或改配置。
- **AI 高频改写、中间态与文件删除**：通过 `DocsWatcher` + 防抖/宽限确认 + `readConsistentFile` 快照校验 + 半成品容错渲染 + SSE 局部无刷新同步自动跟进；编辑产生的 `.*`/`*.tmp`/`*.swp`/`*~` 临时文件自动忽略；文件被删时正在阅读的页面保留最后快照并提示，不粗暴打断或跳空。
- **Linux `inotify` 配额受限**：按实目录监听并设全局 512 目录上限，遇到超限或 `ENOSPC`/`EMFILE` 自动降级为仅在有 SSE 订阅时每 2s 轮询，保证服务稳定。
- **OpenCode `/reload` 代码重载**：`DocsRuntime` 在模块顶层记录 `codeGeneration`，即使存在多个活跃 Location（`refs > 1`）时局部触发 `/reload`，检测到新版本挂载即自动重启 `HttpWorker` 加载新代码，SSE 前端自动重连。
- **Worker 异常崩溃**：`RenderWorker` 崩溃时立即拒掉其在途任务（503）并拉起替代 Worker；`HttpWorker` 异常退出时 `DocsRuntime` 按退避重启并重发最新配置。
- **中文与特殊字符路径**：URL 逐段 `encodeURIComponent`/`decodeURIComponent`，保留 `/` 分隔符，非法编码返回 `400`。

## 7. 风险与应对

- **风险 1（依赖体积增加）**：`shiki` + `katex` + `mermaid` 会增加 `node_modules` 体积（推断 ~40~70 MiB）。
  - 应对：`shiki` 用按需语言加载，`mermaid` 仅引用预构建单文件；落盘前实测 `opencode plugin add` 安装耗时并验证 `test/packaging.test.ts` 通过。
- **风险 2（巨型或病态 Markdown 拖死单个 `RenderWorker`）**：触发条件为超长复杂表格/公式占满单次解析。
  - 应对：单文件上限 `maxFileBytes`（5 MiB）+ 单任务 15s 超时；超时直接 `terminate()` 并重建该 Worker，隔离故障且不影响主进程。
- **风险 3（运行时模块解析差异）**：已观察 Bun 1.4.2 与 `tsx` 支持 Worker 内无后缀 `.ts` 导入，原生 Node 24 要求带 `.ts`。
  - 应对：统一 Worker 内相对导入风格，在 `test/` 中同时覆盖 `tsx` 单元测试与 Bun 热重载集成测试（覆盖配置变更、端口重绑、扩缩池、软链拒绝与方法白名单）。
- **风险 4（大仓库冷建搜索索引争抢渲染 CPU）**：触发条件为新增含上千篇文档的项目。
  - 应对：索引任务走低优先级小批次队列，前台实时页面渲染始终优先抢占空闲 `RenderWorker`。
