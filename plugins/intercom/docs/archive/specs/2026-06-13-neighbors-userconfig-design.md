# Neighbors P0-3 设计：userConfig 续跑上限（已纳入设计评审修订）

> ⚠️ **已归档·时点快照(仅供溯源)。** 当时定了 userConfig 旋钮通路 + 首个旋钮 `CONTINUATION_CAP`（number，默认 0=不限）+ 防御式 `config.mjs` 解析，给 Stop 无上限续跑一个可选刹车。
> **现状：大部沿用、细节被取代——**userConfig 通路、`CONTINUATION_CAP` 旋钮、防御式解析（现统一 `intOption`）、续跑链概念、「0=不限」约定均沿用至今（见 ARCHITECTURE §13），但**续跑链存储从 FS `.cursors/<sid>.cont.json` 迁到 Redis `session:cont:<sid>`（SessionStore 拥有，原子 incr）**；产品改名 `intercom`、`plugin.json` name 已非 `neighbors`/无固定 `version`（改 commit SHA 版本化）。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
> 已被取代的命名/机制：`.cursors/<sid>.cont.json`、`contchain.mjs` 的 FS `atomicWriteJson`、`plugin.json` 固定 `"version": "0.1.0"`。

- 状态：设计已评审修订，待实现
- 日期：2026-06-13
- 关联：主设计 `2026-06-12-neighbors-design.md`（v2.1）

## 0. 设计评审修订记录（ecc:architect + 我的核查）

- **采纳**：显式陈述续跑上限"不丢消息"的三条不变量（CRITICAL-1）；补广播路径的 cap-stop 测试（HIGH-3）；显式声明"每会话单写者"假设与崩溃窗口诚实表述（MEDIUM-3/HIGH-1）。
- **比评审更进一步——彻底砍掉 `ECHO_OWN_BROADCAST`（MEDIUM-5）**：评审建议"留解析器、砍接线"，但只被自身测试触达的解析器本身就是为测而测的死代码。续跑上限（number 型）已端到端验证了 userConfig 通路，无需再加一个 boolean 旋钮"证明通路"；且回显自己广播是轻度反特性（自噪）。故 **v1 完全不做 echo**（不入 plugin.json、不加解析器、不改 `collectUnread`/PostToolUse/deliver），列为后续。这也顺带消除了 `collectUnread` 签名变更及其兼容风险。
- **反驳评审 HIGH-4 前提**：评审假设存在 `.cursors` 的 GC 可能误解析 `.cont.json`。**经核查 `scripts/lib/gc.mjs` 只清 `broadcast/` 与 `inbox/cur/`，根本不碰 `.cursors/`、`.self/`**（死会话元数据清理本就是 §12 延后项）。故 `.cont.json` 不是新泄漏类，与既有 `.cursors/<sid>.json`、`.self/<sid>.json` 同属"微小、每会话一份、§12 延后清理"，无需新增 GC。

## 1. 目标

为插件加 `userConfig` 可配置旋钮通路，并落地一个旋钮：

**续跑上限 `CONTINUATION_CAP`**（number，默认 0=不限）—— 用户已决策"加选项默认关"。给"block 无上限"一个可选刹车：无用户介入时 Stop 连续自动续跑达上限后停下交还用户，防 ping-pong 烧 token。**默认 0 完全保持现有无上限行为。**

**刻意不做**：
- **PostToolUse 节流**：会推迟投递，**与"事件驱动、实时自主投递"核心目标冲突**；开销本就低，不以延迟换取。
- **回显自己广播 echo**：低价值 + 轻度反特性，无请求用例（见 §0）。

## 2. 平台事实（claude-code-guide 核实，官方 Plugins reference）

- `plugin.json` 顶层 `userConfig`；每项：`type`（string/number/boolean/directory/file，无 enum）、`title`(必)、`description`(必)、`default`、`min`/`max` 等。
- 值导出给钩子与 MCP 子进程：`CLAUDE_PLUGIN_OPTION_<KEY>`。
- key→env 大小写折叠**未文档化** → **用 UPPER_SNAKE key** 规避。
- **bool/number 编码、未设是否带 default 均未文档化** → 钩子**防御式解析 + 自带兜底**，不依赖平台 default。
- 用户在启用时被提示填写，存 `settings.json` 的 `pluginConfigs.<plugin-id>.options.<KEY>`。
- 本旋钮仅钩子消费，`.mcp.json` 不改。
- `userConfig` 无 min-version 标注 → 旧版忽略时旋钮失效，但默认行为（cap=0）= 现状，安全降级。

## 3. 设计

### 3.1 plugin.json 声明（`.claude-plugin/plugin.json` 增 `userConfig`）

```json
{
  "name": "neighbors",
  "version": "0.1.0",
  "description": "同项目跨会话消息：广播与点对点，事件驱动自主投递。",
  "userConfig": {
    "CONTINUATION_CAP": {
      "type": "number",
      "title": "续跑上限 (Continuation cap)",
      "description": "无用户介入时 Stop 钩子连续自动续跑的最大次数；0 = 不限（默认，保持纯自主）。达到上限后停下交还用户，未读消息留待下次活动投递（不丢）。",
      "default": 0,
      "min": 0,
      "max": 100
    }
  }
}
```

### 3.2 配置解析 `scripts/lib/config.mjs`（纯函数，防御式）

```javascript
export function continuationCap() {
  const n = parseInt(process.env.CLAUDE_PLUGIN_OPTION_CONTINUATION_CAP ?? '', 10)
  return Number.isFinite(n) && n > 0 ? n : 0 // 0/空/非法/负 → 0=不限
}
```
未设置即按 0（不限）兜底（= 现有行为），不依赖平台导出 default。`0` 语义上同时表示"不限/默认"，已在 plugin.json `description` 写明（无"立刻不续跑"模式的需求，故 0 重载为不限可接受）。

### 3.3 续跑链计数 `scripts/lib/contchain.mjs`（每会话）

记录"连续 Stop-block 续跑次数"，~~存 `.cursors/<sid>.cont.json`（复用已有 `.cursors/` 目录；sid 经 `assertSid` 防穿越）~~（现：存 Redis `session:cont:<sid>`，SessionStore 拥有、原子 incr）。

paths.mjs 增（与 `cursorFile` 一致地 assertSid）：
```javascript
export function contFile(sid) { return join(neighborsDir(), '.cursors', `${assertSid(sid)}.cont.json`) }
```
contchain.mjs：
```javascript
import { contFile } from './paths.mjs'
import { atomicWriteJson, readJson } from './store.mjs'
export function readChain(sid) { return readJson(contFile(sid))?.chain ?? 0 }
export function bumpChain(sid) { atomicWriteJson(contFile(sid), { chain: readChain(sid) + 1 }) }
export function resetChain(sid) { atomicWriteJson(contFile(sid), { chain: 0 }) }
```
**单写者假设（载荷性）**：Claude Code 同一会话同时至多一个 Stop 钩子在跑，PostToolUse 不碰链计数 → `readChain`→`bumpChain` 的非原子读改写无竞争；`atomicWriteJson`(tmp+rename) 另保文件不撕裂。`.cont.json` 与 `.cursors/<sid>.json`/`.self` 同属 §12 延后清理的微小元数据，无专门 GC（gc.mjs 不碰 `.cursors/`，故无误删/误解析风险）。

### 3.4 Stop 钩子续跑上限逻辑（`scripts/on-stop.mjs`，仅此文件改动）

```javascript
import { aliasForSession } from './lib/identity.mjs'
import { collectUnread, formatMessages } from './lib/deliver.mjs'
import { continuationCap } from './lib/config.mjs'
import { readChain, bumpChain, resetChain } from './lib/contchain.mjs'
import { readStdin } from './lib/stdin.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)
const alias = aliasForSession(sid)
if (!alias) process.exit(0)

const { messages, commit } = collectUnread(sid, alias)   // 签名不变（echo 已砍）
if (messages.length === 0) { resetChain(sid); process.exit(0) } // 平静 → 重置链

const cap = continuationCap()
if (cap > 0 && readChain(sid) >= cap) {
  // 达上限：不投递、不 block，留未读待下次活动投递；重置链，停下交还用户
  resetChain(sid)
  process.exit(0)
}
commit()
bumpChain(sid)
const reason = `${formatMessages(messages)}\n` +
  '以上邻居消息需要你关注；若确实需要行动或回应则处理，若无需回应则可直接结束，不要为了回复而回复。'
process.stdout.write(JSON.stringify({ decision: 'block', reason }))
```

### 3.5 续跑上限"不丢消息"——三条不变量（CRITICAL-1）

跨 Stop 周期的状态只有两处"门"，其余皆每周期从目录纯重算：

1. **广播门 = 游标**：`commit()` 是唯一推进广播游标处。命中上限**不 `commit`** → 游标停在上一已读 id → 该批广播（id>游标）下周期被原样重收。
2. **私信门 = 文件位置**：`commit()` 是唯一把私信 `new/→cur/` 处。不 `commit` → 私信仍在 `new/` → 下周期重收。
3. **`maxB` 与 `messages` 是纯重算**（`deliver.collectUnread` 每次从目录现读现算，不持久化）→ 跳过 `commit` 不丢任何派生态。

故命中上限时这批未读完整保留，下次活动（PostToolUse 或下个 Stop）投递；**每条消息最终恰好投递一次，绝不丢失**。
> 维护警示：未来若把 `commit()` 的"推进游标/移动文件"拆散、或改成在 collect 时移动文件，将破坏不变量 1/2——必须由 §5 的广播 + 私信两路 cap-stop 测试守护。

**计数语义（off-by-one）**：`readChain>=cap` 先于 `bumpChain` 判断 → cap=N 恰好"N 次 block 后 1 次放行"，循环往复。cap=0 → `cap>0` 假 → 永远 block（现有无上限行为，**完全不变**）。
**崩溃诚实性**：`commit()` 与 `bumpChain()` 之间崩溃 → 消息已读但链未加 → 刹车略晚生效（**不丢消息**，仅刹车更弱）；计数"恰好 N"以无崩溃为前提。
**链重置点**：平静（无未读）或命中上限。无 UserPromptSubmit 精确重置 → 用户主动驱动的繁忙会话可能略早被放行停止——但"放行=正常结束本回合，控制权交还用户"，对用户驱动会话是良性/有益，不为此新增第 4 钩子（YAGNI）。

## 4. 文件与改动

```
neighbors/
├── .claude-plugin/plugin.json     # 改：增 userConfig.CONTINUATION_CAP
├── scripts/lib/config.mjs         # 新：continuationCap() 防御式解析
├── scripts/lib/contchain.mjs      # 新：续跑链 read/bump/reset
├── scripts/lib/paths.mjs          # 改：增 contFile(sid)
├── scripts/on-stop.mjs            # 改：续跑上限逻辑
└── tests/                         # 新增 config/contchain，扩 hook-stop
```
**不改**：`deliver.mjs`、`on-post-tool-use.mjs`（echo 已砍，签名不变）、MCP 服务器、`.mcp.json`、`hooks.json`、bundle（MCP 未变，bundle 一致性测试仍绿）。

## 5. 测试

- `tests/config.test.mjs`：`continuationCap` —— 未设→0、`"5"`→5、`"0"`→0、`"abc"`→0、`"-3"`→0、`"5.9"`→5、`" 7 "`→7、`"999"`→999（不夹上限）。每用例设/删 env，互不污染。
- `tests/contchain.test.mjs`：read 默认 0；bump 累加；reset 归零；按 sid 隔离。
- 扩 `tests/hook-stop.test.mjs`（子进程设 `CLAUDE_PLUGIN_OPTION_CONTINUATION_CAP=2`）：
  - **私信路径**：连续 3 次"新私信 + Stop" → 前两次 `decision:block`、第三次空输出(exit0) 且该私信仍在 `inbox/<别名>/new`（未投递、不丢）。
  - **广播路径（HIGH-3 新增）**：连续 3 次"新广播 + Stop" → 第三次空输出，且 `readCursor(sid).broadcast` 与 cap-stop 前相同（游标未推进），并断言下次 `collectUnread` 仍能重收该广播。
  - cap 未设（=0）→ 既有 3 个用例行为不变。
- 回归：既有 61 全绿（deliver/post-tool-use/integration 均不受影响，因签名与默认分支未变）。

## 6. 风险 / 权衡

| 项 | 说明 | 处理 |
|---|---|---|
| env 编码未文档化 | bool/number 字符串形式、unset 是否带 default 未定 | 防御式解析 + 自带兜底（0）；不依赖平台 default |
| key 大小写折叠未文档化 | env 名可能与 key 不一致 | 用 UPPER_SNAKE key；真机 `env|grep CLAUDE_PLUGIN_OPTION` 确认（加入 ACCEPTANCE） |
| cap 不丢正确性 | 命中上限不投递 | 三条不变量（§3.5）+ 广播/私信两路测试守护 |
| `.cont.json` 残留 | 死会话元数据 | 同 `.cursors/.self`，§12 延后清理；gc.mjs 不碰，无误删 |
| cap 链重置非精确 | 无 UserPromptSubmit 重置 | 良性（放行=交还用户）；后续可加第 4 钩子 |
| min Claude Code 版本 | userConfig 无 min-version | 旧版忽略 → cap=0=现状，安全降级 |
