# Neighbors 懒创建实现计划（消除占位文件/目录）

> ⚠️ **已归档·时点快照(仅供溯源)。** 让任何文件/目录只在实际写入时创建，do-nothing 会话仅落 `.self`（+有历史广播时的游标）。
> **现状：概念沿用、FS 实现已被取代——** 「惰性创建」原则仍在（只在实际写入时建、只启动不收发的会话仅登记 self；见 ARCHITECTURE §5），但实现已从 FS 目录（`.self/`/`.cursors/`/`inbox/<别名>/{new,cur}`/`moveMessage` 建 cur）整体迁到 Redis 端口：无目录可建，self 是 sid-keyed Redis 记录、私信去重靠 maildir `claim`（new→cur 单 Lua 原子）。esbuild bundle（Task 3 的 `npm run build` / `*.bundle.mjs`）已删，源即唯一真值。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。

> REQUIRED SUB-SKILL：subagent-driven-development。步骤用 `- [ ]`。TDD：测试先行→FAIL→实现→PASS→commit。显式路径跑测试。

**Goal:** 任何文件/目录只在实际写入时创建。do-nothing 会话仅落 `.self/<sid>.json`（+ 有历史广播时的游标）。

**Spec:** `docs/archive/specs/2026-06-13-neighbors-lazy-creation-design.md`（已评审修订）

**载荷性提醒**：移除 `ensureInbox` 后，`moveMessage` 内 `mkdirSync(toDir)` 是**必须**的（私信去重靠 new→cur 物理移动；缺则无限重投）。Task 1 必含。

---

## Task 1: store.mjs 写原语自建目录

**Files:** Modify `scripts/lib/store.mjs`；Modify `tests/store.test.mjs`

- [ ] **Step 1: 扩测试** —— 在 `tests/store.test.mjs` 末尾追加（验证不预建目录也能写）：

```javascript
test('writeMessage 自建目标/临时目录（无需预建）', () => {
  const d = join(broadcastDir(), 'sub') // 故意用未创建的子目录
  const t = join(d, '.tmp')
  writeMessage(d, t, { id: '01A', body: 'x' })
  assert.deepEqual(listMessages(d).map((m) => m.id), ['01A'])
})
test('atomicWriteJson 自建父目录', () => {
  const f = join(broadcastDir(), 'deep', 'x.json')
  atomicWriteJson(f, { ok: 1 })
  assert.deepEqual(readJson(f), { ok: 1 })
})
test('moveMessage 自建目标目录（私信去重载荷性）', () => {
  const from = join(broadcastDir(), 'mNew'); const to = join(broadcastDir(), 'mCur')
  writeMessage(from, join(from, '.tmp'), { id: '01A', body: 'x' })
  assert.equal(moveMessage(from, to, '01A'), true) // to 不存在也应自建并成功
  assert.equal(listMessages(from).length, 0)
  assert.equal(listMessages(to).length, 1)
})
```
（`tests/store.test.mjs` 顶部已 import `writeMessage, listMessages, moveMessage, atomicWriteJson, readJson` 与 `broadcastDir`；若缺 `readJson` 则补。`join` 已在。）

- [ ] **Step 2: 运行确认失败** — `node --test tests/store.test.mjs` → 新用例 FAIL（当前 rename 到不存在目录抛错被吞 / writeFileSync ENOENT）

- [ ] **Step 3: 实现** —— 整体替换 `scripts/lib/store.mjs` 顶部 import 与三个写函数：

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
```
（`listMessages` 保持不变。）`moveMessage` 改为：
```javascript
export function moveMessage(fromDir, toDir, id) {
  const name = `${id}.json`
  try { mkdirSync(toDir, { recursive: true }); renameSync(join(fromDir, name), join(toDir, name)); return true } catch { return false }
}
```
`atomicWriteJson` 改为：
```javascript
export function atomicWriteJson(file, obj) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify(obj))
  renameSync(tmp, file)
}
```
（`readJson`、`maxId` 不变。）

- [ ] **Step 4: 运行确认通过** — `node --test tests/store.test.mjs` → PASS（原 6 + 新 3 = 9）
- [ ] **Step 5: Commit**
```bash
git add scripts/lib/store.mjs tests/store.test.mjs
git commit -m "fix: store 写原语自建目录（懒创建基础；moveMessage 建 cur 防私信无限重投）"
```

---

## Task 2: on-session-start.mjs 懒化

**Files:** Modify `scripts/on-session-start.mjs`；Modify `tests/hook-session-start.test.mjs`

- [ ] **Step 1: 改测试** —— 整体替换 `tests/hook-session-start.test.mjs` 为：

```javascript
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { broadcastDir, broadcastTmpDir } from '../scripts/lib/paths.mjs'
import { writeMessage } from '../scripts/lib/store.mjs'
import { readCursor } from '../scripts/lib/cursor.mjs'

let dir, cfg
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  cfg = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir
  delete process.env.NEIGHBORS_DIR
})
function runHook(script, input) {
  return execFileSync('node', [join(process.cwd(), 'scripts', script)], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, CLAUDE_CONFIG_DIR: cfg, NEIGHBORS_DIR: '' },
    encoding: 'utf8',
  })
}
const aliasOf = (out) => JSON.parse(out).hookSpecificOutput.additionalContext.match(/你是邻居 \*\*(.+?)\*\*/)[1]

test('登记身份并注入；不创建占位 inbox/status/cursor', () => {
  const out = runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' })
  const p = JSON.parse(out)
  assert.equal(p.hookSpecificOutput.hookEventName, 'SessionStart')
  const alias = aliasOf(out)
  const base = join(dir, '.claude/neighbors')
  assert.ok(existsSync(join(base, '.self/sidA.json')), '.self 必建（可达性）')
  assert.ok(!existsSync(join(base, `inbox/${alias}`)), '不建占位 inbox')
  assert.ok(!existsSync(join(base, `status/${alias}.json`)), '不建占位 status')
  assert.ok(!existsSync(join(base, '.cursors/sidA.json')), '空项目无广播 → 不建游标')
})

test('已有广播时建游标防淹没', () => {
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01A', ts: 't', from: 'x', to: 'broadcast', body: 'b', reply_to: null })
  runHook('on-session-start.mjs', { session_id: 'sidB', source: 'startup' })
  assert.ok(existsSync(join(dir, '.claude/neighbors/.cursors/sidB.json')))
  assert.equal(readCursor('sidB').broadcast, '01A')
})

test('重入复用别名', () => {
  const a1 = aliasOf(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' }))
  const a2 = aliasOf(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'resume' }))
  assert.equal(a1, a2)
})
```

- [ ] **Step 2: 运行确认失败** — `node --test tests/hook-session-start.test.mjs` → "不创建占位" FAIL（当前 eager 创建）

- [ ] **Step 3: 实现** —— 整体替换 `scripts/on-session-start.mjs` 为：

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
  // 首次：仅写 .self（使本会话可被发现/可达，自建 .self/）。
  alias = generateAlias(onlineAliases().map((o) => o.alias))
  writeSelf(sid, alias)
  // 仅当已有广播需防"加入即被历史淹没"时才建游标；空项目不建。
  const maxB = maxId(broadcastDir())
  if (maxB !== null) writeCursor(sid, { broadcast: maxB })
}
// resume：保留既有别名/游标，无需创建任何东西。

try { gc() } catch {}

const ctx = `你是邻居 **${alias}**（同项目跨会话消息）。可用 MCP 工具：` +
  `\`neighbors_list\` 查看在线邻居及其当前任务；` +
  `\`neighbors_send\` 发送消息（\`to\` 填 "broadcast" 或某邻居别名，\`from\` 必须填 "${alias}"）；` +
  `\`neighbors_status\` 更新你正在做什么。收到的邻居消息会在你工作过程中自动注入。` +
  `注意：仅在消息确实需要你行动或回应时才回复；无需处理的消息不要回信，以免无意义往返。`

process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx } }))
```

- [ ] **Step 4: 运行确认通过** — `node --test tests/hook-session-start.test.mjs` → PASS（3）
- [ ] **Step 5: Commit**
```bash
git add scripts/on-session-start.mjs tests/hook-session-start.test.mjs
git commit -m "fix: SessionStart 懒化——不建占位 inbox/status/游标，仅写 .self（有广播才建游标）"
```

---

## Task 3: MCP 处理器去 eager + ~~bundle 重建~~（现：无 bundle，源即真值）+ 端到端去重守护

**Files:** Modify `mcp/neighbors-server.mjs`、`mcp/neighbors-server.bundle.mjs`、`scripts/lib/paths.mjs`、`tests/integration-two-sessions.test.mjs`、`tests/mcp-server.test.mjs`

- [ ] **Step 1: 端到端去重守护测试** —— 在 `tests/integration-two-sessions.test.mjs`：顶部 import 增 `broadcastDir`（若无）、`inboxNew, inboxTmp, inboxCur`（paths）、`writeMessage, listMessages`（store）；追加用例：

```javascript
test('私信无预建 inbox 也恰好投递一次（去重靠 new→cur 移动）', () => {
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01A', ts: 't', from: 'jade-owl', to: 'amber-fox', body: 'hi', reply_to: null })
  const r = collectUnread('s1', 'amber-fox')
  assert.deepEqual(r.messages.map((m) => m.body), ['hi'])
  r.commit()
  assert.equal(listMessages(inboxNew('amber-fox')).length, 0)
  assert.equal(listMessages(inboxCur('amber-fox')).length, 1)
  assert.equal(collectUnread('s1', 'amber-fox').messages.length, 0) // 不重投
})
```

- [ ] **Step 2: MCP 懒创建用例** —— 在 `tests/mcp-server.test.mjs` 追加一个**不预建目录**的用例（其 beforeEach 现仍 `ensureDirs()`；本用例额外验证 list/read 在空项目不抛错、send 自建落盘）：

```javascript
test('懒创建：list/read 空项目不抛错；send 自建落盘', async () => {
  assert.match(await handlers.neighbors_list({}), /没有其他在线邻居/)
  assert.match(await handlers.neighbors_read({ as: 'amber-fox' }), /没有消息/)
  await handlers.neighbors_send({ from: 'amber-fox', to: 'broadcast', body: 'hi' })
  assert.equal(listMessages(broadcastDir())[0].body, 'hi')
})
```
（`tests/mcp-server.test.mjs` 顶部已 import `listMessages, broadcastDir`；若缺则补。）

- [ ] **Step 3: 运行确认（部分失败/通过）** — `node --test tests/integration-two-sessions.test.mjs tests/mcp-server.test.mjs`；去重用例需 Task1 的 moveMessage 自建才过（已在），MCP 用例当前应通过（ensureDirs 仍在），主要靠后续移除验证仍绿。

- [ ] **Step 4: 改 MCP 源** —— 编辑 `mcp/neighbors-server.mjs`：
  - import 行（第 6 行）去掉 `ensureDirs, ensureInbox`：
    `import { broadcastDir, broadcastTmpDir, inboxNew, inboxTmp, inboxCur, assertAlias } from '../scripts/lib/paths.mjs'`
  - `neighbors_send`：删第 14 行 `ensureDirs()`；删第 22 行 `ensureInbox(to)`。
  - `neighbors_list`：删第 27 行 `ensureDirs()`。
  - `neighbors_status`：删第 33 行 `ensureDirs()`。
  - `neighbors_read`：删第 40 行 `ensureDirs()`；第 44 行去掉 `ensureInbox(as);`，变为：
    `if ((channel === 'all' || channel === 'inbox') && as) { out.push(...listMessages(inboxNew(as)), ...listMessages(inboxCur(as))) }`

- [ ] **Step 5: 给 ensureDirs/ensureInbox 加 setup-only 注释** —— 在 `scripts/lib/paths.mjs` 的 `ensureDirs` 与 `ensureInbox` 定义上各加一行：
    `// 仅供测试/显式初始化；运行时由写原语自建目录，不在热路径调用。`

- [ ] **Step 6: 重建 bundle** — `npm run build`（MCP 源已改）。

- [ ] **Step 7: 运行确认通过** — `node --test "tests/**/*.test.mjs" 2>&1 | grep -E 'ℹ (tests|pass|fail)'` → 全 PASS（含 bundle 一致性：重建后绿）。预期总数 = 既有 66 + store 3 + hook-session-start 净 +1（原 2 → 3）+ integration 1 + mcp 1 = 72。

- [ ] **Step 8: Commit**
```bash
git add mcp/neighbors-server.mjs mcp/neighbors-server.bundle.mjs scripts/lib/paths.mjs tests/integration-two-sessions.test.mjs tests/mcp-server.test.mjs
git commit -m "fix: MCP 处理器去 eager ensureDirs/ensureInbox（懒创建）；重建 bundle；端到端去重守护"
```

---

## Task 4: 验证 do-nothing 足迹 + 文档

**Files:** Modify `README.md`（可选一句）

- [ ] **Step 1: 手验 do-nothing 足迹** —— 模拟一个只启动不操作的会话（**必须设 env 指向临时目录，勿污染本仓库**），确认只落 `.self`：
```bash
P=$(mktemp -d); env NEIGHBORS_PROJECT_DIR="$P" CLAUDE_PROJECT_DIR="$P" CLAUDE_CONFIG_DIR="$P/cfg" NEIGHBORS_DIR='' \
  node scripts/on-session-start.mjs <<< '{"session_id":"solo","source":"startup"}' >/dev/null; \
  find "$P/.claude/neighbors" -mindepth 1 | sed "s#$P##" | sort; rm -rf "$P"
```
预期仅：`/.claude/neighbors/.self` 与 `/.claude/neighbors/.self/solo.json`（无 status/inbox/broadcast/.cursors）。

- [ ] **Step 2: README** —— 在「## 存储模型」补一句：
```markdown
惰性创建：会话只在实际写入时创建文件/目录；只启动不收发、不设状态的会话仅登记 `.self/<sid>.json`（如有历史广播再加一个游标），不留占位文件。
```

- [ ] **Step 3: Commit**
```bash
git add README.md
git commit -m "docs: 记录惰性创建（无占位文件）"
```

---

## 计划自检

- **Spec 覆盖**：写原语自建（Task1）、SessionStart 懒化 + 占位断言反转 + 有广播建游标（Task2）、MCP 去 eager + bundle 重建 + 端到端去重守护（Task3，对应载荷性耦合 + GC 安全不变）、足迹手验 + 文档（Task4）。
- **载荷性**：moveMessage 自建 cur（Task1）+ 端到端"私信恰好一次"（Task3）双重守护。
- **向后兼容**：deliver/cursor/gc 逻辑未改；既有用例多在 beforeEach 调 ensureDirs/ensureInbox（保留）→ 不破。
- **bundle**：MCP 改后必 `npm run build`，一致性测试 + CI 守护。
- **占位符**：无。
