# my-opencode-config

个人 OpenCode 配置,以插件形式分发:agents、`sbash` 工具、
MCP 服务器、权限底线、全局指令、provider 配置、agent 模型映射与内置只读文档服务器。

要求:OpenCode V2(`opencode --version` ≥ 2.0)。

## 安装

### 方式一:插件命令安装(推荐)

直接指定 GitHub 仓库,一条命令完成:

```bash
opencode plugin add github:Swaggerzhan/my-opencode-config
opencode service restart
```

该命令会把插件写进全局配置 `~/.config/opencode/opencode.jsonc` 的
`plugins`,并安装到插件缓存。

- 跟踪分支:`github:Swaggerzhan/my-opencode-config#main`
- 钉版本:`github:Swaggerzhan/my-opencode-config#v0.1.0`
- 私有仓库:`opencode plugin add git+ssh://git@github.com/Swaggerzhan/my-opencode-config.git`

### 方式二:手动 clone 安装

适合想先审阅或改动再用的场景:

```bash
git clone https://github.com/Swaggerzhan/my-opencode-config.git
cd my-opencode-config
npm install   # 必须执行:本地路径加载不会自动安装依赖
```

然后把仓库的绝对路径加进全局配置 `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": ["/absolute/path/to/my-opencode-config"]
}
```

重启 OpenCode 生效。此方式下改动本地文件后重载即可,无需重新安装。

## 配置

插件 setup 首先初始化全局配置目录:默认 `~/.config/opencode/`,设置
`XDG_CONFIG_HOME` 时为 `$XDG_CONFIG_HOME/opencode/`。下文全局路径均遵循此规则。

包内 [`cli.json`](cli.json) 和 [`my-opencode-config.jsonc`](my-opencode-config.jsonc)
仅在目标文件不存在时复制。已有文件不修改、不合并,升级不覆盖,卸载保留;
后续更新由用户手动编辑这两份文件。初始化仅在服务端本地创建文件,不会修改远程客户端配置。

### my-opencode-config.jsonc(provider / agent 模型 / docs 服务器)

插件读取包内默认与全局目录中的用户配置:`agents` 按 agent 合并,
`providers` 与 `docs` 对象递归合并,数组与标量由用户值覆盖。provider 配置、agent
模型映射与 `docs` 文档服务器配置保存后均热重载。

`providers` 支持 `package`、`name`、`settings`、`headers`、`body`、`models`,
其中 `{env:...}` 会递归解析。解析后的 `settings.baseURL` 去除首尾空白后非空,
插件才注册该 provider。默认 provider ID 和环境变量如下,代码不强制这些前缀:

| 变量 | 用途 |
|---|---|
| `MY_OPENCODE_OPENAI_ENDPOINT` / `MY_OPENCODE_OPENAI_KEY` | `M-OpenAI`(gpt-6-sol / gpt-6.1-sol / gpt-6-astra,500K 上下文) |
| `MY_OPENCODE_DEEPSEEK_ENDPOINT` / `MY_OPENCODE_DEEPSEEK_KEY` | `M-DeepSeek`(deepseek-v4-pro/flash),兼 title 生成 |
| `MY_OPENCODE_KIMI_ENDPOINT` / `MY_OPENCODE_KIMI_KEY` | `M-Kimi`(kimi-k3),各 agent 的默认模型 |
| `MY_OPENCODE_XAI_ENDPOINT` / `MY_OPENCODE_XAI_KEY` | `M-xAI`(grok-4.5) |
| `TAVILY_API_KEY` | tavily 远程 MCP(默认以直连工具模式注入;缺变量不静默跳过,已有用户配置优先生效) |

环境变量必须设置在 OpenCode 服务进程中;仅在终端修改变量不会更新已运行的服务,
需重启服务并确保新进程继承这些变量。

`dep_search` 不再由插件自动注册;如需本地依赖图谱查询,见
[docs/codebase-memory-mcp.md](docs/codebase-memory-mcp.md),在自己的 `opencode.jsonc` 中配置。

### 文档服务器（`docs`）

插件内置一个随 `opencode service` 启停的**纯只读、无鉴权**本地 Markdown/HTML
文档服务器（运行在独立 HTTP 子线程 + 渲染线程池，不阻塞 OpenCode 主事件循环）：

- **离线渲染**：`markdown-it` + GFM + KaTeX 服务端公式 + Shiki 双主题高亮 + Mermaid 离线图表（含全屏缩放灯箱）+ GitHub Alerts / MkDocs Admonitions + 中文/英文内存全文搜索（`Cmd K`）。
- **AI 编辑实时同步**：SSE 局部无刷新更新（划词或灯箱打开时暂缓不打断）；支持高频写入防抖、中间态容错与删文件最后快照保留。
- **只读与无软链**：仅放行 `GET` / `HEAD`，零磁盘写入，严格拒绝所有层级软链接。

默认关闭（`enabled: false`）。在 `~/.config/opencode/my-opencode-config.jsonc` 中追加即可热启动，每个 `include` 条目填写项目**完整绝对路径**，自动暴露 `${project_dir}/docs/` 下的全部文档与静态资源：

```jsonc
{
  "docs": {
    "enabled": true,
    "host": "0.0.0.0",        // 仅本机访问用 "127.0.0.1"
    "port": 8001,             // 修改后热重绑端口，不丢旧连接
    "workers": 2,             // 渲染线程池大小（1..8），支持热扩缩容
    "include": [
      "/path/to/your-project",
      "/path/to/another-project"
    ]
  }
}
```

完整配置项与默认值见 [`my-opencode-config.jsonc`](my-opencode-config.jsonc)，渲染效果示例见 [docs/example.md](docs/example.md)，设计文档见 [docs/docs-server.md](docs/docs-server.md)。

### opencode.jsonc(可选的全局配置模板)

仓库附带的 [`opencode.jsonc`](opencode.jsonc) 保留插件、MCP、权限等配置,
不再含 provider 或根级 `model`。插件不会自动创建或加载此模板;
仍需用户手动复制或把所需段落合并进已有配置:

```bash
curl -o "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.jsonc" \
  https://raw.githubusercontent.com/Swaggerzhan/my-opencode-config/main/opencode.jsonc
```

### cli.json(TUI 键位)

`cli.json` 是 V2 终端客户端配置文件,不是 `cli.jsonc`。插件仅在服务端本地
全局目录缺少该文件时复制模板,包含本仓库的 TUI 键位与 subagent-magazine 插件。
已有文件需自行编辑或合并;远程客户端仍需在自己的全局目录配置 `cli.json`。

## 更新

```bash
opencode plugin check      # 检查有无更新
opencode plugin update github:Swaggerzhan/my-opencode-config
opencode service restart
```

未 pin tag/commit 时跟踪默认分支;pin 住的版本不会被 update 动。
手动 clone 安装的,直接 `git pull` 后重启即可。

注意:update/remove 的参数必须是 `plugins` 里的完整条目字符串
(如 `github:Swaggerzhan/my-opencode-config`),不能用
`opencode plugin list` 显示的短 ID,否则报 "Plugin is not configured"。

## 卸载

```bash
opencode plugin remove github:Swaggerzhan/my-opencode-config
opencode service restart
```

agents、工具与 MCP 均为插件运行时内存注册,卸载并重启服务后自动失效;
首次初始化复制的 `cli.json` 和 `my-opencode-config.jsonc` 会保留。手动 clone 安装的,
把配置里的路径条目删掉即可。

## agent 模型映射

每个 agent 用哪个模型,由
[`my-opencode-config.jsonc`](my-opencode-config.jsonc) 的 `agents` 决定,格式为
`"<agent-id>": "<provider>/<model>[#variant]"`。

直接编辑自动创建的 `~/.config/opencode/my-opencode-config.jsonc` 即可覆盖默认。
映射可引用此文件、`opencode.jsonc` 或 OpenCode 内置的模型。
默认 main / codeleader 使用 `M-Kimi/kimi-k3#max`,其余 agent 使用
`M-Kimi/kimi-k3`,title 使用 `M-DeepSeek/deepseek-v4-flash#max`;
包内 Kimi 模型模板已提供 `max` variant。

## 内容清单

### 主 agent

- **main**(默认):通用主力,持有全部工具。
- **codeleader**:牵头设计与代码实现,可派发 coder / codebuilder 子任务。
- **insight**:调研,可查依赖图谱(dep_search_*)和网络(tavily),可派发 scout。

### 子 agent

- **coder**:架构理解、设计文档与代码实现(mode 为 all,也可作主 agent)。
- **codebuilder**:跑构建、测试与代码生成(protoc、go build、go test、gofmt 等)。
- **general**:通用多步研究与执行。
- **scout**:只读侦察,搜索代码库与网络。

内置的 build / plan / explore 被移除,内置 general 由同名自定义 agent 接管。

### 工具

- **sbash**:白名单命令工具(git / openspec / ls / rm / rmdir,execFile 直接执行,
  不经过 shell)。codeleader / coder / insight 的命令执行只走 sbash。

### TUI 插件(`./tui`)

- **按目录过滤的会话列表(`session.list`)**:通过包内 `./tui` 入口自动加载(无需在
  `cli.json` 单独配置),接管 `/sessions`、`/resume`、`/continue` 及对应快捷键。
  保留 `ctrl+a` 切换「当前目录 / 全部项目」、`ctrl+r` 重命名、`ctrl+d` 删除等交互,
  但在「当前目录」模式下严格按精确目录(`directory`)过滤,避免同一 Git 仓库的多个
  并行克隆串会话。如需关闭,可在 `cli.json` 的 `plugins` 中为本包配置
  `options: { "sessionList": false }`。

## 插件选项

把全局配置 `plugins` 里的字符串条目改成对象形式即可逐项关闭:

```jsonc
{
  "plugins": [
    {
      "package": "github:Swaggerzhan/my-opencode-config",
      "options": {
        "agents": true,       // agent 内存注册 + 模型映射 + 内置 agent 裁剪 + 默认 agent
        "instructions": true, // AGENTS_.md 注入
        "tools": true,        // sbash + shell 剔除
        "mcp": { "tavily": true },
        "docs": true          // 内置只读 Markdown/HTML 文档服务器（需同时在配置中设 docs.enabled: true）
      }
    }
  ]
}
```
