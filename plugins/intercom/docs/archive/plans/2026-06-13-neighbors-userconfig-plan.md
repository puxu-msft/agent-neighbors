# Neighbors P0-3 实现计划：续跑上限 userConfig

> ⚠️ **已归档·时点快照(仅供溯源)。** 加 `userConfig.CONTINUATION_CAP`（默认 0=不限），给 Stop 续跑一个可选刹车。
> **现状：概念沿用、细节被取代——** userConfig 范式与 `CONTINUATION_CAP`（默认 0=不限）仍在（见 ARCHITECTURE §13），`config.mjs`/`intOption` 防御式解析沿用；但续跑链计数从 FS 文件 `.cursors/<sid>.cont.json`（`contchain.mjs`）迁到 Redis `session:cont:<sid>`（SessionStore 端口），私信「不丢」靠 maildir `claim`、广播改走项目室双水位；esbuild bundle 已删。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。

> REQUIRED SUB-SKILL：subagent-driven-development。步骤用 `- [ ]`。TDD：测试先行 → FAIL → 实现 → PASS → commit。运行用显式路径。

**Goal:** 加 `userConfig.CONTINUATION_CAP`（默认 0=不限），给 Stop 续跑一个可选刹车；默认完全保持现有无上限行为。

**Spec:** `docs/archive/specs/2026-06-13-neighbors-userconfig-design.md`（已评审修订）

**不改**：deliver.mjs、on-post-tool-use.mjs、MCP/.mcp.json/hooks.json/bundle。echo 已砍。

---

## Task 1: config.mjs（防御式解析）+ plugin.json 声明

**Files:** Create `scripts/lib/config.mjs`、`tests/config.test.mjs`；Modify `.claude-plugin/plugin.json`

- [ ] **Step 1: 测试** `tests/config.test.mjs`

```javascript
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { continuationCap } from '../scripts/lib/config.mjs'

const K = 'CLAUDE_PLUGIN_OPTION_CONTINUATION_CAP'

test('continuationCap 防御式解析', () => {
  delete process.env[K]; assert.equal(continuationCap(), 0)
  process.env[K] = '5'; assert.equal(continuationCap(), 5)
  process.env[K] = '0'; assert.equal(continuationCap(), 0)
  process.env[K] = 'abc'; assert.equal(continuationCap(), 0)
  process.env[K] = '-3'; assert.equal(continuationCap(), 0)
  process.env[K] = '5.9'; assert.equal(continuationCap(), 5)
  process.env[K] = ' 7 '; assert.equal(continuationCap(), 7)
  process.env[K] = '999'; assert.equal(continuationCap(), 999)
  delete process.env[K]
})

test('plugin.json 声明 CONTINUATION_CAP 与解析器一致', () => {
  const p = JSON.parse(readFileSync('.claude-plugin/plugin.json', 'utf8'))
  const c = p.userConfig?.CONTINUATION_CAP
  assert.ok(c, 'userConfig.CONTINUATION_CAP 必须存在')
  assert.equal(c.type, 'number')
  assert.equal(c.default, 0)
})
```

- [ ] **Step 2: 运行确认失败** — `node --test tests/config.test.mjs` → FAIL（模块不存在）

- [ ] **Step 3: 实现** `scripts/lib/config.mjs`

```javascript
// 防御式解析 userConfig（env 编码/默认导出均未文档化，故自带兜底）。
export function continuationCap() {
  const n = parseInt(process.env.CLAUDE_PLUGIN_OPTION_CONTINUATION_CAP ?? '', 10)
  return Number.isFinite(n) && n > 0 ? n : 0 // 0/空/非法/负 → 0=不限
}
```

- [ ] **Step 4: 改 plugin.json** —— 在 `.claude-plugin/plugin.json` 增 `userConfig`（保留现有 name/version/description）：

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

- [ ] **Step 5: 运行确认通过** — `node --test tests/config.test.mjs` → PASS（2）
- [ ] **Step 6: Commit**
```bash
git add scripts/lib/config.mjs tests/config.test.mjs .claude-plugin/plugin.json
git commit -m "feat: userConfig.CONTINUATION_CAP 声明与防御式解析"
```

---

## Task 2: paths.contFile + contchain.mjs（续跑链计数）

**Files:** Modify `scripts/lib/paths.mjs`；Create `scripts/lib/contchain.mjs`、`tests/contchain.test.mjs`

- [ ] **Step 1: 测试** `tests/contchain.test.mjs`

```javascript
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs } from '../scripts/lib/paths.mjs'
import { readChain, bumpChain, resetChain } from '../scripts/lib/contchain.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
test('read 默认 0；bump 累加；reset 归零；按 sid 隔离', () => {
  assert.equal(readChain('s1'), 0)
  bumpChain('s1'); bumpChain('s1'); assert.equal(readChain('s1'), 2)
  resetChain('s1'); assert.equal(readChain('s1'), 0)
  bumpChain('s1'); assert.equal(readChain('s2'), 0)
})
```

- [ ] **Step 2: 运行确认失败** — `node --test tests/contchain.test.mjs` → FAIL

- [ ] **Step 3: 改 paths.mjs** —— 增 `contFile`（与 `cursorFile` 一样经 `assertSid`）。在 `cursorFile` 定义之后加（~~FS 文件 `.cursors/<sid>.cont.json`~~ 现：Redis `session:cont:<sid>`，无文件）：

```javascript
export function contFile(sid) { return join(neighborsDir(), '.cursors', `${assertSid(sid)}.cont.json`) }
```

- [ ] **Step 4: 实现** `scripts/lib/contchain.mjs`

```javascript
import { contFile } from './paths.mjs'
import { atomicWriteJson, readJson } from './store.mjs'

// 每会话"连续 Stop-block 续跑次数"。单写者（同会话同时至多一个 Stop 钩子；PostToolUse 不碰），
// 故 read-then-write 无竞争；atomicWriteJson 另保文件不撕裂。
export function readChain(sid) { return readJson(contFile(sid))?.chain ?? 0 }
export function bumpChain(sid) { atomicWriteJson(contFile(sid), { chain: readChain(sid) + 1 }) }
export function resetChain(sid) { atomicWriteJson(contFile(sid), { chain: 0 }) }
```

- [ ] **Step 5: 运行确认通过** — `node --test tests/contchain.test.mjs` → PASS（1）
- [ ] **Step 6: Commit**
```bash
git add scripts/lib/paths.mjs scripts/lib/contchain.mjs tests/contchain.test.mjs
git commit -m "feat: 续跑链计数 (lib/contchain + paths.contFile)"
```

---

## Task 3: on-stop.mjs 续跑上限逻辑

**Files:** Modify `scripts/on-stop.mjs`；扩 `tests/hook-stop.test.mjs`

- [ ] **Step 1: 扩测试** —— 在 `tests/hook-stop.test.mjs` 中：(a) 顶部 import 增 `broadcastDir, broadcastTmpDir`（来自 paths）、`readCursor`（来自 cursor）、`collectUnread`（来自 deliver）、`listMessages`（来自 store）；(b) 把 `runHook` 改为可接收额外 env：

```javascript
function runHook(input, extraEnv = {}) {
  return execFileSync('node', [join(process.cwd(), 'scripts/on-stop.mjs')], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, NEIGHBORS_DIR: '', ...extraEnv },
    encoding: 'utf8',
  })
}
```

（已有 3 个用例调用 `runHook(input)` 不传第二参 → 不受影响。）然后追加两个 cap 用例：

```javascript
const CAP = { CLAUDE_PLUGIN_OPTION_CONTINUATION_CAP: '2' }
const pm = (id, body) => ({ id, ts: 't', from: 'jade-owl', to: 'amber-fox', body, reply_to: null })
const bm = (id, body) => ({ id, ts: 't', from: 'jade-owl', to: 'broadcast', body, reply_to: null })

test('续跑上限：私信 cap=2 → block,block,放行，且第3条仍未读(不丢)', () => {
  writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('01A', 'm1'))
  assert.equal(JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)).decision, 'block')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('01B', 'm2'))
  assert.equal(JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)).decision, 'block')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('01C', 'm3'))
  assert.equal(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP).trim(), '') // 命中上限放行
  assert.deepEqual(listMessages(inboxNew('amber-fox')).map((m) => m.id), ['01C']) // m3 仍未读
})

test('续跑上限：广播 cap=2 命中上限不推进游标(不丢)', () => {
  writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  writeMessage(broadcastDir(), broadcastTmpDir(), bm('01A', 'b1'))
  runHook({ session_id: 'sidA', stop_hook_active: false }, CAP) // block, 游标→01A
  writeMessage(broadcastDir(), broadcastTmpDir(), bm('01B', 'b2'))
  runHook({ session_id: 'sidA', stop_hook_active: false }, CAP) // block, 游标→01B
  writeMessage(broadcastDir(), broadcastTmpDir(), bm('01C', 'b3'))
  assert.equal(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP).trim(), '') // 命中上限放行
  assert.equal(readCursor('sidA').broadcast, '01B') // 游标未推进到 01C
  assert.deepEqual(collectUnread('sidA', 'amber-fox').messages.map((m) => m.body), ['b3']) // b3 可重收
})
```

- [ ] **Step 2: 运行确认失败** — `node --test tests/hook-stop.test.mjs` → 两个新用例 FAIL（当前无上限逻辑：第三次仍 block）

- [ ] **Step 3: 实现** `scripts/on-stop.mjs`（整体替换为）：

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

const { messages, commit } = collectUnread(sid, alias)
if (messages.length === 0) { resetChain(sid); process.exit(0) } // 平静 → 重置链

// 续跑上限（默认 0=不限）：达上限则不投递、不 block，留未读待下次活动投递（不丢），重置链并停下交还用户。
const cap = continuationCap()
if (cap > 0 && readChain(sid) >= cap) {
  resetChain(sid)
  process.exit(0)
}

commit()
bumpChain(sid)
const reason = `${formatMessages(messages)}\n` +
  '以上邻居消息需要你关注；若确实需要行动或回应则处理，若无需回应则可直接结束，不要为了回复而回复。'
process.stdout.write(JSON.stringify({ decision: 'block', reason }))
```

- [ ] **Step 4: 运行确认通过** — `node --test tests/hook-stop.test.mjs` → PASS（原 3 + 新 2 = 5）

- [ ] **Step 5: 全量回归** — `node --test "tests/**/*.test.mjs"` → 全 PASS（既有 61 + config 2 + contchain 1 + hook-stop 新 2 = 66）

- [ ] **Step 6: Commit**
```bash
git add scripts/on-stop.mjs tests/hook-stop.test.mjs
git commit -m "feat: Stop 续跑上限（CONTINUATION_CAP，默认不限），命中上限不丢消息"
```

---

## Task 4: README + ACCEPTANCE 同步

**Files:** Modify `README.md`、`docs/ACCEPTANCE.md`

- [ ] **Step 1: README** —— 在「## 重要约束」之前加一段：

```markdown
## 配置（可选）
- `CONTINUATION_CAP`（数字，默认 0=不限）：无用户介入时 Stop 连续自动续跑的上限。设为 N>0 时，每 N 跳插入一次停下交还用户，防 ping-pong 烧 token；未读消息留待下次活动投递，不丢。安装时按提示填写，或在 `settings.json` 的 `pluginConfigs.<plugin>.options.CONTINUATION_CAP`。
```

- [ ] **Step 2: ACCEPTANCE** —— 在 §3 附近加一条：

```markdown
- [ ] 设 `CONTINUATION_CAP=N` 后，在钩子内 `env | grep CLAUDE_PLUGIN_OPTION_CONTINUATION_CAP` 确认 env 名与大小写（折叠行为未文档化）；若实际 env 名不同，相应调整 `scripts/lib/config.mjs`。
```

- [ ] **Step 3: Commit**
```bash
git add README.md docs/ACCEPTANCE.md
git commit -m "docs: 记录 CONTINUATION_CAP 配置与验收项"
```

---

## 计划自检

- **Spec 覆盖**：config 防御解析 + plugin.json 一致性（Task1）、contFile/contchain（Task2）、Stop 上限逻辑 + 私信&广播两路不丢测试（Task3，对应 §3.5 三不变量 + HIGH-3）、文档（Task4）。
- **占位符**：无；每步含完整代码。
- **向后兼容**：cap 未设=0→`cap>0` 假→恒 block（现状）；`collectUnread` 签名未变（echo 已砍）→ 既有 61 用例不动。
- **签名一致**：`continuationCap`/`readChain`/`bumpChain`/`resetChain`/`contFile` 前后一致。
- **不丢守护**：私信（new 留存）+ 广播（游标不进）两路 cap-stop 测试覆盖 §3.5 不变量 1/2。
