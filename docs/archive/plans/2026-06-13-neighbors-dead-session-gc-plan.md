# Neighbors 死会话元数据 GC 实现计划

> ⚠️ **已归档·时点快照(仅供溯源)。** 清理「死 + 逾 30 天未启动」会话的残留元数据，并以多重保护绝不删当前/活会话。
> **现状：概念沿用、FS 实现已被取代——** 死会话 GC 仍在（`gc.mjs::gcDeadSessions`，SessionStart best-effort），但已重写为「后端无关、纯领域 over 端口」：清的是 Redis sid-keyed 记录（`session:self/status/cont:<sid>`、信箱、房间残留双水位），不再扫 `.self`/`.cursors` 目录、不再靠文件 mtime；陈旧判定改用 `listFresh` 的服务端时钟 ageMs；`gcBroadcast` 已并入 `gcRooms`（广播=项目室 `__project__`）。**因内部全 sid-keyed，已无须「别名复用守卫」**（复用别名的新会话有自己 sid 的信箱/状态）。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) §12 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。

> REQUIRED SUB-SKILL：subagent-driven-development。步骤用 `- [ ]`。TDD。显式路径跑测试。

**Goal:** 清"死 + 逾 30 天未启动"会话残留元数据；**绝不删当前/活会话**（currentSid + activeSids + ~~每启刷新 mtime~~（现：服务端时钟 ageMs，非文件 mtime）+ 注册表空跳过四重保护）。

**Spec:** `docs/archive/specs/2026-06-13-neighbors-dead-session-gc-design.md`（已评审修订，含 C1/H1/M1 修复）

**不改**：MCP/bundle、其余 lib、hooks.json。

---

## Task 1: SessionStart 每启刷新 .self + 传 currentSid

**Files:** Modify `scripts/on-session-start.mjs`；Modify `tests/hook-session-start.test.mjs`

- [ ] **Step 1: 扩测试** —— 在 `tests/hook-session-start.test.mjs`：顶部 import 增 `statSync, utimesSync`（node:fs）、`join` 已在；追加 H1 用例：

```javascript
test('resume 刷新 .self mtime（H1：使陈旧门对活会话有效）', () => {
  runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' })
  const sf = join(dir, '.claude/neighbors/.self/sidA.json')
  const old = (Date.now() - 31 * 86400 * 1000) / 1000
  utimesSync(sf, old, old) // 人为设旧
  runHook('on-session-start.mjs', { session_id: 'sidA', source: 'resume' })
  assert.ok(Date.now() - statSync(sf).mtimeMs < 60_000, 'resume 后 .self mtime 应刷新为近期')
})
```

- [ ] **Step 2: 运行确认失败** — `node --test tests/hook-session-start.test.mjs` → H1 用例 FAIL（当前 resume 不写 .self）

- [ ] **Step 3: 实现** —— 编辑 `scripts/on-session-start.mjs`：把 `writeSelf(sid, alias)` 移出 `if` 块（每次都写），并给 `gc` 传 `Date.now(), sid`。改后主体为：

```javascript
let alias = readSelf(sid)?.alias
if (!alias) {
  alias = generateAlias(onlineAliases().map((o) => o.alias))
  const maxB = maxId(broadcastDir())
  if (maxB !== null) writeCursor(sid, { broadcast: maxB })
}
writeSelf(sid, alias) // 总是写：首启登记 + resume 刷新 mtime（仍只触及 .self，足迹不变）

try { gc(Date.now(), sid) } catch {}
```
（imports 不变；`writeSelf` 已 import。其余 ctx 注入不变。）

- [ ] **Step 4: 运行确认通过** — `node --test tests/hook-session-start.test.mjs` → PASS（原 3 + 新 1 = 4）。"不创建占位"用例仍过（只写 .self）；"重入复用别名"仍过（别名稳定）。

- [ ] **Step 5: Commit**
```bash
git add scripts/on-session-start.mjs tests/hook-session-start.test.mjs
git commit -m "fix: SessionStart 每启刷新 .self mtime 并传 currentSid 给 gc（死会话 GC 前置）"
```

---

## Task 2: gcDeadSessions + gc 编排器接 currentSid

**Files:** Modify `scripts/lib/gc.mjs`；Modify `tests/gc.test.mjs`

- [ ] **Step 1: 扩测试** —— 在 `tests/gc.test.mjs`：
  (a) 顶部补 import（按需，去重）：`existsSync, utimesSync`（node:fs）；`gcDeadSessions, gc`（gc.mjs，gc 可能已在）；`writeSelf`（identity）；`setStatus`（status）；`bumpChain`（contchain）；`selfFile, cursorFile, contFile, statusFile, inboxDir, inboxNew, inboxTmp, ensureInbox, broadcastDir, broadcastTmpDir`（paths，去重已有的）；`writeMessage`（store）；`writeCursor`（cursor）；`registerActive`（helpers）。确认 `tests/gc.test.mjs` 的 beforeEach 设了 `CLAUDE_CONFIG_DIR`（为伪造注册表；若没有则补：`process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(),'cfg-')))`）。
  (b) 追加用例：

```javascript
const DAY = 86400 * 1000
const NOW = 1_000_000_000_000
const ageSelf = (sid, daysAgo) => { const s = (NOW - daysAgo * DAY) / 1000; utimesSync(selfFile(sid), s, s) }
function seedDead(sid, alias) {
  writeSelf(sid, alias)
  writeCursor(sid, { broadcast: '01A' })
  bumpChain(sid) // .cursors/<sid>.cont.json
  setStatus(alias, 'x')
  ensureInbox(alias)
  writeMessage(inboxNew(alias), inboxTmp(alias), { id: '01M', ts: 't', from: 'y', to: alias, body: 'z', reply_to: null })
}

test('gcDeadSessions 清死+逾期会话全部元数据，活会话保留', () => {
  seedDead('deadSid', 'dead-fox'); ageSelf('deadSid', 31)
  registerActive('amber-fox', 'liveSid') // 注册表非空
  gcDeadSessions(NOW, 30 * DAY, 'liveSid')
  assert.ok(!existsSync(selfFile('deadSid')))
  assert.ok(!existsSync(cursorFile('deadSid')))
  assert.ok(!existsSync(contFile('deadSid')))
  assert.ok(!existsSync(statusFile('dead-fox')))
  assert.ok(!existsSync(inboxDir('dead-fox')))
  assert.ok(existsSync(selfFile('liveSid')))
})

test('gcDeadSessions 死但未逾保留期 → 保留', () => {
  seedDead('deadSid', 'dead-fox'); ageSelf('deadSid', 5)
  registerActive('amber-fox', 'liveSid')
  gcDeadSessions(NOW, 30 * DAY, 'liveSid')
  assert.ok(existsSync(selfFile('deadSid')))
})

test('gcDeadSessions 注册表空 → 整体跳过', () => {
  seedDead('deadSid', 'dead-fox'); ageSelf('deadSid', 31)
  gcDeadSessions(NOW, 30 * DAY, null) // 未 registerActive → active 空
  assert.ok(existsSync(selfFile('deadSid')))
})

test('gcDeadSessions 永不删 currentSid（陈旧且注册表未列它）[C1]', () => {
  seedDead('curSid', 'violet-crane'); ageSelf('curSid', 31)
  registerActive('amber-fox', 'otherLive') // 注册表非空但不含 curSid
  gcDeadSessions(NOW, 30 * DAY, 'curSid')
  assert.ok(existsSync(selfFile('curSid')))
  assert.ok(existsSync(cursorFile('curSid')))
  assert.ok(existsSync(inboxDir('violet-crane')))
})

test('gcDeadSessions 别名被活会话复用 → 仅删 sid 键，保别名键', () => {
  seedDead('deadSid', 'amber-fox'); ageSelf('deadSid', 31)
  registerActive('amber-fox', 'liveSid') // 活会话复用 amber-fox
  setStatus('amber-fox', 'live') // 属活会话
  gcDeadSessions(NOW, 30 * DAY, 'liveSid')
  assert.ok(!existsSync(selfFile('deadSid')))   // sid 键删
  assert.ok(existsSync(statusFile('amber-fox'))) // 别名键保留
  assert.ok(existsSync(inboxDir('amber-fox')))
})

test('gc(now,currentSid) 编排器：清死会话、留 currentSid', () => {
  seedDead('deadSid', 'dead-fox'); ageSelf('deadSid', 31)
  writeSelf('curSid', 'violet-crane'); ageSelf('curSid', 31)
  registerActive('amber-fox', 'otherLive')
  gc(NOW, 'curSid') // 默认 30 天
  assert.ok(!existsSync(selfFile('deadSid')))
  assert.ok(existsSync(selfFile('curSid')))
})
```

- [ ] **Step 2: 运行确认失败** — `node --test tests/gc.test.mjs` → 新用例 FAIL（gcDeadSessions 不存在）

- [ ] **Step 3: 实现** —— 编辑 `scripts/lib/gc.mjs`：
  (a) import 行改为：
```javascript
import { readdirSync, unlinkSync, statSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { broadcastDir, inboxCur, neighborsDir, selfFile, cursorFile, contFile, statusFile, inboxDir } from './paths.mjs'
import { onlineAliases, activeSessions } from './sessions.mjs'
import { readCursor } from './cursor.mjs'
import { readJson } from './store.mjs'
```
  (b) 增常量（CUR_RETENTION_MS 之后）：
```javascript
const DEAD_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000 // 30 天（与 Claude Code transcript 可 resume 期一致）
```
  (c) 在 `gcBroadcast` 的注释里补一行不变量（保留原 9-10 行注释，追加）：
```javascript
// 不变量：水位线只读"活会话"游标（onlineAliases→readCursor）；切勿改为扫描全部 .cursors，否则死会话游标会污染水位线。
```
  (d) 在 `gcInboxCur` 之后、`gc` 之前插入 `gcDeadSessions`：
```javascript
// 清"死 + 逾保留期"会话元数据。安全：跳过 currentSid（运行本钩子者）；注册表空则整体跳过；
// 按 sid 删（排除 currentSid 后）安全；按别名删需该别名当前无活会话占用。
// 注意：activeSids 全局（保护任何项目的活会话）；activeAliases 仅本项目作用域（只删本项目命名空间）——有意非对称。
export function gcDeadSessions(now = Date.now(), retentionMs = DEAD_SESSION_RETENTION_MS, currentSid = null) {
  const active = activeSessions()
  if (active.length === 0) return
  const activeSids = new Set(active.map((s) => s.sessionId))
  const activeAliases = new Set(onlineAliases().map((o) => o.alias))
  let names
  try { names = readdirSync(join(neighborsDir(), '.self')) } catch { return }
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    const sid = n.slice(0, -5)
    if (sid === currentSid) continue
    if (activeSids.has(sid)) continue
    let sf, st
    try { sf = selfFile(sid); st = statSync(sf) } catch { continue }
    if (now - st.mtimeMs <= retentionMs) continue
    const alias = readJson(sf)?.alias
    for (const f of [sf, cursorFile(sid), contFile(sid)]) { try { unlinkSync(f) } catch { /* 不存在忽略 */ } }
    if (alias && !activeAliases.has(alias)) { // try/catch 兼防非法别名 assertAlias 抛错
      try { unlinkSync(statusFile(alias)) } catch {}
      try { rmSync(inboxDir(alias), { recursive: true, force: true }) } catch {}
    }
  }
}
```
  (e) 把 `gc` 改为接 `currentSid` 并先跑死会话 GC：
```javascript
// 会话启动时惰性 GC，best-effort，绝不抛出影响启动。
export function gc(now = Date.now(), currentSid = null) {
  try { gcDeadSessions(now, undefined, currentSid) } catch { /* ignore */ }
  try { gcBroadcast() } catch { /* ignore */ }
  try { gcInboxCur(now) } catch { /* ignore */ }
}
```

- [ ] **Step 4: 运行确认通过** — `node --test tests/gc.test.mjs` → PASS（原 6 + 新 6 = 12）

- [ ] **Step 5: 全量回归** — `node --test "tests/**/*.test.mjs" 2>&1 | grep -E 'ℹ (tests|pass|fail)'` → 全 PASS（72 + hook-session-start 1 + gc 6 = 79）

- [ ] **Step 6: Commit**
```bash
git add scripts/lib/gc.mjs tests/gc.test.mjs
git commit -m "feat: 死会话元数据 GC（跳过 currentSid/活会话/近期，注册表空跳过，别名复用保护）"
```

---

## Task 3: 文档

**Files:** Modify `README.md`

- [ ] **Step 1: README** —— 在「## 存储模型」惰性创建那句后补：
```markdown
死会话清理：会话进程死亡且逾 30 天无任何启动时，其残留元数据（`.self`/游标/状态/信箱）在他人 SessionStart 时被清；活会话、当前会话、近期会话与被复用的别名均受保护。
```

- [ ] **Step 2: Commit**
```bash
git add README.md
git commit -m "docs: 记录死会话元数据 GC"
```

---

## 计划自检

- **Spec 覆盖**：每启刷新 .self + 传 currentSid（Task1，H1+C1 前置）、gcDeadSessions 四重保护 + 别名复用（Task2）、文档（Task3）。
- **安全测试**：C1 自删保护、注册表空跳过、陈旧门、活 sid 跳过、别名复用、编排器——全覆盖。
- **向后兼容**：gc 签名加可选 currentSid（默认 null）；既有 gc 用例调 `gc(now)` 仍可（currentSid=null，死 GC 仍受 activeSids/陈旧/注册表保护）。on-session-start 仅移动 writeSelf 位置 + gc 传参，足迹不变（懒创建不破）。
- **不改 MCP/bundle**。
- **占位符**：无。
