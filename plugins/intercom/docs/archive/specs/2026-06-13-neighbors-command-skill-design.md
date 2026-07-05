# Neighbors P1 设计：`/neighbors` 命令 + 协作 skill（已纳入设计评审修订）

> ⚠️ **已归档·时点快照(仅供溯源)。** 当时定了一个自动触发的协作 skill + 一个手动 NL 直通命令，引导会话报状态/查重/协调。
> **现状：部分沿用、部分被取代——**「自动协作 skill + 手动命令」概念沿用至今，但全部命名已改：skill `neighbors-coordination`→`intercom-coordination`、命令 `/neighbors:neighbors`→`/intercom:intercom`、MCP 工具 `neighbors_send/list/status/read`→去前缀的 `send`/`list`/`status`/`query`（`read`→`query`）、工具 id `mcp__plugin_neighbors_neighbors__*`→`mcp__plugin_intercom_chat__*`。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。

- 状态：设计已评审修订，待实现
- 日期：2026-06-13
- 关联：主设计 `2026-06-12-neighbors-design.md`（v2.1）

## 0. 设计评审修订记录（ecc:architect + 我的核查）

经 `ecc:architect` 评审，采纳多数意见；**两处对评审意见做了反驳/修正**（核查而非照单全收）：

- **采纳**：命令改为 NL 直通而非 `$0` 前缀分发（分发是用 prose 重造参数解析，脆弱）；收紧 skill 触发描述（按具体信号触发 + 明确"solo 任务跳过"）；正文内联工具参数名（`from/to/body/text/as`）；诚实记录命令路径的身份退化并指示"重读会话启动别名"；加强资产测试断言；补 README。
- **反驳 1（工具名格式）**：评审断言工具 id 为 `mcp__neighbors__neighbors__*`。但本会话实际观察到的格式是 `mcp__plugin_<plugin>_<server>__<tool>`（如 `mcp__plugin_serena_serena__find_symbol`、`mcp__plugin_ecc_exa__web_search_exa`）。故证据导向的 id 应为 ~~`mcp__plugin_neighbors_neighbors__<tool>`~~（现：`mcp__plugin_intercom_chat__<tool>`），而非评审猜测值。安装后实测确认为准。
- **反驳 2（影响夸大）**：评审称"省略 allowed-tools 会让每次主动调用都弹权限，扼杀采用"。实际 Claude Code 会**缓存工具批准**，至多每工具一次性提示，非每次。故 allowed-tools 是优化项而非采用关键；可省略并接受一次性提示。

## 1. 目标

为已实现的 neighbors 插件补"人与模型的可用性"：
1. **协作 skill（自动触发）**：让 Claude 在多会话协作时**主动**用 neighbors（报状态、查重、协调/交接）。
2. **手动命令（用户触发）**：给人一个可发现的入口手动操作。

## 2. 平台事实（claude-code-guide 核实）

- 命令已并入 skill；插件 `commands/*.md` = 扁平 skill。
- 命名空间 `/<插件>:<名称>`；`commands/` 与 `skills/` 共用，同名 skill 优先 → 避免同名。
- 自动发现，无需写 `plugin.json`。frontmatter 全可选；`disable-model-invocation: true`=仅用户触发；`argument-hint` 提示。
- 参数：`$ARGUMENTS`/`$0`/`$1`/具名。正文是给 Claude 的指令，可指示调 MCP 工具；`allowed-tools` 预批免提示。动态注入 `` !`cmd` ``。

## 3. 设计：1 skill（自动）+ 1 命令（手动直通）

### 3.1 协作 skill：`skills/neighbors-coordination/SKILL.md`

frontmatter（描述按具体信号触发，避免 solo 误触发 —— 评审 M3）：
```
---
name: neighbors-coordination
description: Coordinate work with other concurrent Claude Code sessions in the same repository using the neighbors plugin. Use this when you receive an injected message from another neighbor, when the user mentions another session/agent/worktree, or before starting substantial work that could overlap with parallel sessions — call neighbors_list to see who is online, and neighbors_status / neighbors_send to coordinate. Skip for ordinary solo tasks.
allowed-tools: mcp__plugin_neighbors_neighbors__neighbors_send, mcp__plugin_neighbors_neighbors__neighbors_list, mcp__plugin_neighbors_neighbors__neighbors_status, mcp__plugin_neighbors_neighbors__neighbors_read
---
```
> `allowed-tools` 工具名为**证据导向的最佳猜测**（依本机 `mcp__plugin_<plugin>_<server>__<tool>` 格式）；安装后实测确认，若不符则以实测名替换或省略（退化为一次性权限提示，不影响功能）。**不设 `disable-model-invocation`**（要自动触发）。

正文要点（内联确切参数名 —— 评审 H2；礼仪措辞与 `on-session-start.mjs:33` 注入文案保持一致 —— 评审 L1）：
1. 开工非琐碎任务时 `neighbors_status({ from: "<你的别名>", text: "<在做什么>" })` 报告进展。
2. 动手可能重叠的工作前先 `neighbors_list()`（返回含你自己，**呈现时排除自己** —— 评审 L2），看在线邻居及其当前任务，避免重复。
3. 协调/交接/请求审查：`neighbors_send({ from: "<你的别名>", to: "<邻居别名>" | "broadcast", body: "<内容>" })`。
4. 查看历史：`neighbors_read({ as: "<你的别名>" })`（`as` 与 `from` 是同一别名的不同用途，勿混）。
5. **礼仪**：仅在消息确实需要行动/回应时才回信，不要为确认而回信（防 ping-pong）。
6. 你的别名在会话启动时分配（上下文中"你是邻居 **X**"）；收到的邻居消息会在工作中自动注入。

### 3.2 手动命令：`commands/neighbors.md` → `/neighbors:neighbors`

改为 **NL 直通**（评审 M1：放弃 `$0` 前缀分发，诚实地"自然语言→选对工具"，单文件、无脆弱解析）：

frontmatter：
```
---
description: 手动与项目邻居（其他 Claude 会话）交互：查看在线邻居、发消息（点对点或广播）、更新自己状态、读历史消息。
argument-hint: "<自然语言，如：list / send jade-owl 你好 / status 正在改X / read>"
disable-model-invocation: true
---
```
正文（要点）：
- 用户想与项目邻居交互，其请求为：`$ARGUMENTS`。
- 据请求选用合适的 neighbors MCP 工具：查看→`neighbors_list`；发送→`neighbors_send({from,to,body})`（`to` 为别名或 `"broadcast"`）；更新状态→`neighbors_status({from,text})`；读历史→`neighbors_read({as})`。
- `from`/`as` 用你在**会话启动时被分配的别名**（上下文中"你是邻居 **X**"）；**请重读该别名再调用，不要臆测**。若工具报"缺少 from"，说明别名已不在上下文，应向用户说明而非猜测（评审 M4：诚实记录身份退化，长程/压缩后命令路径可能丢别名）。
- 无参或意图不明 → 复述用法（argument-hint）。

### 3.3 不做（YAGNI / 已决策）

- **不**用 `$0` 前缀分发命令（评审 M1：脆弱，已改 NL 直通）。
- **不**拆 per-verb 多命令文件（`/neighbors:list` 等）—— 列为后续 UX 升级项（评审 M1 选项 2）。
- 不加续跑上限（后续 userConfig，默认关）；不收紧信箱读权限（保持 §1.3 互信）。

## 4. 文件与改动

```
neighbors/
├── commands/neighbors.md                       # 新增：手动直通命令
├── skills/neighbors-coordination/SKILL.md       # 新增：协作 skill（自动）
└── README.md                                    # 更新：记录 /neighbors:neighbors 与协作 skill（评审 L3）
```
自动发现，**不改** `plugin.json`、不改任何运行时代码。

## 5. 测试 `tests/plugin-assets.test.mjs`（强化断言 —— 评审 M5）

- 两文件存在且 frontmatter 合法（`---` 开、再 `---` 闭）。
- 命令：`description` 非空；**`disable-model-invocation` 为布尔 `true`**（非字符串 `"true"`）。
- skill：`name`、`description` 非空；**不含 `disable-model-invocation`（或为 false）** —— 保证自动触发前提不被误关。
- skill 若含 `allowed-tools`，断言四个工具 id 都出现。
- 两文件正文均提及四工具名（`neighbors_send/list/status/read`），防漏接。
- 明确不覆盖"能被 Claude Code 加载/触发"（平台集成，靠真机验收）。

## 6. 风险 / 权衡

| 项 | 说明 | 处理 |
|---|---|---|
| `allowed-tools` 工具名 | 插件 MCP 工具 id 需安装后确认 | 用证据导向格式 `mcp__plugin_neighbors_neighbors__*`；实测确认；不符则省略（退化一次性提示） |
| 命令身份退化 | 长程/压缩后命令路径可能丢别名 | 指示重读会话启动别名；MCP 缺 `from` 即报错引导；诚实记录为平台限制 |
| skill 触发面 | description 决定 | 已按具体信号 + "skip solo" 收紧；真机观察微调 |
| `/neighbors:neighbors` 双名 | 命名空间+文件名同 | 接受（最贴近"输入 /neighbors"的直觉与可发现性）；per-verb 为后续项 |
