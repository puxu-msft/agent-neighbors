# Neighbors P1 实现计划：`/neighbors` 命令 + 协作 skill

> ⚠️ **已归档·时点快照(仅供溯源)。** 给插件加自动触发的协作 skill + 用户手动直通命令，提升多会话主动协作与人工可控性。
> **现状：概念沿用、命名全被取代——** 命令/skill 这对资产仍在，但产品改名后 skill `neighbors-coordination`→`intercom-coordination`、命令 `/neighbors:neighbors`→`/intercom:intercom`、工具名 `neighbors_send/list/status/read`→去前缀（`read`→`query`）、`mcp__plugin_neighbors_neighbors__*`→`mcp__plugin_intercom_chat__*`、目录 `skills/neighbors-coordination/`→`skills/intercom-coordination/`。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。

> REQUIRED SUB-SKILL：subagent-driven-development。步骤用 `- [ ]`。

**Goal:** 给 neighbors 插件加一个自动触发的协作 skill 与一个用户手动直通命令，提升模型主动协作与人工可控性。

**Architecture:** 纯插件资产（markdown），自动发现，不改任何运行时代码。命令=NL 直通（非前缀分发），skill=按具体信号自动触发。加一个轻量资产校验测试。

**Spec:** `docs/archive/specs/2026-06-13-neighbors-command-skill-design.md`（已评审修订）

---

## 文件结构

```
neighbors/
├── commands/neighbors.md                   # 新增
├── skills/neighbors-coordination/SKILL.md   # 新增
├── tests/plugin-assets.test.mjs             # 新增
└── README.md                               # 修改（追加 P1 用法段）
```
不改 `plugin.json`、`.mcp.json`、`hooks/`、`scripts/`、`mcp/`。

---

## Task 1: 协作 skill（先写校验测试 → 再写资产 → 测试通过）

**Files:** Create `skills/neighbors-coordination/SKILL.md`、`tests/plugin-assets.test.mjs`

- [ ] **Step 1: 写资产校验测试** `tests/plugin-assets.test.mjs`

```javascript
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

function frontmatter(text) {
  assert.ok(text.startsWith('---\n'), 'frontmatter 必须以 --- 开头')
  const end = text.indexOf('\n---', 4)
  assert.ok(end > 0, 'frontmatter 必须有闭合 ---')
  // 前置 '\n'：使首行字段也能被 /\n字段:/ 锚定匹配（评审 CRITICAL 修复）
  return { fm: '\n' + text.slice(4, end), body: text.slice(end + 4) }
}

test('协作 skill 资产合法且自动可触发', () => {
  const text = readFileSync('skills/neighbors-coordination/SKILL.md', 'utf8')
  const { fm, body } = frontmatter(text)
  assert.match(fm, /\nname:\s*\S+/, 'skill 需有非空 name')
  assert.match(fm, /\ndescription:\s*\S+/, 'skill 需有非空 description')
  assert.doesNotMatch(fm, /disable-model-invocation:\s*true/, 'skill 不应禁用模型触发（需自动）')
  for (const tool of ['neighbors_send', 'neighbors_list', 'neighbors_status', 'neighbors_read']) {
    assert.ok(text.includes(tool), `skill 正文应提及 ${tool}`)
  }
})

test('手动命令资产合法且仅用户触发', () => {
  const text = readFileSync('commands/neighbors.md', 'utf8')
  const { fm, body } = frontmatter(text)
  assert.match(fm, /\ndescription:\s*\S+/, '命令需有非空 description')
  assert.match(fm, /\ndisable-model-invocation:\s*true(\s|$)/, '命令应 disable-model-invocation: true（布尔）')
  for (const tool of ['neighbors_send', 'neighbors_list', 'neighbors_status', 'neighbors_read']) {
    assert.ok(text.includes(tool), `命令正文应提及 ${tool}`)
  }
})
```

- [ ] **Step 2: 运行确认失败** — `node --test tests/plugin-assets.test.mjs` → FAIL（文件不存在）

- [ ] **Step 3: 写 skill** `skills/neighbors-coordination/SKILL.md`

```markdown
---
name: neighbors-coordination
description: Coordinate work with other concurrent Claude Code sessions in the same repository using the neighbors plugin. Use this when you receive an injected message from another neighbor, when the user mentions another session/agent/worktree, or before starting substantial work that could overlap with parallel sessions — call neighbors_list to see who is online, and neighbors_status / neighbors_send to coordinate. Skip for ordinary solo tasks.
allowed-tools: ~~mcp__plugin_neighbors_neighbors__neighbors_send, mcp__plugin_neighbors_neighbors__neighbors_list, mcp__plugin_neighbors_neighbors__neighbors_status, mcp__plugin_neighbors_neighbors__neighbors_read~~（现：`mcp__plugin_intercom_chat__send/list/status/query`）
---

# 与项目内其他 Claude 会话协作（neighbors）

同一仓库可能有多个 Claude Code 会话并行工作。用 neighbors MCP 工具协调，避免重复劳动与冲突。

你的别名在会话启动时分配（上下文中："你是邻居 **X**"）。下列调用中的 `from`/`as` 都填这个别名。

## 何时用
- 你收到了来自其他邻居的注入消息（需要协调/回应时）。
- 用户提到另一个会话 / 代理 / worktree。
- 你将开始可能与并行会话重叠的实质性工作。
- 普通独立任务无需使用。

## 怎么用
1. **报告状态**：开工非琐碎任务时，`neighbors_status({ from: "<你的别名>", text: "<你在做什么>" })`，让其他会话看到你的进展。
2. **查重**：动手前 `neighbors_list()` 看在线邻居及其当前任务；呈现时排除你自己；据此避免重复劳动。
3. **协调/交接/请求审查**：`neighbors_send({ from: "<你的别名>", to: "<某邻居别名>" 或 "broadcast", body: "<内容>" })`。点对点填别名，群发填 `"broadcast"`。
4. **读历史**：`neighbors_read({ as: "<你的别名>" })` 查看广播与自己信箱的近期消息（`as` 与 `from` 是同一别名，仅用途不同）。

## 礼仪
仅在消息确实需要你行动或回应时才回信；不要为了确认而回信，以免无意义往返（ping-pong）。收到的邻居消息会在你工作过程中自动注入，相关时再处理。
```

- [ ] **Step 4: 写命令** `commands/neighbors.md`

```markdown
---
description: 手动与项目邻居（其他 Claude 会话）交互：查看在线邻居、发消息（点对点或广播）、更新自己状态、读历史消息。
argument-hint: "<自然语言，如：list / send jade-owl 你好 / status 正在改X / read>"
disable-model-invocation: true
---

用户想与项目邻居（同仓库的其他 Claude Code 会话）交互。其请求：

$ARGUMENTS

请据请求选用合适的 neighbors MCP 工具完成：
- 查看在线邻居及其当前任务 → `neighbors_list()`（呈现时排除你自己）。
- 发消息 → `neighbors_send({ from, to, body })`；`to` 填某邻居别名（点对点）或 `"broadcast"`（广播）。
- 更新自己的任务简述 → `neighbors_status({ from, text })`。
- 读历史消息 → `neighbors_read({ as })`。

`from` / `as` 一律填你在**会话启动时被分配的别名**（上下文中："你是邻居 **X**"）。请重读该别名再调用，**不要臆测**。若工具报"缺少 from"，说明别名已不在你的上下文，请如实告知用户，不要猜测一个别名。

若请求为空或意图不明，简要复述用法：list / send <别名|broadcast> <消息> / status <文本> / read。
```

- [ ] **Step 5: 运行确认通过** — `node --test tests/plugin-assets.test.mjs` → PASS（2）

- [ ] **Step 6: JSON/结构 sanity** — 确认目录创建正确：
  `test -f skills/neighbors-coordination/SKILL.md && test -f commands/neighbors.md && echo ok`

- [ ] **Step 7: 全量回归** — `node --test "tests/**/*.test.mjs"` → 全 PASS（59 + 2 = 61）

- [ ] **Step 8: Commit**
```bash
git add skills/neighbors-coordination/SKILL.md commands/neighbors.md tests/plugin-assets.test.mjs
git commit -m "feat: 协作 skill + 手动 /neighbors 命令（P1）"
```

---

## Task 2: README 追加 P1 用法

**Files:** Modify `README.md`

- [ ] **Step 1: 在 README「## 用法」段之后、「## 作用域与发现」段之前插入：**

```markdown
## 手动命令与协作 skill（P1）
- `/neighbors:neighbors <自然语言>` —— 手动查看/发消息/更新状态/读历史（如 `/neighbors:neighbors send jade-owl 帮我看下 auth`）。
- `neighbors-coordination` skill —— 多会话协作时自动加载，引导主动报状态、查重、协调；独立任务不触发。
```

- [ ] **Step 2: Commit**
```bash
git add README.md
git commit -m "docs: README 记录 /neighbors 命令与协作 skill"
```

---

## 计划自检

- **Spec 覆盖**：skill（Task1 S3）、命令 NL 直通（S4）、强化资产测试含 disable-model-invocation 布尔/skill 不禁用/工具名（S1）、README（Task2）—— 全覆盖设计 §3/§5/§4。
- **占位符**：无；每步含完整内容。
- **不改运行时**：只新增 commands/、skills/、tests/ 与改 README；plugin.json/.mcp.json/hooks/scripts/mcp 不动 → 不影响现有 61 测试中的既有 59。
- **已知限制（设计已记）**：allowed-tools 工具名待安装实测；命令身份退化靠重读别名 + MCP 报错；真机加载/触发不在单测范围。
