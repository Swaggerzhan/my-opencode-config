# Antigravity 配置与安装说明

本目录包含面向 Google Antigravity（App 与 CLI `agy`）的配套配置：

- [`my-agy-config/`](my-agy-config/)：Antigravity 插件，镜像本仓库的 7 个自定义主/子 Agent 及其逐 Agent 权限策略（不含模型映射与 skills）。
- [`keybindings.json`](keybindings.json)：`agy` CLI TUI 快捷键模板，按仓库根目录 [`cli.json`](../cli.json) 的手感整理，需手动拷贝使用。

---

## 一、安装 Antigravity 插件（`my-agy-config`）

### 方式一：直接从 GitHub 子目录安装（推荐，无需先 clone）

```bash
agy plugin install https://github.com/Swaggerzhan/my-opencode-config/tree/main/antigravity/my-agy-config
```

`agy` 会临时拉取仓库并将 `antigravity/my-agy-config` 安装到 `~/.gemini/config/plugins/my-agy-config/`。后续更新再执行一次该命令即可。

### 方式二：通过 `plugins.json` 指向本地 clone（改完或 `git pull` 即生效）

适合本机已有仓库且会频繁调整配置的场景。在 `~/.gemini/config/plugins.json` 中指向父目录 `antigravity`（Antigravity 向下扫描一层目录）：

```json
{
  "entries": [
    { "path": "/absolute/path/to/my-opencode-config/antigravity" }
  ]
}
```

### 方式三：从本地 clone 复制安装

```bash
agy plugin validate --strict /absolute/path/to/my-opencode-config/antigravity/my-agy-config
agy plugin install /absolute/path/to/my-opencode-config/antigravity/my-agy-config
```

### 常用命令与切换方式

```bash
# 查看已安装插件
agy plugin list

# 查看可用自定义 Agent
agy agents

# 直接以指定主 Agent 启动 CLI 会话
agy --agent codeleader
```

- **CLI 会话中切换**：输入 `/agents`。
- **Antigravity App**：在对话界面的 Agent 选择器，或 **Customizations > Installed > Custom Agents** 中选用 `main`、`codeleader`、`coder`、`insight`。
- **模型选择**：插件不写死 `model`，按你在 App / CLI 当前所选模型运行（子 Agent 默认继承父会话模型）。
- **Skills**：Antigravity 已自动扫描 `~/.agents/skills/`，无需由插件打包。

### 插件内包含的 7 个 Agent 与权限边界

每个 Agent 都挂载了独立的 `PreToolUse` 策略 hook（[`my-agy-config/scripts/policy.mjs`](my-agy-config/scripts/policy.mjs)），父子 Agent 之间互不泄漏，异常时 fail-closed 拒绝：

| Agent | 角色 | 可用工具 | Shell / 额外硬拦截 |
| --- | --- | --- | --- |
| `main` | 主 | 读/写/改、shell、联网、子 Agent、MCP | 全量 shell 减去破坏性黑名单（递归 `rm`、`git push --force/-f`、`git reset --hard`、`git clean -f`、系统管理命令） |
| `codeleader` | 主 | 读/写/改、shell、子 Agent、MCP | 严格白名单（安全 `git`、`openspec`、`ls`、非递归 `rm`、`rmdir` + 只读搜索）；禁读 `build/**` 与 `*.pb.*`、禁改 `build/**`；子 Agent 仅允许 `coder`、`codebuilder` |
| `coder` | 主 + 子 | 读/写/改、shell、MCP | 同 `codeleader` 的 shell 白名单与 `build/**`/`*.pb.*` 限制；无子 Agent |
| `codebuilder` | 子 | 读、shell（无编辑工具，无 MCP） | 全量 shell 减去破坏性黑名单 |
| `insight` | 主 | 读/写/改、shell、联网、子 Agent、MCP | 同 `codeleader` 的 shell 白名单；子 Agent 仅允许 `scout` |
| `scout` | 子 | 读、shell、联网、MCP（无编辑工具） | 严格只读：只读搜索 + 26 个只读 `git` 子命令 |
| `general` | 子 | 读/写/改、shell、联网（无 MCP、无子 Agent） | 只读搜索 + 26 个只读 `git` 子命令 |

---

## 二、`agy` CLI 快捷键配置（`keybindings.json`）

Antigravity 插件不支持打包或自动写入快捷键配置，需手动拷贝 [`keybindings.json`](keybindings.json) 到 `~/.gemini/antigravity-cli/keybindings.json`。

> 注意：该文件**仅对 `agy` CLI 生效**；Antigravity App 桌面端需在 **Settings > Shortcuts** 中单独修改。文件必须是严格 JSON（不能写注释）。

### 安装快捷键（二选一）

**从本地 clone 拷贝：**

```bash
mkdir -p ~/.gemini/antigravity-cli
cp /absolute/path/to/my-opencode-config/antigravity/keybindings.json ~/.gemini/antigravity-cli/keybindings.json
```

**直接从 GitHub 下载：**

```bash
mkdir -p ~/.gemini/antigravity-cli
curl -fsSL -o ~/.gemini/antigravity-cli/keybindings.json \
  https://raw.githubusercontent.com/Swaggerzhan/my-opencode-config/main/antigravity/keybindings.json
```

重启 `agy` 生效。在 CLI 中输入 `/keybindings` 可查看合并后的完整键位并在外部编辑器中微调；想恢复全部默认键位时删掉该文件即可：

```bash
rm ~/.gemini/antigravity-cli/keybindings.json
```

### 与 OpenCode `cli.json` 的键位对照

**已在 `keybindings.json` 中覆盖的项：**

| 动作（`agy`） | 默认键 | 覆盖后 | 对应 `cli.json` 习惯 |
| --- | --- | --- | --- |
| `cli.exit` | `ctrl+d` | `alt+q` | 释放 `ctrl+d` 给半页下翻（`cli.exit` 受保护不可禁用；`/exit` 与连按两次 `ctrl+c` 也可退出） |
| `prompt.insert_newline` | `alt+enter`, `ctrl+j`, `shift+enter` | 增加 `ctrl+enter` | `input.newline` |
| `subagent.approve_fast` | `ctrl+k` | `alt+k` | 让出 `ctrl+k` 给输入框行尾删除，并与 `alt+j`（跳到待审批子 Agent）成对 |
| `navigation.page_up` / `navigation.page_down` | `pgup` / `pgdown` | `[]`（禁用） | `session.page.up` / `session.page.down`: `none` |
| `navigation.half_page_up` / `navigation.half_page_down` | `shift+up` / `shift+down` | `ctrl+u` / `ctrl+d` | `session.half.page.up` / `session.half.page.down` |
| `navigation.go_to_top` / `navigation.go_to_bottom` | `ctrl+home` / `ctrl+end` | `home` / `end` | `session.first` / `session.last` |

**`agy` 默认已与 `cli.json` 一致、无需覆盖的项：**

- `enter` 提交、`ctrl+c` / `esc` 中断、`ctrl+g` 打开外部编辑器、`ctrl+o` 展开/折叠思考与工具轨迹、`shift+tab` 切换执行模式、`↑`/`↓` 选择菜单。

**`agy` CLI 当前不支持的项：**

- `<leader>` 前缀组合键（如 `ctrl+n` 后接 `q`/`m`/`h`/`j`/`k`/`l`）。
- 按消息上下跳转（`alt+k`/`alt+j`/`alt+u`）、切模型快捷键（用 `/model`）、命令面板（`ctrl+p`）、直接循环切换 Agent（用 `/agents`）、`opencode-subagent-magazine` 插件。
- 受保护动作不可设为空数组：`cli.exit`、`cli.escape`、`cli.enter`。
