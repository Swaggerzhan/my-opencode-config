# Agent 定义放在哪里，OpenCode 如何加载

**插件自带的 Agent 留在插件包里。你自己写的 Agent 放在 OpenCode 的全局或项目目录里。**
两者都用 Markdown 定义角色、提示词和权限。下面的路径都在运行 OpenCode 服务的机器上。

## 文件放哪里

```text
<插件安装目录>/                        插件随包提供
  agents/
    main.md                            Main 的定义
    insight.md                         Insight 的定义
    ...
  my-opencode-config.jsonc             默认模型映射和 Provider 配置

~/.config/opencode/                    你自己的全局配置
  agents/
    reviewer.md                        自定义 Agent，所有项目可用
  my-opencode-config.jsonc             覆盖插件的模型映射和 Provider 配置

<项目目录>/.opencode/                  这个项目自己的配置
  agents/
    db-reviewer.md                     仅该项目使用的数据库审查 Agent
```

`<插件安装目录>` 是插件 `index.ts` 所在的目录。本地加载本仓库时，直接看
[`agents/main.md`](../agents/main.md) 和 [`agents/insight.md`](../agents/insight.md)。
通过插件命令安装时，OpenCode 从安装的插件包加载它们。插件不会把这些文件复制到
`~/.config/opencode/agents/`，所以这个目录为空也能看到 Main 和 Insight。

如果设置了 `XDG_CONFIG_HOME`，上面的 `~/.config/opencode/` 换成
`$XDG_CONFIG_HOME/opencode/`。

### 自己写一个 Agent，不指定模型

例如，在 `~/.config/opencode/agents/reviewer.md` 写入：

```markdown
---
description: 审查代码变更
mode: subagent
permissions:
  - action: edit
    resource: "*"
    effect: deny
---

审查当前变更，按严重程度列出问题、影响和验证方法。
```

文件名给出 ID `reviewer`，顶部 YAML 定义描述、运行模式和权限，正文是系统提示词。
OpenCode 直接加载这个文件。这个子 Agent 省略了 `model`，会继承父会话的模型。
只想在一个项目中使用时，把文件放在该项目的 `.opencode/agents/` 即可。

### 自己改 Main，应该改哪个文件？

- **只换模型**：改 `~/.config/opencode/my-opencode-config.jsonc` 的 `agents.main`，
  例如 `"main": "M-Kimi/kimi-k3#max"`。提示词和权限继续来自插件包。
- **自己定义 Main 的行为**：写 `~/.config/opencode/agents/main.md`，或在项目里写
  `.opencode/agents/main.md`。当正文提供了系统提示词，插件就跳过这个同名定义，
  包内 Main 的提示词、权限和模型映射都不会再被插件填入。需要固定模型时可在文件顶部写 `model`。

注意两个同名的 `agents` 配置项：OpenCode 原生的 `opencode.jsonc` 支持在
`agents.<id>` 下写[完整 Agent 定义](https://opencode.ai/docs/agents#jsonc)；
插件的 `my-opencode-config.jsonc` 中，`agents` 只存模型引用，单独添加映射不会创建 Agent。

## 文件如何变成可选的 Agent

```text
插件包里的 agents/*.md  +  插件模型映射  --> 插件读取，注册到当前 Location
全局或项目的 agents/*.md、opencode.jsonc --> OpenCode 读取，应用到同一份注册表
```

Location 是 OpenCode 服务端为工作目录和工作区维护的运行环境。每个 Location 有自己的
内存注册表。项目 A 空闲回收时，插件只释放 A 的注册回调，项目 B 仍能使用自己的 Agent。
用户的 Markdown 文件始终保存在原处。

[`setupAgents`](../src/agents.ts) 启动时读取包内模板，得到 `definitions: Agent.Info[]`，
并按 Agent ID 建立 `models: Map<string, Model.Ref>`。[`loadConfig`](../src/config.ts)
按 ID 合并包内和用户的模型映射，用户值优先。升级时，已有的全局配置文件会保留。

## 为什么要分两阶段注册

OpenCode 按注册顺序执行 `ctx.agent.transform` 回调。回调通过 `editor.update`
创建或修改指定 ID 的 Agent。**在 OpenCode 2.5.1 上实测，宿主在插件 `setup`
之后才应用用户配置。** 如果只在启动时写入全部规则，
后来的全局 `sbash: deny` 就会覆盖 Insight 的 `sbash: allow`。
权限取最后一条匹配规则，因此加载顺序直接决定工具能否使用。

```text
setupAgents
  读取模板和模型映射
  注册前置回调 → 首次直接填入完整定义，Agent 即可使用
  启动事件订阅和映射监听，返回清理函数

收到首个 directory 和 workspaceID 都匹配的 agent.updated
  注册后置回调 → 请求 ctx.agent.reload() → 结束这次事件订阅

此后 OpenCode 每次重建注册表
  从内置 Agent 开始
  前置回调 → 补齐缺失的 ID，设置默认 Agent 和 title
  宿主配置 → 应用全局权限、用户 Agent 定义、禁用项和 default_agent
  后置回调 → 填入仍由插件管理的定义和模型，检查主 Agent 是否可用
```

两次注册的对象是**回调**，不是两套 Agent。OpenCode 每次从新状态重放回调，
同一份权限不会随着重载反复追加。后置回调安装前，前置回调负责提供完整定义。

### 谁决定最终结果

- **用户定义**：`registerAgents` 跳过已被移除、隐藏、已有 `system` 或 `model` 的条目。
  除 `general` 外，已有描述或模式不是 `primary` 的条目也会跳过。
  内置 `general` 自带描述且是子 Agent，因此单独处理，允许包内模板接管。
- **权限**：模板规则排在全局规则之后。如果末尾是 OpenCode 的 `browser` 工具和
  `skill: browser` 两条保护规则，模板规则插在它们之前。
- **主 Agent**：前置回调把可用的 `main` 设为默认，用户的 `default_agent` 可以覆盖它。
  `hasMain` 只检查 `main` 存在、可见且模式为 `primary` 或 `all`。满足条件时才移除
  `build`、`plan`、`explore`。这里的可用性指能否选作主 Agent，与模型服务的连通性无关。
- **标题**：前置回调直接修改内置 `title`，设置 `steps = 1`，并应用有效的模型映射。

## 配置变更、升级与回收

| 触发条件 | 当前行为 |
| --- | --- |
| 保存 `my-opencode-config.jsonc` | [`watchMapping`](../src/mapping.ts) 通过 `watchConfig` 防抖 100 ms 后重新读取。解析后的映射有变化才调用 `ctx.agent.reload()`。Provider 由 [`setupProviders`](../src/providers.ts) 单独监听和重载 |
| 用户 JSONC 语法错误 | 冷启动时使用包内默认配置；热重载时记录警告，沿用当前实例的有效配置 |
| 某个模型引用字符串格式错误 | 该 ID 沿用上次有效引用；没有历史值时留空。其他有效引用仍可更新 |
| 更新插件或修改包内 Markdown | 新实例在 `setup` 时重新读取模板。单纯重放 Agent 回调只使用内存中的模板 |
| 单个模板读取或解析失败 | 记录警告并跳过该模板。若最终缺少可用的 `main`，保留内置主 Agent 作为兜底 |
| 设置插件选项 `agents: false` | 当前实例跳过 `setupAgents`。OpenCode 自行发现的用户 Agent 仍由宿主管理 |
| Location 回收、插件卸载或后续模块初始化失败 | [`setup` 的清理函数](../index.ts) 关闭本实例的映射监听，取消事件订阅，等待异步注册结束，再释放已注册的回调 |

**升级时注意**：如果全局 `agents/` 中还留有旧版生成的同名 Markdown，
OpenCode 仍会把它们当作文件定义加载，可能使新版模板或模型映射看起来没有生效。
确认文件归属并备份后，可将旧生成文件移出加载目录，保留自己的定义。

注册隔离解决的是跨 Location 误删。插件本身加载失败时，该实例的自定义 Agent
仍可能缺席。相关行为由[模板解析测试](../test/agents.test.ts)和
[注册与生命周期测试](../test/agents-setup.test.ts)覆盖。
