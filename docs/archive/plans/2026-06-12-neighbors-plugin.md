# Neighbors 插件 实现计划（v2.1）

> ⚠️ **已归档·时点快照(仅供溯源)。** 这是产品最初版的全套实现计划：esbuild bundle 自包含分发、file-per-message/maildir FS 存储、`neighbors_*` 工具名 + server `neighbors`、jsonl→file-per-message 设计期决策。
> **现状：几乎全被取代——** 存储已演进为「6 端口抽象 → Redis 单后端」（FS 后端整体删除）；打包改为「无 bundle，npm ci 装进 `${CLAUDE_PLUGIN_DATA}`」；产品名 `neighbors`→`intercom`、概念「邻居」→「同伴」、server `neighbors`→`chat`、`neighbors_*`→去前缀（`read`→`query`、`lock_list` 并入 `list`）、`scripts/lib/`→`plugins/intercom/lib/`；广播已并入项目室 `__project__`。仅「三钩子事件驱动投递 / git 锚定 / 进程注册表发现」的骨架概念沿用。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
> 已被取代的命名/机制：`neighbors_send/list/status/read`、`mcp/neighbors-server.mjs`、`scripts/lib/*`、`broadcast/<ulid>.json`+游标、`.self`/`.cursors`、esbuild bundle。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现 Claude Code 插件 neighbors，让同一 neighbors 作用域内的多个会话通过共享 `.claude/neighbors/` 目录互发广播/点对点消息，并经钩子在会话进行中自主投递。

**Architecture:** ~~file-per-message 存储（广播 `broadcast/<ulid>.json`+游标；私信 maildir `inbox/<别名>/{tmp,new,cur}`，new→cur 标记已读）~~（现：Redis 单后端，6 端口存储抽象，FS 后端已删；广播并入项目室 `__project__`）。neighbors 目录按 git 仓库锚定。活跃发现读 `~/.claude/sessions/<pid>.json` 进程注册表（pid 验活 + 作用域过滤）映射 sid→别名经 `.self`，**无自维护 roster、无 SessionEnd**。接收面三钩子（SessionStart/PostToolUse/Stop），发送面 MCP（send/list/status/read）。

**Tech Stack:** Node.js (ESM)；测试 `node:test`+`node:assert/strict`；MCP 用 `@modelcontextprotocol/sdk`+`zod`；lib 与钩子零依赖。

**Spec:** `docs/archive/specs/2026-06-12-neighbors-design.md`（v2.1）

---

## 文件结构与模块职责

```
neighbors/
├── package.json
├── .claude-plugin/{plugin.json, marketplace.json}
├── hooks/hooks.json                    # SessionStart/PostToolUse/Stop（三钩子）
├── .mcp.json
├── scripts/
│   ├── on-session-start.mjs / on-post-tool-use.mjs / on-stop.mjs
│   └── lib/
│       ├── ulid.mjs
│       ├── paths.mjs                   # neighborsDir/neighborsDirFor(git 锚定)+ensureDirs/ensureInbox+各路径
│       ├── store.mjs                   # writeMessage/listMessages/moveMessage/atomicWriteJson/readJson/maxId
│       ├── cursor.mjs                  # 广播游标
│       ├── aliases.mjs                 # 词表
│       ├── identity.mjs                # generateAlias/writeSelf/readSelf/aliasForSession
│       ├── sessions.mjs                # claudeConfigDir/activeSessions/onlineAliases
│       ├── status.mjs                  # setStatus/getStatus/listWithStatus
│       ├── deliver.mjs                 # collectUnread→{messages,commit}/formatMessages
│       └── stdin.mjs                   # readStdin
├── mcp/neighbors-server.mjs
├── tests/{*.test.mjs, helpers.mjs}
└── README.md
```

**模块对外接口（后续任务严格遵守）：**

- `ulid.mjs`：`ulid(now=Date.now()) -> string`
- `paths.mjs`：`neighborsDir()`、`neighborsDirFor(startDir)`、`ensureDirs()`、`ensureInbox(alias)`、`broadcastDir()`、`broadcastTmpDir()`、`inboxDir(alias)`、`inboxNew(alias)`、`inboxCur(alias)`、`inboxTmp(alias)`、`statusFile(alias)`、`selfFile(sid)`、`cursorFile(sid)`
- `store.mjs`：`writeMessage(dir,tmpDir,obj)`、`listMessages(dir)`、`moveMessage(fromDir,toDir,id)`、`atomicWriteJson(file,obj)`、`readJson(file)`、`maxId(dir)`
- `cursor.mjs`：`readCursor(sid)->{broadcast}`、`writeCursor(sid,{broadcast})`
- `identity.mjs`：`generateAlias(existing)`、`writeSelf(sid,alias)`、`readSelf(sid)`、`aliasForSession(sid)`
- `sessions.mjs`：`claudeConfigDir()`、`activeSessions()->{pid,sessionId,cwd}[]`、`onlineAliases()->{alias,sid,joinedAt}[]`
- `status.mjs`：`setStatus(alias,text)`、`getStatus(alias)`、`listWithStatus()->{alias,joinedAt,text,statusTs}[]`
- `deliver.mjs`：`collectUnread(sid,alias)->{messages,commit}`、`formatMessages(messages)`
- `stdin.mjs`：`readStdin()->Promise<string>`

---

## Phase 0：脚手架

### Task 1: package.json 与目录

- [ ] **Step 1: package.json**

```json
{
  "name": "neighbors",
  "version": "0.1.0",
  "type": "module",
  "private": true,
  "scripts": { "test": "node --test --experimental-test-coverage \"tests/**/*.test.mjs\"" },
  "dependencies": { "@modelcontextprotocol/sdk": "1.29.0", "zod": "3.25.76" }
}
```

- [ ] **Step 2:** `mkdir -p scripts/lib tests mcp hooks .claude-plugin && touch scripts/lib/.gitkeep tests/.gitkeep mcp/.gitkeep hooks/.gitkeep`
- [ ] **Step 3:** Run `npm install` → 无报错。
- [ ] **Step 4:** Run `node --test "tests/**/*.test.mjs" 2>&1 | head -5` → 退出码 0（勿用裸目录 `tests/`）。
- [ ] **Step 5:** Commit

```bash
git add -A && git commit -m "chore: 初始化 neighbors 插件脚手架"
```

---

## Phase 1：lib 基础原语（TDD）

### Task 2: ulid.mjs

- [ ] **Step 1: 测试** `tests/ulid.test.mjs`

```javascript
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ulid } from '../scripts/lib/ulid.mjs'
test('26 字符 Crockford', () => assert.match(ulid(), /^[0-9A-HJKMNP-TV-Z]{26}$/))
test('时间序', () => assert.ok(ulid(2000) > ulid(1000)))
test('唯一', () => assert.equal(new Set(Array.from({ length: 1000 }, () => ulid(5000))).size, 1000))
```

- [ ] **Step 2:** Run `node --test tests/ulid.test.mjs` → FAIL
- [ ] **Step 3: 实现** `scripts/lib/ulid.mjs`

```javascript
import { randomBytes } from 'node:crypto'
const ENC = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export function ulid(now = Date.now()) {
  let t = Math.floor(now)
  const time = new Array(10)
  for (let i = 9; i >= 0; i--) { time[i] = ENC[t % 32]; t = Math.floor(t / 32) }
  const rb = randomBytes(16)
  let rand = ''
  for (let i = 0; i < 16; i++) rand += ENC[rb[i] % 32]
  return time.join('') + rand
}
```

- [ ] **Step 4:** Run → PASS（3）
- [ ] **Step 5:** Commit `git add -A && git commit -m "feat: ULID 生成 (lib/ulid)"`

---

### Task 3: paths.mjs（git 锚定）

- [ ] **Step 1: 测试** `tests/paths.test.mjs`

```javascript
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  neighborsDir, neighborsDirFor, ensureDirs, ensureInbox, broadcastDir, broadcastTmpDir,
  inboxNew, inboxCur, inboxTmp, statusFile, selfFile, cursorFile,
} from '../scripts/lib/paths.mjs'

let dir
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir
  delete process.env.NEIGHBORS_DIR
})

test('非 git：neighborsDir = startDir/.claude/neighbors', () => {
  assert.equal(neighborsDir(), join(dir, '.claude', 'neighbors'))
})

test('git repo：从子目录启动锚定到 repo 级 .claude', () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'repo-')))
  execFileSync('git', ['-C', repo, 'init', '-q'])
  mkdirSync(join(repo, '.claude'))
  const sub = join(repo, 'packages', 'app'); mkdirSync(sub, { recursive: true })
  assert.equal(neighborsDirFor(sub), join(repo, '.claude', 'neighbors'))
})

test('git repo：全程无 .claude 锚定到 git root', () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'repo-')))
  execFileSync('git', ['-C', repo, 'init', '-q'])
  const sub = join(repo, 'a'); mkdirSync(sub, { recursive: true })
  assert.equal(neighborsDirFor(sub), join(repo, '.claude', 'neighbors'))
})

test('ensureDirs / ensureInbox', () => {
  ensureDirs()
  for (const p of ['broadcast/.tmp', 'status', '.self', '.cursors']) assert.ok(existsSync(join(neighborsDir(), p)), p)
  ensureInbox('amber-fox')
  for (const p of ['tmp', 'new', 'cur']) assert.ok(existsSync(join(neighborsDir(), 'inbox', 'amber-fox', p)), p)
})

test('路径正确', () => {
  const b = neighborsDir()
  assert.equal(broadcastDir(), join(b, 'broadcast'))
  assert.equal(broadcastTmpDir(), join(b, 'broadcast', '.tmp'))
  assert.equal(inboxNew('a'), join(b, 'inbox', 'a', 'new'))
  assert.equal(inboxCur('a'), join(b, 'inbox', 'a', 'cur'))
  assert.equal(inboxTmp('a'), join(b, 'inbox', 'a', 'tmp'))
  assert.equal(statusFile('a'), join(b, 'status', 'a.json'))
  assert.equal(selfFile('s'), join(b, '.self', 's.json'))
  assert.equal(cursorFile('s'), join(b, '.cursors', 's.json'))
})
```

- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3: 实现** `scripts/lib/paths.mjs`

```javascript
import { mkdirSync, existsSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { execFileSync } from 'node:child_process'

function envStartDir() {
  return process.env.NEIGHBORS_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd()
}
function gitRoot(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
  } catch { return null }
}
function firstClaudeAlong(root, end) {
  const rel = relative(root, end)
  if (rel.startsWith('..')) return null
  let dir = root
  const chain = [root]
  if (rel) for (const p of rel.split(sep)) { dir = join(dir, p); chain.push(dir) }
  for (const d of chain) if (existsSync(join(d, '.claude'))) return d
  return null
}
// git repo：从 gitRoot 向 startDir 找首个含 .claude 的目录（无则 gitRoot）；非 git：startDir。
export function neighborsDirFor(startDir) {
  const root = gitRoot(startDir)
  if (root) return join(firstClaudeAlong(root, startDir) || root, '.claude', 'neighbors')
  return join(startDir, '.claude', 'neighbors')
}

const _cache = new Map()
export function neighborsDir() {
  if (process.env.NEIGHBORS_DIR) return process.env.NEIGHBORS_DIR
  const key = envStartDir()
  if (!_cache.has(key)) _cache.set(key, neighborsDirFor(key))
  return _cache.get(key)
}

export function broadcastDir() { return join(neighborsDir(), 'broadcast') }
export function broadcastTmpDir() { return join(broadcastDir(), '.tmp') }
export function inboxDir(alias) { return join(neighborsDir(), 'inbox', alias) }
export function inboxNew(alias) { return join(inboxDir(alias), 'new') }
export function inboxCur(alias) { return join(inboxDir(alias), 'cur') }
export function inboxTmp(alias) { return join(inboxDir(alias), 'tmp') }
export function statusFile(alias) { return join(neighborsDir(), 'status', `${alias}.json`) }
export function selfFile(sid) { return join(neighborsDir(), '.self', `${sid}.json`) }
export function cursorFile(sid) { return join(neighborsDir(), '.cursors', `${sid}.json`) }

export function ensureDirs() {
  for (const p of [broadcastTmpDir(), join(neighborsDir(), 'status'),
    join(neighborsDir(), '.self'), join(neighborsDir(), '.cursors')]) {
    mkdirSync(p, { recursive: true })
  }
}
export function ensureInbox(alias) {
  for (const p of [inboxTmp(alias), inboxNew(alias), inboxCur(alias)]) mkdirSync(p, { recursive: true })
}
```

- [ ] **Step 4:** Run → PASS（5）
- [ ] **Step 5:** Commit `git add -A && git commit -m "feat: 路径解析含 git 锚定 (lib/paths)"`

---

### Task 4: store.mjs

- [ ] **Step 1: 测试** `tests/store.test.mjs`

```javascript
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, ensureInbox, broadcastDir, broadcastTmpDir, inboxNew, inboxCur, inboxTmp } from '../scripts/lib/paths.mjs'
import { writeMessage, listMessages, moveMessage, atomicWriteJson, readJson, maxId } from '../scripts/lib/store.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})

test('writeMessage 原子写 + listMessages 按 id 升序', () => {
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01B', body: 'two' })
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01A', body: 'one' })
  assert.deepEqual(listMessages(broadcastDir()).map((m) => m.id), ['01A', '01B'])
  assert.ok(existsSync(join(broadcastDir(), '01A.json')))
})
test('listMessages 目录不存在返回 []', () => assert.deepEqual(listMessages(join(broadcastDir(), 'no')), []))
test('大 body 完整写回（无行长上限）', () => {
  const big = 'x'.repeat(20000)
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01A', body: big })
  assert.equal(listMessages(broadcastDir())[0].body, big)
})
test('moveMessage new→cur，重复返回 false', () => {
  ensureInbox('a')
  writeMessage(inboxNew('a'), inboxTmp('a'), { id: '01A', body: 'hi' })
  assert.equal(moveMessage(inboxNew('a'), inboxCur('a'), '01A'), true)
  assert.equal(listMessages(inboxNew('a')).length, 0)
  assert.equal(listMessages(inboxCur('a')).length, 1)
  assert.equal(moveMessage(inboxNew('a'), inboxCur('a'), '01A'), false)
})
test('atomicWriteJson/readJson 往返；缺/坏返回 null', () => {
  const f = join(broadcastDir(), 'x.json')
  atomicWriteJson(f, { hello: 'world' })
  assert.deepEqual(readJson(f), { hello: 'world' })
  assert.equal(readJson(join(broadcastDir(), 'none.json')), null)
})
test('maxId 取最大文件名 ULID', () => {
  for (const id of ['01A', '01C', '01B']) writeMessage(broadcastDir(), broadcastTmpDir(), { id, body: '' })
  assert.equal(maxId(broadcastDir()), '01C')
  assert.equal(maxId(join(broadcastDir(), 'empty')), null)
})
```

- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3: 实现** `scripts/lib/store.mjs`

```javascript
import { writeFileSync, renameSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export function writeMessage(dir, tmpDir, obj) {
  const name = `${obj.id}.json`
  const tmp = join(tmpDir, name)
  writeFileSync(tmp, JSON.stringify(obj))
  renameSync(tmp, join(dir, name))
}
export function listMessages(dir) {
  let names
  try { names = readdirSync(dir) } catch { return [] }
  const out = []
  for (const n of names.filter((x) => x.endsWith('.json')).sort()) {
    try { out.push(JSON.parse(readFileSync(join(dir, n), 'utf8'))) } catch { /* 跳过坏文件 */ }
  }
  return out
}
export function moveMessage(fromDir, toDir, id) {
  const name = `${id}.json`
  try { renameSync(join(fromDir, name), join(toDir, name)); return true } catch { return false }
}
export function atomicWriteJson(file, obj) {
  const tmp = `${file}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify(obj))
  renameSync(tmp, file)
}
export function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}
export function maxId(dir) {
  let names
  try { names = readdirSync(dir) } catch { return null }
  let m = null
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    const id = n.slice(0, -5)
    if (m === null || id > m) m = id
  }
  return m
}
```

- [ ] **Step 4:** Run → PASS（6）
- [ ] **Step 5:** Commit `git add -A && git commit -m "feat: file-per-message 存储 (lib/store)"`

---

### Task 5: cursor.mjs

- [ ] **Step 1: 测试** `tests/cursor.test.mjs`

```javascript
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs } from '../scripts/lib/paths.mjs'
import { readCursor, writeCursor } from '../scripts/lib/cursor.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
test('未初始化 {broadcast:null}', () => assert.deepEqual(readCursor('s1'), { broadcast: null }))
test('写读往返', () => { writeCursor('s1', { broadcast: '01A' }); assert.deepEqual(readCursor('s1'), { broadcast: '01A' }) })
test('按 sid 隔离', () => { writeCursor('s1', { broadcast: '01A' }); assert.deepEqual(readCursor('s2'), { broadcast: null }) })
```

- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3: 实现** `scripts/lib/cursor.mjs`

```javascript
import { cursorFile } from './paths.mjs'
import { atomicWriteJson, readJson } from './store.mjs'
export function readCursor(sid) {
  const c = readJson(cursorFile(sid))
  return { broadcast: c?.broadcast ?? null }
}
export function writeCursor(sid, cursor) {
  atomicWriteJson(cursorFile(sid), { broadcast: cursor.broadcast ?? null })
}
```

- [ ] **Step 4:** Run → PASS（3）
- [ ] **Step 5:** Commit `git add -A && git commit -m "feat: 广播游标 (lib/cursor)"`

---

### Task 6: aliases.mjs + identity.mjs

- [ ] **Step 1: 测试** `tests/identity.test.mjs`

```javascript
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs } from '../scripts/lib/paths.mjs'
import { generateAlias, writeSelf, readSelf, aliasForSession } from '../scripts/lib/identity.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
test('generateAlias 形如 形容词-动物 且避开已用', () => {
  const a = generateAlias([])
  assert.match(a, /^[a-z]+-[a-z]+(-\d+)?$/)
  assert.notEqual(generateAlias([a]), a)
})
test('self 往返', () => {
  writeSelf('s1', 'amber-fox')
  assert.equal(readSelf('s1').alias, 'amber-fox')
  assert.equal(aliasForSession('s1'), 'amber-fox')
  assert.equal(aliasForSession('nope'), null)
})
```

- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3: 实现** `scripts/lib/aliases.mjs`

```javascript
export const ADJECTIVES = ['amber', 'jade', 'crimson', 'azure', 'silver', 'golden', 'violet', 'coral', 'ivory', 'cobalt', 'olive', 'scarlet', 'teal', 'maroon', 'indigo', 'hazel']
export const ANIMALS = ['fox', 'owl', 'wolf', 'hawk', 'lynx', 'otter', 'raven', 'bear', 'heron', 'puma', 'crane', 'mole', 'finch', 'stoat', 'ibis', 'vole']
```

- [ ] **Step 4: 实现** `scripts/lib/identity.mjs`

```javascript
import { randomInt } from 'node:crypto'
import { selfFile } from './paths.mjs'
import { atomicWriteJson, readJson } from './store.mjs'
import { ADJECTIVES, ANIMALS } from './aliases.mjs'

export function generateAlias(existing) {
  const used = new Set(existing)
  for (let i = 0; i < 64; i++) {
    const base = `${ADJECTIVES[randomInt(ADJECTIVES.length)]}-${ANIMALS[randomInt(ANIMALS.length)]}`
    if (!used.has(base)) return base
    for (let n = 2; n < 100; n++) { const c = `${base}-${n}`; if (!used.has(c)) return c }
  }
  return `${ADJECTIVES[0]}-${ANIMALS[randomInt(ANIMALS.length)]}-${randomInt(100000)}`
}
export function writeSelf(sid, alias) {
  atomicWriteJson(selfFile(sid), { alias, session_id: sid, ts: new Date().toISOString() })
}
export function readSelf(sid) { return readJson(selfFile(sid)) }
export function aliasForSession(sid) { return readSelf(sid)?.alias ?? null }
```

- [ ] **Step 5:** Run → PASS（2）
- [ ] **Step 6:** Commit `git add -A && git commit -m "feat: 别名与身份 (lib/identity)"`

---

### Task 7: sessions.mjs（进程注册表发现）+ 测试 helper

- [ ] **Step 1: 写测试 helper** `tests/helpers.mjs`

```javascript
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeSelf } from '../scripts/lib/identity.mjs'
import { claudeConfigDir } from '../scripts/lib/sessions.mjs'

let seq = 0
// 模拟一个活跃同作用域会话：写 .self（sid→alias）+ 在 PID 注册表写一条 alive 记录（pid=本进程）。
export function registerActive(alias, sid, cwd = process.env.NEIGHBORS_PROJECT_DIR) {
  writeSelf(sid, alias)
  const sdir = join(claudeConfigDir(), 'sessions')
  mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, `mock-${process.pid}-${seq++}.json`), JSON.stringify({ pid: process.pid, sessionId: sid, cwd }))
}
// 写一条指定 pid（可为死 pid）的注册表记录，用于验活测试。
export function registerRaw(sid, cwd, pid) {
  const sdir = join(claudeConfigDir(), 'sessions')
  mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, `mock-${pid}-${seq++}.json`), JSON.stringify({ pid, sessionId: sid, cwd }))
}
```

- [ ] **Step 2: 写失败测试** `tests/sessions.test.mjs`

```javascript
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs } from '../scripts/lib/paths.mjs'
import { writeSelf } from '../scripts/lib/identity.mjs'
import { activeSessions, onlineAliases } from '../scripts/lib/sessions.mjs'
import { registerActive, registerRaw } from './helpers.mjs'

let proj
beforeEach(() => {
  proj = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.NEIGHBORS_PROJECT_DIR = proj
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})

test('onlineAliases 只返回 活跃+同作用域+有.self 的别名', () => {
  registerActive('jade-owl', 'sidJade')                              // ✅
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'other-')))
  registerActive('crimson-bear', 'sidOther', other)                  // ❌ 不同作用域
  writeSelf('sidDead', 'dead-fox'); registerRaw('sidDead', proj, 2147483646) // ❌ 死 pid
  registerRaw('sidNoSelf', proj, process.pid)                        // ❌ 无 .self
  assert.deepEqual(onlineAliases().map((o) => o.alias).sort(), ['jade-owl'])
})

test('注册表目录不存在 → 空', () => {
  process.env.CLAUDE_CONFIG_DIR = join(proj, 'nonexistent')
  assert.deepEqual(activeSessions(), [])
  assert.deepEqual(onlineAliases(), [])
})
```

- [ ] **Step 3:** Run → FAIL
- [ ] **Step 4: 实现** `scripts/lib/sessions.mjs`

```javascript
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { neighborsDir, neighborsDirFor, selfFile } from './paths.mjs'
import { readJson } from './store.mjs'

export function claudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
}
function isAlive(pid) {
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } // EPERM=存活但非本用户
}
// 读 ~/.claude/sessions/*.json，pid 验活。
export function activeSessions() {
  const dir = join(claudeConfigDir(), 'sessions')
  let names
  try { names = readdirSync(dir) } catch { return [] }
  const out = []
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    let rec
    try { rec = JSON.parse(readFileSync(join(dir, n), 'utf8')) } catch { continue }
    if (!rec || !rec.sessionId || typeof rec.pid !== 'number') continue
    if (!isAlive(rec.pid)) continue
    out.push({ pid: rec.pid, sessionId: rec.sessionId, cwd: rec.cwd })
  }
  return out
}
// 活跃 + 同作用域（neighborsDirFor(cwd)==ours）+ 有 .self 映射 → 别名。
export function onlineAliases() {
  const ours = neighborsDir()
  const out = []
  for (const s of activeSessions()) {
    if (!s.cwd) continue
    let nd
    try { nd = neighborsDirFor(s.cwd) } catch { continue }
    if (nd !== ours) continue
    const self = readJson(selfFile(s.sessionId))
    if (self?.alias) out.push({ alias: self.alias, sid: s.sessionId, joinedAt: self.ts })
  }
  return out
}
```

- [ ] **Step 5:** Run → PASS（2）
- [ ] **Step 6:** Commit `git add -A && git commit -m "feat: 进程注册表活跃发现 (lib/sessions)"`

---

### Task 8: status.mjs

- [ ] **Step 1: 测试** `tests/status.test.mjs`

```javascript
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs } from '../scripts/lib/paths.mjs'
import { setStatus, getStatus, listWithStatus } from '../scripts/lib/status.mjs'
import { registerActive } from './helpers.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
test('set/get 覆盖', () => {
  setStatus('amber-fox', '实现登录'); assert.equal(getStatus('amber-fox').text, '实现登录')
  setStatus('amber-fox', '改为审查'); assert.equal(getStatus('amber-fox').text, '改为审查')
})
test('get 不存在 null', () => assert.equal(getStatus('nobody'), null))
test('listWithStatus 联表活跃邻居与状态', () => {
  registerActive('amber-fox', 's1'); registerActive('jade-owl', 's2')
  setStatus('amber-fox', '正在写测试')
  const list = listWithStatus()
  assert.equal(list.find((x) => x.alias === 'amber-fox').text, '正在写测试')
  assert.equal(list.find((x) => x.alias === 'jade-owl').text, null)
})
```

- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3: 实现** `scripts/lib/status.mjs`

```javascript
import { statusFile } from './paths.mjs'
import { atomicWriteJson, readJson } from './store.mjs'
import { onlineAliases } from './sessions.mjs'

export function setStatus(alias, text) {
  atomicWriteJson(statusFile(alias), { alias, text, ts: new Date().toISOString() })
}
export function getStatus(alias) { return readJson(statusFile(alias)) }
export function listWithStatus() {
  return onlineAliases().map((o) => {
    const s = getStatus(o.alias)
    return { alias: o.alias, joinedAt: o.joinedAt, text: s?.text ?? null, statusTs: s?.ts ?? null }
  })
}
```

- [ ] **Step 4:** Run → PASS（3）
- [ ] **Step 5:** Commit `git add -A && git commit -m "feat: 会话状态简述 (lib/status)"`

---

### Task 9: deliver.mjs

- [ ] **Step 1: 测试** `tests/deliver.test.mjs`

```javascript
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, ensureInbox, broadcastDir, broadcastTmpDir, inboxNew, inboxCur, inboxTmp } from '../scripts/lib/paths.mjs'
import { writeMessage, listMessages } from '../scripts/lib/store.mjs'
import { collectUnread, formatMessages } from '../scripts/lib/deliver.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs(); ensureInbox('amber-fox')
})
const msg = (id, from, to, body) => ({ id, ts: 't', from, to, body, reply_to: null })

test('取广播 id>游标 他人 + 私信 new 全部，排除自己', () => {
  writeMessage(broadcastDir(), broadcastTmpDir(), msg('01A', 'jade-owl', 'broadcast', 'hi'))
  writeMessage(broadcastDir(), broadcastTmpDir(), msg('01B', 'amber-fox', 'broadcast', '自己'))
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), msg('01C', 'jade-owl', 'amber-fox', '私信'))
  assert.deepEqual(collectUnread('s1', 'amber-fox').messages.map((m) => m.id).sort(), ['01A', '01C'])
})
test('commit 推进游标 + new→cur，二次为空（幂等）', () => {
  writeMessage(broadcastDir(), broadcastTmpDir(), msg('01A', 'jade-owl', 'broadcast', 'hi'))
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), msg('01C', 'jade-owl', 'amber-fox', '私信'))
  const r = collectUnread('s1', 'amber-fox'); r.commit()
  assert.equal(listMessages(inboxNew('amber-fox')).length, 0)
  assert.equal(listMessages(inboxCur('amber-fox')).length, 1)
  assert.equal(collectUnread('s1', 'amber-fox').messages.length, 0)
})
test('formatMessages 含来源与自律提醒', () => {
  const t = formatMessages([msg('01A', 'jade-owl', 'broadcast', 'hello')])
  assert.match(t, /jade-owl/); assert.match(t, /hello/); assert.match(t, /不要为了回复/)
})
```

- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3: 实现** `scripts/lib/deliver.mjs`

```javascript
import { broadcastDir, inboxNew, inboxCur } from './paths.mjs'
import { listMessages, moveMessage } from './store.mjs'
import { readCursor, writeCursor } from './cursor.mjs'

const REMINDER = '（仅在消息确实需要你行动或回应时才处理/回复；无需处理则继续手头工作，不要为了回复而回复。）'

export function collectUnread(sid, alias) {
  const cur = readCursor(sid)
  const bMsgs = []
  let maxB = cur.broadcast
  for (const m of listMessages(broadcastDir())) {
    if (!m.id) continue
    if (maxB === null || m.id > maxB) maxB = m.id
    if ((cur.broadcast === null || m.id > cur.broadcast) && m.from !== alias) bMsgs.push(m)
  }
  const iMsgs = []
  const inboxIds = []
  for (const m of listMessages(inboxNew(alias))) {
    if (!m.id || m.from === alias) continue
    iMsgs.push(m); inboxIds.push(m.id)
  }
  const messages = [...bMsgs, ...iMsgs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  function commit() {
    const persisted = readCursor(sid).broadcast
    const broadcast = (persisted === null || (maxB !== null && maxB > persisted)) ? maxB : persisted
    writeCursor(sid, { broadcast })
    for (const id of inboxIds) moveMessage(inboxNew(alias), inboxCur(alias), id)
  }
  return { messages, commit }
}
export function formatMessages(messages) {
  const lines = messages.map((m) => `[${m.from}→${m.to === 'broadcast' ? '广播' : '你'}] ${m.body}`)
  return `📨 来自邻居的新消息：\n${lines.join('\n')}\n${REMINDER}`
}
```

- [ ] **Step 4:** Run → PASS（3）
- [ ] **Step 5:** Commit `git add -A && git commit -m "feat: 未读收集 广播游标+私信maildir (lib/deliver)"`

---

## Phase 2：钩子脚本

### Task 10: stdin.mjs + on-session-start.mjs

- [ ] **Step 1: 实现** `scripts/lib/stdin.mjs`

```javascript
export function readStdin() {
  return new Promise((resolve) => {
    let data = ''
    process.stdin.on('data', (c) => { data += c })
    process.stdin.on('end', () => resolve(data))
  })
}
```

- [ ] **Step 2: 测试** `tests/hook-session-start.test.mjs`

```javascript
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

let dir, cfg
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  cfg = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
})
function runHook(script, input) {
  return execFileSync('node', [join(process.cwd(), 'scripts', script)], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, CLAUDE_CONFIG_DIR: cfg, NEIGHBORS_DIR: '' },
    encoding: 'utf8',
  })
}
test('登记身份并注入', () => {
  const p = JSON.parse(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' }))
  assert.equal(p.hookSpecificOutput.hookEventName, 'SessionStart')
  const alias = p.hookSpecificOutput.additionalContext.match(/你是邻居 \*\*(.+?)\*\*/)[1]
  assert.ok(existsSync(join(dir, '.claude/neighbors/.self/sidA.json')))
  assert.ok(existsSync(join(dir, `.claude/neighbors/inbox/${alias}/new`)))
  assert.ok(existsSync(join(dir, '.claude/neighbors/.cursors/sidA.json')))
})
test('重入复用别名', () => {
  const a1 = JSON.parse(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' })).hookSpecificOutput.additionalContext.match(/你是邻居 \*\*(.+?)\*\*/)[1]
  const a2 = JSON.parse(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'resume' })).hookSpecificOutput.additionalContext.match(/你是邻居 \*\*(.+?)\*\*/)[1]
  assert.equal(a1, a2)
})
```

> 注：`NEIGHBORS_DIR: ''` 传空字符串使钩子内 `process.env.NEIGHBORS_DIR` 为假值，强制走 git/startDir 解析（空串在 `if (process.env.NEIGHBORS_DIR)` 判为 false）。

- [ ] **Step 3:** Run → FAIL
- [ ] **Step 4: 实现** `scripts/on-session-start.mjs`

```javascript
import { ensureDirs, ensureInbox, broadcastDir } from './lib/paths.mjs'
import { maxId } from './lib/store.mjs'
import { readCursor, writeCursor } from './lib/cursor.mjs'
import { generateAlias, writeSelf, readSelf } from './lib/identity.mjs'
import { onlineAliases } from './lib/sessions.mjs'
import { setStatus } from './lib/status.mjs'
import { readStdin } from './lib/stdin.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)

ensureDirs()
let alias = readSelf(sid)?.alias
if (!alias) {
  alias = generateAlias(onlineAliases().map((o) => o.alias))
  writeSelf(sid, alias)
  ensureInbox(alias)
  setStatus(alias, '（尚未设置任务简述）')
  writeCursor(sid, { broadcast: maxId(broadcastDir()) })
} else {
  ensureInbox(alias)
  writeCursor(sid, readCursor(sid)) // 保留既有游标
}

const ctx = `你是邻居 **${alias}**（同项目跨会话消息）。可用 MCP 工具：` +
  `\`neighbors_list\` 查看在线邻居及其当前任务；` +
  `\`neighbors_send\` 发送消息（\`to\` 填 "broadcast" 或某邻居别名，\`from\` 必须填 "${alias}"）；` +
  `\`neighbors_status\` 更新你正在做什么。收到的邻居消息会在你工作过程中自动注入。` +
  `注意：仅在消息确实需要你行动或回应时才回复；无需处理的消息不要回信，以免无意义往返。`

process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx } }))
```

- [ ] **Step 5:** Run → PASS（2）
- [ ] **Step 6:** Commit `git add -A && git commit -m "feat: SessionStart 钩子"`

---

### Task 11: on-post-tool-use.mjs

- [ ] **Step 1: 测试** `tests/hook-post-tool-use.test.mjs`

```javascript
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { ensureDirs, ensureInbox, inboxNew, inboxTmp } from '../scripts/lib/paths.mjs'
import { writeMessage } from '../scripts/lib/store.mjs'
import { writeSelf } from '../scripts/lib/identity.mjs'
import { writeCursor } from '../scripts/lib/cursor.mjs'

let dir
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir; delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
function runHook(input) {
  return execFileSync('node', [join(process.cwd(), 'scripts/on-post-tool-use.mjs')], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, NEIGHBORS_DIR: '' },
    encoding: 'utf8',
  })
}
test('有未读私信注入', () => {
  writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01A', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '请审查', reply_to: null })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }))
  assert.equal(p.hookSpecificOutput.hookEventName, 'PostToolUse')
  assert.match(p.hookSpecificOutput.additionalContext, /请审查/)
})
test('无未读无输出', () => {
  writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  assert.equal(runHook({ session_id: 'sidA', tool_name: 'Read' }).trim(), '')
})
test('未注册静默退出', () => assert.equal(runHook({ session_id: 'unknown', tool_name: 'Read' }).trim(), ''))
```

- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3: 实现** `scripts/on-post-tool-use.mjs`

```javascript
import { aliasForSession } from './lib/identity.mjs'
import { collectUnread, formatMessages } from './lib/deliver.mjs'
import { readStdin } from './lib/stdin.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)
const alias = aliasForSession(sid)
if (!alias) process.exit(0)
const { messages, commit } = collectUnread(sid, alias)
if (messages.length === 0) process.exit(0)
commit()
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: formatMessages(messages) } }))
```

- [ ] **Step 4:** Run → PASS（3）
- [ ] **Step 5:** Commit `git add -A && git commit -m "feat: PostToolUse 钩子"`

---

### Task 12: on-stop.mjs

- [ ] **Step 1: 测试** `tests/hook-stop.test.mjs`

```javascript
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { ensureDirs, ensureInbox, inboxNew, inboxTmp } from '../scripts/lib/paths.mjs'
import { writeMessage } from '../scripts/lib/store.mjs'
import { writeSelf } from '../scripts/lib/identity.mjs'
import { writeCursor } from '../scripts/lib/cursor.mjs'

let dir
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir; delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
function runHook(input) {
  return execFileSync('node', [join(process.cwd(), 'scripts/on-stop.mjs')], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, NEIGHBORS_DIR: '' },
    encoding: 'utf8',
  })
}
function seed() {
  writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01A', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '有问题', reply_to: null })
}
test('有未读 decision:block 含提醒', () => {
  seed()
  const p = JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }))
  assert.equal(p.decision, 'block'); assert.match(p.reason, /有问题/); assert.match(p.reason, /不要为了回复/)
})
test('无未读放行', () => {
  writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  assert.equal(runHook({ session_id: 'sidA', stop_hook_active: false }).trim(), '')
})
test('stop_hook_active 为真仍 block', () => {
  seed(); assert.equal(JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: true })).decision, 'block')
})
```

- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3: 实现** `scripts/on-stop.mjs`

```javascript
import { aliasForSession } from './lib/identity.mjs'
import { collectUnread, formatMessages } from './lib/deliver.mjs'
import { readStdin } from './lib/stdin.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)
const alias = aliasForSession(sid)
if (!alias) process.exit(0)

// 以"是否存在他人未读"为唯一续跑判据，忽略 stop_hook_active 作为上限（spec §5.3）。
const { messages, commit } = collectUnread(sid, alias)
if (messages.length === 0) process.exit(0)
commit()
const reason = `${formatMessages(messages)}\n` +
  '以上邻居消息需要你关注；若确实需要行动或回应则处理，若无需回应则可直接结束，不要为了回复而回复。'
process.stdout.write(JSON.stringify({ decision: 'block', reason }))
```

- [ ] **Step 4:** Run → PASS（3）
- [ ] **Step 5:** Commit `git add -A && git commit -m "feat: Stop 钩子 有未读则 block 续跑"`

---

## Phase 3：MCP 服务器

### Task 13: neighbors-server.mjs

- [ ] **Step 1: 测试** `tests/mcp-server.test.mjs`

```javascript
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, broadcastDir, inboxNew } from '../scripts/lib/paths.mjs'
import { listMessages } from '../scripts/lib/store.mjs'
import { handlers } from '../mcp/neighbors-server.mjs'
import { registerActive } from './helpers.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
test('send 广播写文件', async () => {
  assert.match(await handlers.neighbors_send({ from: 'amber-fox', to: 'broadcast', body: 'hi' }), /已发送/)
  const rows = listMessages(broadcastDir())
  assert.equal(rows.length, 1); assert.equal(rows[0].body, 'hi'); assert.ok(rows[0].id)
})
test('send 点对点校验在线并写 inbox/new', async () => {
  registerActive('jade-owl', 's2')
  await handlers.neighbors_send({ from: 'amber-fox', to: 'jade-owl', body: '私信' })
  assert.equal(listMessages(inboxNew('jade-owl'))[0].body, '私信')
})
test('send 目标不在线报错', async () => {
  await assert.rejects(() => handlers.neighbors_send({ from: 'amber-fox', to: 'ghost', body: 'x' }), /不在线|不存在/)
})
test('send 缺 from 报错', async () => {
  await assert.rejects(() => handlers.neighbors_send({ to: 'broadcast', body: 'x' }), /from/)
})
test('status 更新后 list 呈现', async () => {
  registerActive('amber-fox', 's1')
  await handlers.neighbors_status({ from: 'amber-fox', text: '正在写测试' })
  const t = await handlers.neighbors_list({})
  assert.match(t, /amber-fox/); assert.match(t, /正在写测试/)
})
```

- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3: 实现** `mcp/neighbors-server.mjs`

```javascript
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'
import { ensureDirs, ensureInbox, broadcastDir, broadcastTmpDir, inboxNew, inboxTmp, inboxCur } from '../scripts/lib/paths.mjs'
import { writeMessage, listMessages } from '../scripts/lib/store.mjs'
import { onlineAliases } from '../scripts/lib/sessions.mjs'
import { setStatus, listWithStatus } from '../scripts/lib/status.mjs'
import { ulid } from '../scripts/lib/ulid.mjs'

export const handlers = {
  async neighbors_send({ from, to, body, reply_to = null }) {
    ensureDirs()
    if (!from) throw new Error('缺少 from：请填入你在 SessionStart 收到的本会话别名。')
    if (!to) throw new Error('缺少 to：填 "broadcast" 或某邻居别名。')
    const row = { id: ulid(), ts: new Date().toISOString(), from, to, body: body ?? '', reply_to }
    if (to === 'broadcast') { writeMessage(broadcastDir(), broadcastTmpDir(), row); return `已发送广播（id=${row.id}）。` }
    if (!onlineAliases().some((o) => o.alias === to)) throw new Error(`目标邻居 "${to}" 不在线或不存在；先用 neighbors_list 查看。`)
    ensureInbox(to)
    writeMessage(inboxNew(to), inboxTmp(to), row)
    return `已发送给 ${to}（id=${row.id}）。`
  },
  async neighbors_list() {
    ensureDirs()
    const list = listWithStatus()
    if (list.length === 0) return '当前没有其他在线邻居。'
    return list.map((x) => `- ${x.alias}：${x.text ?? '（无任务简述）'}`).join('\n')
  },
  async neighbors_status({ from, text }) {
    ensureDirs()
    if (!from) throw new Error('缺少 from：请填入本会话别名。')
    setStatus(from, text ?? '')
    return `已更新 ${from} 的任务简述。`
  },
  async neighbors_read({ as = null, channel = 'all', limit = 20 }) {
    ensureDirs()
    const out = []
    if (channel === 'all' || channel === 'broadcast') out.push(...listMessages(broadcastDir()))
    if ((channel === 'all' || channel === 'inbox') && as) { ensureInbox(as); out.push(...listMessages(inboxNew(as)), ...listMessages(inboxCur(as))) }
    out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const recent = out.slice(-limit)
    if (recent.length === 0) return '没有消息。'
    return recent.map((m) => `[${m.from}→${m.to === 'broadcast' ? '广播' : m.to}] ${m.body}`).join('\n')
  },
}

function isMain() {
  if (!process.argv[1]) return false
  try { return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]) } catch { return false }
}
// SDK 固定 1.29.0：registerTool(name, {description, inputSchema:<ZodRawShape>}, handler)。若该版本仅 server.tool，则改用 server.tool(name, description, <ZodRawShape>, handler)。
if (isMain()) {
  const server = new McpServer({ name: 'neighbors', version: '0.1.0' })
  server.registerTool('neighbors_send',
    { description: '向邻居发送消息。to 填 "broadcast"（广播）或某邻居别名（点对点）；from 必须填你的本会话别名。',
      inputSchema: { from: z.string(), to: z.string(), body: z.string(), reply_to: z.string().nullable().optional() } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.neighbors_send(a) }] }))
  server.registerTool('neighbors_list',
    { description: '列出当前在线的其他邻居及其正在做什么。', inputSchema: {} },
    async () => ({ content: [{ type: 'text', text: await handlers.neighbors_list({}) }] }))
  server.registerTool('neighbors_status',
    { description: '更新你当前正在做什么的简述，供其他邻居查看。from 必须填你的本会话别名。',
      inputSchema: { from: z.string(), text: z.string() } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.neighbors_status(a) }] }))
  server.registerTool('neighbors_read',
    { description: '手动查看广播或你自己信箱的最近消息（不影响自动投递）。as 填你的别名以读取私信。',
      inputSchema: { as: z.string().optional(), channel: z.enum(['all', 'broadcast', 'inbox']).optional(), limit: z.number().optional() } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.neighbors_read(a) }] }))
  await server.connect(new StdioServerTransport())
}
```

- [ ] **Step 4: 验证 SDK API**

Run: `node -e "import('@modelcontextprotocol/sdk/server/mcp.js').then(m=>{const s=new m.McpServer({name:'t',version:'0'});console.log('registerTool:', typeof s.registerTool, 'tool:', typeof s.tool)})"`
Expected: `registerTool: function ...`。若仅 `tool` 为 function，则改用 `server.tool(name, description, {shape}, handler)`。

- [ ] **Step 5:** Run `node -e "import('zod').then(()=>console.log('zod ok'))"` → `zod ok`
- [ ] **Step 6:** Run `node --test "tests/mcp-server.test.mjs"` → PASS（5）
- [ ] **Step 7:** Commit `git add -A && git commit -m "feat: neighbors MCP 服务器"`

---

## Phase 4：打包

### Task 14: 清单与声明文件

- [ ] **Step 1:** `.claude-plugin/plugin.json`

```json
{ "name": "neighbors", "version": "0.1.0", "description": "同项目跨会话消息：广播与点对点，事件驱动自主投递。" }
```

- [ ] **Step 2:** `hooks/hooks.json`（三钩子）

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "node \"${CLAUDE_PLUGIN_ROOT}/scripts/on-session-start.mjs\"" }] }],
    "PostToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "node \"${CLAUDE_PLUGIN_ROOT}/scripts/on-post-tool-use.mjs\"" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "node \"${CLAUDE_PLUGIN_ROOT}/scripts/on-stop.mjs\"" }] }]
  }
}
```

- [ ] **Step 3:** `.mcp.json`

```json
{ "mcpServers": { "neighbors": { "command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/mcp/neighbors-server.mjs"], "env": { "NEIGHBORS_PROJECT_DIR": "${CLAUDE_PROJECT_DIR}" } } } }
```

- [ ] **Step 4:** `.claude-plugin/marketplace.json`

```json
{ "name": "neighbors-marketplace", "owner": { "name": "xp" }, "plugins": [ { "name": "neighbors", "source": "./", "description": "同项目跨会话消息插件", "version": "0.1.0" } ] }
```

- [ ] **Step 5:** 校验 JSON：`for f in .claude-plugin/plugin.json .claude-plugin/marketplace.json hooks/hooks.json .mcp.json; do node -e "JSON.parse(require('fs').readFileSync('$f','utf8'));console.log('$f ok')"; done` → 四行 ok
- [ ] **Step 6:** Commit `git add -A && git commit -m "feat: 清单/三钩子/MCP/marketplace 声明"`

---

### Task 15: README

- [ ] **Step 1:** `README.md`

```markdown
# neighbors

让同一 neighbors 作用域内的多个 Claude Code 会话互相发消息（广播 + 点对点），并在会话进行中自主投递。

## 安装
\`\`\`
/plugin marketplace add <本仓库 URL 或本地路径>
/plugin install neighbors@neighbors-marketplace
\`\`\`
启用后在插件目录 `npm install`（安装 MCP 依赖），或预装好 `node_modules`。

## 用法
- 每会话启动自动获别名（如 `amber-fox`）。
- `neighbors_list` 看在线邻居及任务；`neighbors_send` 发消息（`to`=`"broadcast"` 或别名）；`neighbors_status` 更新你在做什么。
- 收到的消息会在工作过程中自动注入；有未读时会话不会停下，直至对话平静。

## 作用域与发现
- **作用域**：在 git 仓库内，从 git 根向当前目录找到的第一个 `.claude` 即锚点（同 repo 子目录/worktree 共享）；非 git 仓库用项目目录。两个会话"互为邻居"当且仅当解析出的 neighbors 目录相同。
- **在线发现**：读取 `~/.claude/sessions/<pid>.json` 进程注册表（pid 验活）。该文件为 Claude Code 内部、未文档化、随版本可能变化；本插件不追求强跨版本兼容，平台升级后若发现失效请更新插件。消息收发本身只依赖 `.claude/neighbors/` 文件，不受影响。

## 存储模型
`<锚>/.claude/neighbors/`：广播 `broadcast/<id>.json`；私信 maildir `inbox/<别名>/{new,cur}`；另有 `status/`、`.self/`、`.cursors/`。建议加入 `.gitignore`。

## 重要约束
- `.claude/neighbors/` 与 `~/.claude/sessions/` 须位于 Linux 原生文件系统（WSL 勿放 `/mnt/c`）。
- 自主续跑无人为上限：两个被指令驱使的会话可能持续互回（ping-pong）。可随时按 Esc 中断。
```

- [ ] **Step 2:** Commit `git add -A && git commit -m "docs: README"`

---

## Phase 5：集成与并发

### Task 16: 双会话集成测试

- [ ] **Step 1: 测试** `tests/integration-two-sessions.test.mjs`

```javascript
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, ensureInbox } from '../scripts/lib/paths.mjs'
import { writeCursor, readCursor } from '../scripts/lib/cursor.mjs'
import { collectUnread } from '../scripts/lib/deliver.mjs'
import { handlers } from '../mcp/neighbors-server.mjs'
import { registerActive } from './helpers.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
function poll(sid, alias) { const { messages, commit } = collectUnread(sid, alias); commit(); return messages.map((m) => m.body) }
function join2() {
  ensureInbox('amber-fox'); registerActive('amber-fox', 'sidA'); writeCursor('sidA', { broadcast: null })
  ensureInbox('jade-owl'); registerActive('jade-owl', 'sidB'); writeCursor('sidB', { broadcast: null })
}
test('广播/私信/回信/收敛', async () => {
  join2()
  await handlers.neighbors_send({ from: 'amber-fox', to: 'broadcast', body: '大家好' })
  assert.deepEqual(poll('sidB', 'jade-owl'), ['大家好'])
  assert.deepEqual(poll('sidA', 'amber-fox'), [])
  await handlers.neighbors_send({ from: 'amber-fox', to: 'jade-owl', body: '请审查' })
  assert.deepEqual(poll('sidB', 'jade-owl'), ['请审查'])
  await handlers.neighbors_send({ from: 'jade-owl', to: 'amber-fox', body: '已审查 OK' })
  assert.deepEqual(poll('sidA', 'amber-fox'), ['已审查 OK'])
  assert.deepEqual(poll('sidA', 'amber-fox'), [])
  assert.deepEqual(poll('sidB', 'jade-owl'), [])
})
test('resume 保留广播游标不丢积压', async () => {
  join2()
  await handlers.neighbors_send({ from: 'jade-owl', to: 'broadcast', body: 'b1' })
  await handlers.neighbors_send({ from: 'jade-owl', to: 'broadcast', body: 'b2' })
  writeCursor('sidA', readCursor('sidA'))
  assert.deepEqual(poll('sidA', 'amber-fox'), ['b1', 'b2'])
})
```

- [ ] **Step 2:** Run → PASS（2）
- [ ] **Step 3:** Commit `git add -A && git commit -m "test: 双会话集成"`

---

### Task 17: 并发写广播目录

- [ ] **Step 1: 测试** `tests/concurrency.test.mjs`

```javascript
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { ensureDirs, broadcastDir } from '../scripts/lib/paths.mjs'
import { listMessages } from '../scripts/lib/store.mjs'

let dir
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir; delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
test('5 进程各写 50 条，共 250 文件无丢失无半写', () => {
  const worker = join(dir, 'worker.mjs')
  writeFileSync(worker, `
import { writeMessage } from '${join(process.cwd(), 'scripts/lib/store.mjs')}'
import { broadcastDir, broadcastTmpDir } from '${join(process.cwd(), 'scripts/lib/paths.mjs')}'
import { ulid } from '${join(process.cwd(), 'scripts/lib/ulid.mjs')}'
const from = process.argv[2], n = Number(process.argv[3])
for (let i = 0; i < n; i++) writeMessage(broadcastDir(), broadcastTmpDir(), { id: ulid(), from, to: 'broadcast', body: 'x'.repeat(2000) })
`)
  const procs = ['p1', 'p2', 'p3', 'p4', 'p5'].map((p) => new Promise((res, rej) => {
    try { execFileSync('node', [worker, p, '50'], { env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, NEIGHBORS_DIR: '' } }); res() } catch (e) { rej(e) }
  }))
  return Promise.all(procs).then(() => {
    const rows = listMessages(broadcastDir())
    assert.equal(rows.length, 250)
    assert.equal(new Set(rows.map((r) => r.id)).size, 250)
  })
})
```

- [ ] **Step 2:** Run → PASS（1）
- [ ] **Step 3:** Commit `git add -A && git commit -m "test: 并发写广播目录"`

---

### Task 18: 全量测试与覆盖率

- [ ] **Step 1:** Run `node --test --experimental-test-coverage "tests/**/*.test.mjs"` → 全 PASS；`lib/`+`scripts/` 行覆盖 ≥ 80%。
- [ ] **Step 2:** 覆盖率不足则补：`maxId`/`moveMessage` 边界、`generateAlias` 兜底、`neighbors_read`（无 `as` 与 inbox 通道）、`activeSessions` 坏记录跳过、resume 分支。
- [ ] **Step 3:** Commit（如有）`git add -A && git commit -m "test: 补齐覆盖率 80%+"`

---

## 计划自检结论

- **Spec 覆盖**：file-per-message（Task 4）、广播游标单调（Task 5/9）、私信 maildir（Task 4/9）、git 锚定（Task 3，实测验证）、进程注册表发现（Task 7，实测验证）、三钩子（Task 10-12）、MCP 四工具（Task 13）、打包+marketplace（Task 14-15）、并发原子（Task 4/17）、resume 不丢积压（Task 10/16）、自律提醒（Task 9/10/12）、作用域+发现+WSL 约束（README Task 15）——均有对应任务。无 roster、无 SessionEnd。
- **占位符**：无 TODO/TBD；每步含完整代码。
- **签名一致性**：lib 接口在"文件结构"段锁定，后续严格引用（`neighborsDirFor`/`onlineAliases`/`activeSessions`/`collectUnread`→`{messages,commit}`/`writeMessage`/`moveMessage` 等前后一致）。
- **测试隔离**：所有用例经 `NEIGHBORS_PROJECT_DIR` + `CLAUDE_CONFIG_DIR`（及 `NEIGHBORS_DIR=''`）指向临时目录，伪造注册表用 `process.pid` 表活、大数 pid 表死，互不干扰、不触碰真实 `~/.claude`。
- **已知非阻断**：目录 GC、CLAUDE_ENV_FILE 缓存 NEIGHBORS_DIR 为 §12 延后项。
