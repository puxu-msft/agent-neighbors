# Neighbors 死会话元数据 GC 设计（已纳入设计评审修订）

> ⚠️ **已归档·时点快照(仅供溯源)。** 当时定了清理「已死且逾 30 天无 SessionStart」会话残留元数据，并修了 CRITICAL 自删 bug（无条件跳过 currentSid + 每启刷新 mtime）。
> **现状：部分沿用、部分被取代——**死会话 GC 概念 + 安全约束（跳过 currentSid/活会话/注册表空整体跳过/别名复用守卫）沿用至今，但**底层从「FS 文件 + mtime 陈旧门」迁到「Redis sid-keyed 键 + 服务端时钟 ageMs」**：残留键现为 `session:self:<sid>`/`session:status`/`session:cont`/信箱 + 房间残留（双水位 + 成员集），纯领域 over 端口（无 readdir/unlink/stat）；别名认领由独立 `gcAliasClaims` 经 lease 守卫清。**`.self` mtime 刷新门已被 server-clock `beat_ts` 取代**，sid-keyed 存储更使「别名复用守卫」对 self/cursor 不再必要（每会话有自己 sid 的信箱）。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) §12 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
> 已被取代的命名/机制：`.self/<sid>.json`、`.cursors/<sid>.json`、`inbox/<别名>/`、mtime 陈旧门、`readdirSync`/`unlinkSync` 直接 FS 操作。

- 状态：设计已评审修订，待实现
- 日期：2026-06-13
- 关联：主设计 `2026-06-12-neighbors-design.md`（v2.1）、`gc.mjs`
- 触发：真机见到死会话 `indigo-fox` 残留；§12 延后项落地。

## 0. 设计评审修订记录（ecc:architect + 我的核查）

评审抓到一个 **CRITICAL 自删 bug**，已全部采纳修复：
- **C1（CRITICAL）**：`gcDeadSessions` 原无"当前会话"概念；而 resume 分支不刷新 `.self`（mtime 陈旧），若当前 resume 会话的注册表项尚未可见、而其他活会话使注册表非空，则当前会话会**删除自己的活元数据**。修复：把 `currentSid` 贯穿 `gc()`→`gcDeadSessions`，**无条件跳过 currentSid**。
- **H1（HIGH）**：`.self` mtime 只在首启写一次，resume 不刷新 → 陈旧门对"被 resume 过的活会话"零保护。修复：**每次 SessionStart（含 resume）都 `writeSelf` 刷新 mtime**，使"陈旧 = 30 天无任何 SessionStart"成立。
- **M1（MEDIUM）**：保留期 7 天过激（Claude Code transcript ~30 天内可 resume）→ 改 **默认 30 天**，只回收已不可 resume 的会话元数据。
- **H2/M2/M3（文档/注释）**：`activeSids`（全局，保护任何项目的活会话）与 `activeAliases`（本项目作用域，仅删本项目命名空间）的非对称是**有意的**，加注释；`gcBroadcast` 水位线"只读活会话游标"是载荷性不变量，加注释；按别名删的 try/catch 是载荷性（assertAlias 抛错即吞、不删）。
- **§2.4 更正**："按 sid 删恒安全"原文**有误**——sid 唯一可避别名碰撞，但"按 sid"包含当前会话自己的 sid；真正的安全前提是**额外排除 currentSid**。

## 1. 目标

清理**已死且 30 天内无任何 SessionStart**的会话遗留元数据，使长跑项目 `.claude/neighbors/` 不无限累积。**安全第一**：绝不删活会话/当前会话，不破坏 30 天内 resume，注册表故障时不误删。

死会话残留：~~按 **sid**（`.self/<sid>.json`、`.cursors/<sid>.json`、`.cursors/<sid>.cont.json`）、按 **别名**（`status/<别名>.json`、`inbox/<别名>/`）~~（现：全为 Redis sid-keyed 键 `session:self/status/cont:<sid>`+信箱+房间残留；别名认领键 `alias:<别名>` 由 `gcAliasClaims` 独立清）。

## 2. 安全约束

1. **当前会话**：运行本钩子的 `currentSid` → 无条件跳过（C1）。
2. **活会话**：sid 在活注册表 → 跳过。
3. **近期会话**：`.self` mtime 在保留期内 → 跳过（30 天内可能 resume；且每次 SessionStart 刷新 mtime，故"陈旧"= 真正逾 30 天未启动）。
4. **注册表故障**：`activeSessions()` 为空 → 整体跳过 dead GC（无法确认死亡，保护所有活会话）。
5. **别名复用**：按别名删（status/inbox）前确认该别名当前不被任何活会话占用（`activeAliases`）；按 sid 删（self/cursor/cont）在排除 currentSid 后安全。

## 3. 设计

### 3.1 SessionStart 刷新 `.self`（`scripts/on-session-start.mjs`，H1）

把 `writeSelf` 提到分支外，**每次都写**（首启 + resume 都刷新 mtime）：

```javascript
let alias = readSelf(sid)?.alias
if (!alias) {
  alias = generateAlias(onlineAliases().map((o) => o.alias))
  const maxB = maxId(broadcastDir())
  if (maxB !== null) writeCursor(sid, { broadcast: maxB })
}
writeSelf(sid, alias) // 总是写：首启登记 + resume 刷新 mtime（使陈旧门对活会话有效）。仍只触及 .self，足迹不变。
try { gc(Date.now(), sid) } catch {} // 传入 currentSid
```
（仍懒创建：不建 inbox/status/占位；游标仅首启且有广播时建。）

### 3.2 `gcDeadSessions(now, retentionMs, currentSid)`（`scripts/lib/gc.mjs`）

```javascript
import { readdirSync, unlinkSync, statSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { broadcastDir, inboxCur, neighborsDir, selfFile, cursorFile, contFile, statusFile, inboxDir } from './paths.mjs'
import { onlineAliases, activeSessions } from './sessions.mjs'
import { readCursor } from './cursor.mjs'
import { readJson } from './store.mjs'

const DEAD_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000 // 30 天（与 Claude Code transcript 可 resume 期一致）

// 清"死 + 逾保留期"会话元数据。安全：跳过 currentSid；注册表空则整体跳过；按 sid 删（排除 currentSid 后）安全；按别名删需该别名当前无活会话占用。
export function gcDeadSessions(now = Date.now(), retentionMs = DEAD_SESSION_RETENTION_MS, currentSid = null) {
  const active = activeSessions()
  if (active.length === 0) return // 注册表空/不可读 → 无法确认死亡 → 跳过（约束 4）
  // activeSids 全局（保护任何项目的活会话）；activeAliases 仅本项目作用域（只删本项目命名空间）——有意的非对称。
  const activeSids = new Set(active.map((s) => s.sessionId))
  const activeAliases = new Set(onlineAliases().map((o) => o.alias))

  let names
  try { names = readdirSync(join(neighborsDir(), '.self')) } catch { return }
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    const sid = n.slice(0, -5)
    if (sid === currentSid) continue   // 永不删运行本钩子的会话（约束 1，C1）
    if (activeSids.has(sid)) continue  // 活会话（约束 2）
    let sf, st
    try { sf = selfFile(sid); st = statSync(sf) } catch { continue }
    if (now - st.mtimeMs <= retentionMs) continue // 未逾保留期（约束 3）

    const alias = readJson(sf)?.alias
    for (const f of [sf, cursorFile(sid), contFile(sid)]) { try { unlinkSync(f) } catch { /* 不存在忽略 */ } }
    if (alias && !activeAliases.has(alias)) { // 别名未被活会话复用才删（约束 5；try/catch 兼防非法别名 assertAlias 抛错）
      try { unlinkSync(statusFile(alias)) } catch {}
      try { rmSync(inboxDir(alias), { recursive: true, force: true }) } catch {}
    }
  }
}
```

### 3.3 编排器 `gc(now, currentSid)`

```javascript
export function gc(now = Date.now(), currentSid = null) {
  try { gcDeadSessions(now, undefined, currentSid) } catch {}
  try { gcBroadcast() } catch {}
  try { gcInboxCur(now) } catch {}
}
```
并在 `gcBroadcast` 上方加注释：`// 不变量：水位线只读"活会话"游标（onlineAliases→readCursor）；切勿改为扫描全部 .cursors，否则死会话游标会污染水位线。`

### 3.4 数据丢失语义（诚实，M1/L4）

清"死 + 逾 30 天未启动"会话的 `inbox/<别名>/new` 会删未读私信——收件人逾 30 天（transcript 已过期、不可 resume）未出现，可接受。`.self/cursor` 丢失只影响逾 30 天的 resume（彼时 transcript 多已不存、无法 resume）；万一仍 resume，则按全新会话（新别名、游标=当前广播最大值不淹没）。广播不受影响。**新别名是可见的身份变更**，但仅对逾 30 天的会话发生，可接受。

## 4. 文件与改动

```
neighbors/
├── scripts/on-session-start.mjs   # 改：每次写 .self 刷新 mtime；gc(Date.now(), sid)
├── scripts/lib/gc.mjs             # 改：增 gcDeadSessions(含 currentSid)；gc(now,currentSid)；gcBroadcast 注释
├── tests/gc.test.mjs              # 增：死会话 GC + 自删保护用例
├── tests/hook-session-start.test.mjs # 可能微调（resume 现刷新 .self，仍复用别名——断言不变）
└── README.md / spec               # 注一句
```
**不改**：MCP/bundle、其余 lib、hooks.json。

## 5. 测试（`tests/gc.test.mjs` 扩充）

借 `helpers.registerActive`/`registerRaw` + `CLAUDE_CONFIG_DIR` 伪造注册表；`utimesSync` 控 `.self` mtime（30 天 = 31 天前算陈旧）。

- **清死+陈旧**：死会话 `deadSid`（`.self`+`.cursors`+`status/<deadAlias>`+`inbox/<deadAlias>/new` 一条），`.self` mtime 设 31 天前，不注册其 pid；另 `registerActive` 一个活会话。`gcDeadSessions(now, ret, 'live')` → 死会话四类全清；活会话保留。
- **死但未逾期 → 保留**：mtime 设 5 天前 → 不清。
- **注册表空 → 跳过**：不 registerActive（active 空）→ 即便陈旧死会话也不清。
- **【C1 自删保护，最重要】当前 resume 会话不被自删**：写 `curSid` 的 `.self` mtime 设 31 天前；`registerActive` 一个**不同**活会话（注册表非空、且不含 curSid）；`gcDeadSessions(now, ret, curSid)` → `curSid` 的 `.self/cursor/inbox` **全部保留**（currentSid 跳过）。
- **别名复用 → 仅删 sid 键**：死会话 `deadSid` 别名 `amber-fox`（陈旧）+ `registerActive('amber-fox', liveSid)` + 写 `status/amber-fox`。GC → 删 `deadSid` 的 self/cursor/cont，但 `status/amber-fox`、`inbox/amber-fox/` 保留。
- **活 sid 永不清**：registerActive 的会话即便 mtime 陈旧也保留。
- **【H1 mtime 刷新】**：在 hook-session-start.test 加：resume 同一 sid 后，`.self` 的 mtime 较首启更新（或断言 resume 后再跑 gc 不删该会话）。
- **【L3 编排器】**：`gc(now, currentSid)` 在有死会话 + 当前 currentSid（陈旧 .self）时，死会话清、currentSid 留。
- 回归：既有 gc / hook-session-start 用例全绿。

## 6. 风险 / 权衡

| 项 | 说明 | 处理 |
|---|---|---|
| 自删当前会话 | resume + 注册表未列当前 | **跳过 currentSid**（C1 修复）+ 每启刷新 mtime（H1） |
| 误删活会话 | 长跑会话 .self 陈旧 + 注册表漏列 | 每启刷新 mtime 使陈旧门有效；活 sid 跳过；注册表空整体跳过；三重保护 |
| 破坏 resume | 死会话 resume | 仅清逾 30 天（transcript 过期、不可 resume）；30 天内每启刷新 mtime 不会被清 |
| 别名复用误删 | 死别名被复用 | 按别名删前查 activeAliases |
| 删未读私信 | 清逾 30 天死会话 new/ | 收件人逾 30 天不可 resume，可接受；文档记录；广播不受影响 |
| scope 非对称 | activeSids 全局 / activeAliases 本项目 | 有意；代码注释说明 |
| SessionStart 开销 | readdir(.self) + 每死会话 stat + 每启多一次 writeSelf | 一次/启动，bounded，best-effort |
