# Neighbors 修复设计：懒创建（消除占位文件/目录）

> ⚠️ **已归档·时点快照(仅供溯源)。** 当时定了「懒创建」：任何文件/目录只在实际写入时才出现，do-nothing 会话落盘足迹降到最小（去 `ensureDirs`/`ensureInbox`/占位 status/无谓游标）。
> **现状：部分沿用、部分被取代——**「惰性创建」原则沿用至今（只在实际写入时建；只启动不收发的会话仅登记 self，见 ARCHITECTURE §5），但**FS 实现已整体被 Redis 取代**：不再有 `mkdirSync` 自建目录、maildir `new/cur`、`.cursors/` 游标、占位 `status/` 文件、`broadcast/.tmp/`；写原语改为 Redis 单 Lua 原子写、`STORAGE_BACKEND=fs` 后端已删；**bundle 亦已删除，故文中「改 MCP 必 `npm run build` 重建 bundle」不再成立**。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
> 已被取代的命名/机制：`store.mjs` 的 `mkdirSync` 自建、`inbox/<别名>/{tmp,new,cur}`、`.cursors/<sid>.json`、`neighbors-server.bundle.mjs`。

- 状态：设计待评审
- 日期：2026-06-13
- 关联：主设计 `2026-06-12-neighbors-design.md`（v2.1）
- 触发：用户真机发现——会话未实际收发消息、也未设状态时，仍创建了占位文件/目录（状态占位文件、空 inbox 目录、空共享目录），不好。

## 1. 问题与目标

**问题**：当前在 SessionStart 与**每个 MCP 处理器**（连只读的 `neighbors_list` 也是）都 eager 调用 `ensureDirs()`/`ensureInbox()`，并在 SessionStart 写**占位状态文件**：
- `on-session-start.mjs`：`ensureDirs()`（建 `broadcast/.tmp`、`status/`、`.self/`、`.cursors/`）+ `ensureInbox(alias)`（建 `inbox/<别名>/{tmp,new,cur}`）+ `setStatus(alias,'（尚未设置任务简述）')`（占位状态文件）+ 无条件 `writeCursor`。
- MCP `neighbors_send/list/status/read`：每个都先 `ensureDirs()`；`send` p2p 与 `read` 还 `ensureInbox()`。

结果：一个只是启动、什么都没做的会话，凭空产生占位状态文件、空 inbox 三件套、空共享目录。

**目标**：**懒创建**——任何文件/目录只在**实际写入**时才出现。do-nothing 会话的落盘足迹降到最小。

## 2. 设计

### 2.1 核心：写原语自建父目录（`scripts/lib/store.mjs`）

```javascript
import { writeFileSync, renameSync, readFileSync, readdirSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'

export function writeMessage(dir, tmpDir, obj) {
  mkdirSync(tmpDir, { recursive: true })
  mkdirSync(dir, { recursive: true })
  const name = `${obj.id}.json`
  const tmp = join(tmpDir, name)
  writeFileSync(tmp, JSON.stringify(obj))
  renameSync(tmp, join(dir, name))
}
export function moveMessage(fromDir, toDir, id) {
  const name = `${id}.json`
  try { mkdirSync(toDir, { recursive: true }); renameSync(join(fromDir, name), join(toDir, name)); return true } catch { return false }
}
export function atomicWriteJson(file, obj) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify(obj))
  renameSync(tmp, file)
}
```
`mkdirSync(recursive)` 幂等且对已存在目录开销极低。`listMessages`/`maxId`/`readJson` 不变（已容忍目录不存在）。

### 2.2 SessionStart 懒化（`scripts/on-session-start.mjs`）

```javascript
import { broadcastDir } from './lib/paths.mjs'
import { maxId } from './lib/store.mjs'
import { writeCursor } from './lib/cursor.mjs'
import { generateAlias, writeSelf, readSelf } from './lib/identity.mjs'
import { onlineAliases } from './lib/sessions.mjs'
import { readStdin } from './lib/stdin.mjs'
import { gc } from './lib/gc.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)

let alias = readSelf(sid)?.alias
if (!alias) {
  // 首次：仅写 .self（使本会话可被发现/可达，自建 .self/ 目录）。
  alias = generateAlias(onlineAliases().map((o) => o.alias))
  writeSelf(sid, alias)
  // 仅当已有广播需防"加入即被历史淹没"时才建游标；空项目不建。
  const maxB = maxId(broadcastDir())
  if (maxB !== null) writeCursor(sid, { broadcast: maxB })
}
// resume：保留既有别名/游标，无需创建任何东西（文件已在盘上则沿用，不在则按"全新"语义）。

try { gc() } catch {}

const ctx = `你是邻居 **${alias}**（同项目跨会话消息）。可用 MCP 工具：` +
  `\`neighbors_list\` 查看在线邻居及其当前任务；` +
  `\`neighbors_send\` 发送消息（\`to\` 填 "broadcast" 或某邻居别名，\`from\` 必须填 "${alias}"）；` +
  `\`neighbors_status\` 更新你正在做什么。收到的邻居消息会在你工作过程中自动注入。` +
  `注意：仅在消息确实需要你行动或回应时才回复；无需处理的消息不要回信，以免无意义往返。`

process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx } }))
```
移除：`ensureDirs`、`ensureInbox`、`setStatus` 占位、`readCursor` import、resume 的无谓 `writeCursor`。

**正确性**：
- `.self` 是会话"可达"的最小必要态（其他会话经 `~/.claude/sessions` 活 pid + `.self` 映射别名才能发现并 p2p 给它）。保留。
- 游标只在 `maxId(broadcastDir())` 非空（确有历史广播需跳过）时创建；空项目下 `readCursor` 默认 `{broadcast:null}` 与"不建文件"等价，故不建。若日后来广播（均晚于加入），`null` 游标投递它们是正确的（它们对本会话本就是新消息）。
- resume：别名/游标文件若存在则沿用，不存在说明此前也未需要，按全新语义安全。

### 2.3 MCP 处理器去 eager（`mcp/neighbors-server.mjs`）

移除 4 个处理器里的 `ensureDirs()`；移除 `neighbors_send` 的 `ensureInbox(to)` 与 `neighbors_read` 的 `ensureInbox(as)`：
- `send` 广播：`writeMessage(broadcastDir(), broadcastTmpDir(), row)` 自建。
- `send` p2p：校验在线后 `writeMessage(inboxNew(to), inboxTmp(to), row)` 自建（`cur/` 由收件方 `moveMessage` 时自建）。
- `status`：`setStatus`→`atomicWriteJson` 自建 `status/`。
- `list`/`read`：纯读，`listMessages`/`getStatus`/`onlineAliases` 均容忍目录缺失。
**MCP 服务器改动 → ~~必须 `npm run build` 重建 bundle，bundle 一致性测试守护~~（现：无 bundle，改 `lib/`/`mcp/` 直接提交即可，无派生物需重建）。**

### 2.4 `ensureDirs`/`ensureInbox` 去留

二者运行时不再被调用，**保留为 lib 显式 setup 工具**（`paths.test` 仍测其行为；部分测试在 beforeEach 用其预建目录以构造特定状态）。给二者各加一行注释"仅供测试/显式初始化，运行时不调用"，避免被误认为热路径活代码。不视为死代码；若评审坚持，可在收尾时移除并相应改测试。

> **载荷性耦合（评审重点）**：移除 `ensureInbox` 后，发送方 `writeMessage` 只建 `new/tmp`、不建 `cur/`；私信去重**完全依赖文件从 `new/` 物理移到 `cur/`**（私信无游标）。因此 `moveMessage` 内的 `mkdirSync(toDir)` 是**必须**的——若缺失，收件方 `commit()` 的 rename 永远 ENOENT 失败，消息滞留 `new/` → **每次投递都重发（无限重投）**。§5 增端到端用例守护此不变量。

> **GC 安全不变（评审确认）**：懒游标下，刚加入的 do-nothing 会话**无游标文件** → `readCursor` 合成 `{broadcast:null}` → `gcBroadcast`（gc.mjs:`if (c === null) return`）正确拒绝删除该会话可能尚未读的广播。懒化**不削弱** GC 安全。

## 3. 行为对比（do-nothing 会话，全新项目）

| 落盘 | 改前 | 改后 |
|---|---|---|
| `.self/<sid>.json` | 建 | 建（必需，可达性） |
| `.cursors/<sid>.json` | 建（{broadcast:null}） | **不建**（无历史广播） |
| `status/<别名>.json` | 建（占位文案） | **不建** |
| `inbox/<别名>/{tmp,new,cur}` | 建（空） | **不建** |
| `broadcast/`、`broadcast/.tmp`、`status/`、`.self/`、`.cursors/` | 全建（空） | 仅 `.self/`（因写 .self） |

`neighbors_list` 对未设状态者显示"（无任务简述）"（`getStatus`→null 已处理），无需占位文件。

## 4. 文件与改动

```
neighbors/
├── scripts/lib/store.mjs            # 改：writeMessage/moveMessage/atomicWriteJson 自建目录
├── scripts/on-session-start.mjs     # 改：懒化（去 ensureDirs/ensureInbox/占位status/无谓cursor）
├── mcp/neighbors-server.mjs         # 改：去 4 处理器的 ensureDirs + send/read 的 ensureInbox
├── mcp/neighbors-server.bundle.mjs  # 改：npm run build 重建
└── tests/                           # 改 hook-session-start 断言 + 新增懒创建用例
```
**不改**：deliver/cursor/identity/sessions/status/gc 逻辑、hooks.json、.mcp.json、plugin.json。

## 5. 测试

- **改 `tests/hook-session-start.test.mjs`**：
  - "登记身份"用例：仍断言 `.self/sidA.json` 存在；**新增断言不创建占位** —— `inbox/<别名>` 不存在、`status/<别名>.json` 不存在、`.cursors/sidA.json` 不存在（全新项目无广播）。
  - 新增"已有广播则建游标防淹没"：先 `writeMessage(broadcastDir(),broadcastTmpDir(),{id:'01A',...})`（需 in-process 设 `NEIGHBORS_PROJECT_DIR=dir` + 引 paths/store），再 runHook 新 sid → 断言 `.cursors/<sid>.json` 存在且 `readCursor(sid).broadcast==='01A'`。
  - 保留"重入复用别名"。
- **新增 `tests/store.test.mjs` 用例**：不预建目录直接 `writeMessage`/`atomicWriteJson`/`moveMessage` → 自动建目录并成功（证明自建）。
- **新增端到端"私信恰好投递一次（无预建 inbox）"用例（评审 MEDIUM，守护载荷性耦合）**：`writeMessage(inboxNew(to), inboxTmp(to), msg)`（**不** `ensureInbox`）→ `collectUnread(sid,to)` 得该消息 → `commit()` → 断言 `cur/<id>.json` 存在、`new/` 空 → **再次** `collectUnread` 返回 0 条私信（证明已去重、未无限重投）。放入 `tests/deliver.test.mjs` 或 `tests/integration-two-sessions.test.mjs`。
- **扩/查 MCP 用例**：`neighbors_list`/`neighbors_read` 在**未 ensureDirs** 的全新项目下不抛错、返回空/"没有其他在线邻居"；`neighbors_send` 广播/ p2p 在未预建目录下成功落盘。（mcp-server.test 当前 beforeEach 仍 `ensureDirs()`——为真正验证懒创建，新增一个**不 ensureDirs** 的用例。）
- 回归：其余既有用例（多在 beforeEach 调 `ensureDirs`/`ensureInbox`，保留无害）继续全绿。bundle 一致性测试在重建后绿。

## 6. 风险 / 权衡

| 项 | 说明 | 处理 |
|---|---|---|
| 每次写多一次 mkdir | 热路径（投递 commit 写游标、send 写消息）多一 `mkdirSync(recursive)` | 对已存在目录开销极低；幂等；可接受。如证明热可改"先写、ENOENT 再建重试" |
| moveMessage 失败仍建 cur | 双重 move 竞态下源不存在，但 toDir 已 mkdir | cur 本就合法目录，空建无害 |
| ensureDirs/ensureInbox 运行时未用 | 看似死代码 | 保留为显式 setup 工具，paths.test 覆盖；可后续移除 |
| 游标在"先有人广播后本会话才 list/read"时机 | 仅 SessionStart 建游标 | 已涵盖：首次按 maxId 建；空则 null 语义等价 |
| bundle 漂移 | MCP 改了 | 重建 + 一致性测试 + CI 守护 |
