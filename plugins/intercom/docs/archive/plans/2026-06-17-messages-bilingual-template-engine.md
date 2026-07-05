# messages.mjs 双语模板化 实施计划（阶段0：结构 + zh + en 回退）

> ⚠️ **已归档·时点快照(仅供溯源)。** 本计划把 `messages.mjs` 改造为双语（zh/en）+ vendored Eta 装配引擎 + 解构参数 + 全函数化的 agent/用户面文案单一来源。
> **现状：已实现且仍为当前——messages.mjs 双语模板引擎（`L`/`compilePair` + Eta + zh/en 回退）是当前设计。** 但文件路径已从 `common/lib/` 迁至 `plugins/intercom/lib/`，且本计划提及的 esbuild bundle / `scripts/lib` 镜像、`neighbors`/`DESC_LOCK_LIST`/`DESC_REPLY`/`READ` 等旧命名、idle-rewake/watcher-run 相关文案均已被后续演进取代。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) §3 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
> 已被取代的命名/机制：`common/lib/`→`plugins/intercom/lib/`、bundle/`scripts/lib` 镜像（改运行时依赖 C′）、`DESC_LOCK_LIST`（`lock_list` 已并入 `list`）、`DESC_REPLY`（`reply` 工具已删）、`READ`/`readBlock`（`read`→`query`）、watcher/re-arm 文案（idle-rewake 子系统已删）、`docs/superpowers/`→`docs/archive/`。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 `common/lib/messages.mjs` 改造为双语（zh/en）+ Eta 装配引擎 + 解构参数 + 全函数化，阶段0 保持 zh 行为不变、en 缺失安全回退 zh。

**Architecture:** 唯一解析器 `L({zh,en})` 取当前语言字符串（缺 en 回退 zh）；Eta 4.6.0（vendored 零依赖）经 `compilePair` 守护编译多片装配模板（缺 en 复用 zh 已编译函数，绝不 `compile(undefined)`）；`lang()` 为部署级全局 env（zh 默认）。所有文本单元按语言成对；静态导出转访问器函数；≥2 参函数转解构对象。

**Tech Stack:** Node ESM（`node>=20`）、Eta 4.6.0（vendored）、esbuild bundle、`node --test`。

**Spec:** [`docs/archive/specs/2026-06-17-messages-template-engine-design.md`](../specs/2026-06-17-messages-template-engine-design.md)

---

## 前置门控（开工前必做，非任务步骤）

1. **re-verify golden-puma「去 from」已落 main 且释锁**：`git log --oneline -5`、`lock_list`（MCP）确认 `common/lib/messages.mjs`/`send-core.mjs`/`identity.mjs`/两 server 无 golden-puma 锁、工作树无其未提交改动。未满足则等待，**不得在其未提交改动上开工**。
2. 逐文件 `lock(op="acquire", resource=<file>)` 再编辑；细粒度 `git commit -- <精确路径>`，**绝不 `git add -A`**。
3. 每完成一任务即提交；改完释锁，diff 发对应 owner 审（send/lock→golden-puma；deliver/watch/session-start→scarlet-heron）。

---

## 文件结构

| 文件 | 责任 |
|---|---|
| `common/lib/vendor/eta.mjs` | vendored Eta 4.6.0（零依赖纯 ESM，顶部 MIT 归属注释） |
| `common/lib/vendor/eta.LICENSE` / `README.md` | MIT 全文 / 版本来源（仅源树，不镜像） |
| `scripts/vendor-eta.mjs` | 可复现刷新脚本（可选） |
| `common/lib/config.mjs` | 新增 `lang()`（zh 默认/en opt-in） |
| `common/lib/messages.mjs` | 双语化：`L`/`compilePair`/`pick` + 全部文本成对 + 访问器 + 解构签名 + Eta 装配 + 框架头注释 |
| `common/lib/send-core.mjs` / `deliver.mjs` | 调用点改造 |
| `plugins/neighbors/mcp/neighbors-server.mjs` / `plugins/neighbors-channel/mcp/channel-server.mjs` | 调用点改造（含静态 `X`→`X()`、channel-server:20 特例） |
| `plugins/neighbors/scripts/{on-session-start,on-post-tool-use,watcher-run}.mjs` | 调用点改造 |
| `tests/messages-bilingual.test.mjs`（新） | `lang`/`L`/`compilePair`/双语功能 + en 结构冒烟 |
| build 产物 | `plugins/neighbors/scripts/lib/`（镜像）、两 `*.bundle.mjs` |

---

### Task 1: Vendor Eta 4.6.0

**Files:**
- Create: `common/lib/vendor/eta.mjs`、`common/lib/vendor/eta.LICENSE`、`common/lib/vendor/README.md`
- Create (可选): `scripts/vendor-eta.mjs`
- Test: `tests/messages-bilingual.test.mjs`

- [ ] **Step 1: 写失败测试（eta 冒烟：插值/循环/autoEscape 关）**

```js
// tests/messages-bilingual.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Eta } from '../common/lib/vendor/eta.mjs'

test('vendored eta: renders interpolation + loop, autoEscape off', () => {
  const eta = new Eta({ autoEscape: false })
  const fn = eta.compile('<%= it.h %>\n<% it.rows.forEach(r=>{ %>- <%= r %>\n<% }) %>')
  const out = fn.call(eta, { h: 'X & <b>', rows: ['a', 'b'] })
  assert.match(out, /X & <b>/)         // 未被 HTML 转义
  assert.match(out, /- a\n- b\n/)
})
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `node --test tests/messages-bilingual.test.mjs`
Expected: FAIL，`Cannot find module '../common/lib/vendor/eta.mjs'`

- [ ] **Step 3: vendor Eta**

```bash
# 确保 eta 已在 devDependencies(若无: npm i -D eta@4.6.0)
npm i -D eta@4.6.0
mkdir -p common/lib/vendor
cp node_modules/eta/dist/index.mjs common/lib/vendor/eta.mjs
cp node_modules/eta/LICENSE common/lib/vendor/eta.LICENSE
```

在 `common/lib/vendor/eta.mjs` **文件顶部**插入归属注释（使镜像副本也合规）：

```js
// Vendored from Eta 4.6.0 (https://github.com/eta-dev/eta) — MIT License, © eta-dev.
// DO NOT EDIT. Regenerate via scripts/vendor-eta.mjs. Full license: ./eta.LICENSE
```

创建 `common/lib/vendor/README.md`：

```markdown
# vendored

- `eta.mjs` — Eta **4.6.0** `dist/index.mjs`（零依赖纯 ESM）。来源 https://www.npmjs.com/package/eta 。
- 勿手改；升级用 `node scripts/vendor-eta.mjs`。
- LICENSE：见 `eta.LICENSE`（MIT）。注：`build/build.mjs` 只镜像 `.mjs`，故归属同时内嵌于 `eta.mjs` 顶部注释。
```

- [ ] **Step 4: 运行测试，确认通过**

Run: `node --test tests/messages-bilingual.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add tests/messages-bilingual.test.mjs common/lib/vendor/eta.mjs common/lib/vendor/eta.LICENSE common/lib/vendor/README.md
git commit -m "feat: vendor Eta 4.6.0 (zero-dep ESM) for messages assembly"
```

---

### Task 2: config `lang()`

**Files:**
- Modify: `common/lib/config.mjs`（追加导出）
- Test: `tests/messages-bilingual.test.mjs`

- [ ] **Step 1: 写失败测试**

```js
// 追加到 tests/messages-bilingual.test.mjs
import { lang } from '../common/lib/config.mjs'

test('lang(): en when option=en, else zh (default/garbage)', () => {
  const KEY = 'CLAUDE_PLUGIN_OPTION_LANG'
  const orig = process.env[KEY]
  try {
    delete process.env[KEY];            assert.equal(lang(), 'zh')
    process.env[KEY] = 'en';            assert.equal(lang(), 'en')
    process.env[KEY] = 'EN';            assert.equal(lang(), 'en')   // 大小写无关
    process.env[KEY] = 'fr';            assert.equal(lang(), 'zh')   // 非法回退 zh
  } finally { if (orig === undefined) delete process.env[KEY]; else process.env[KEY] = orig }
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `node --test tests/messages-bilingual.test.mjs`
Expected: FAIL，`lang is not a function` / 无导出

- [ ] **Step 3: 实现（追加到 config.mjs 末尾）**

```js
// 语言（部署级全局）：zh 默认；en opt-in。仅此两种。
export function lang() {
  return (process.env.CLAUDE_PLUGIN_OPTION_LANG ?? '').trim().toLowerCase() === 'en' ? 'en' : 'zh'
}
```

- [ ] **Step 4: 运行，确认通过**

Run: `node --test tests/messages-bilingual.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add common/lib/config.mjs tests/messages-bilingual.test.mjs
git commit -m "feat: add lang() config option (zh default, en opt-in)"
```

---

### Task 3: messages.mjs 双语核心机制（`L` / `compilePair` / `pick`）

**Files:**
- Modify: `common/lib/messages.mjs`（顶部加机制；暂不改既有导出）
- Test: `tests/messages-bilingual.test.mjs`

- [ ] **Step 1: 写失败测试（含 C1 关键：en 缺失不崩）**

```js
// 追加到 tests/messages-bilingual.test.mjs
import { L, compilePair } from '../common/lib/messages.mjs'

test('L(): picks en when lang=en and en present; falls back to zh', () => {
  const KEY = 'CLAUDE_PLUGIN_OPTION_LANG'; const orig = process.env[KEY]
  try {
    process.env[KEY] = 'en'
    assert.equal(L({ zh: '中', en: 'EN' }), 'EN')
    assert.equal(L({ zh: '中' }), '中')              // en 缺失 → zh
    assert.equal(L({ zh: '中', en: null }), '中')    // en=null → zh
    delete process.env[KEY]
    assert.equal(L({ zh: '中', en: 'EN' }), '中')    // 默认 zh
  } finally { if (orig === undefined) delete process.env[KEY]; else process.env[KEY] = orig }
})

test('compilePair(): en absent reuses zh compiled fn, never compile(undefined)', () => {
  const p = compilePair({ zh: '<%= it.x %>' })       // 无 en
  assert.equal(p.zh, p.en)                            // 同一编译函数
  assert.doesNotThrow(() => p.zh.call({}, { x: 'ok' }))
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `node --test tests/messages-bilingual.test.mjs`
Expected: FAIL，`L`/`compilePair` 未导出

- [ ] **Step 3: 实现（messages.mjs 顶部、import 区下方插入）**

```js
import { lang } from './config.mjs'
import { Eta } from './vendor/eta.mjs'

// ════════ 双语机制（唯一解析器） ════════
// L: 取当前语言字符串,缺 en(undefined/null)回退 zh —— 支撑 en 分批补。
export const L = ({ zh, en }) => (lang() === 'en' && en != null ? en : zh)

// Eta 装配引擎:autoEscape 关(输出 markdown/纯文本)。
const eta = new Eta({ autoEscape: false })
// compilePair: 编译一次缓存;en 缺失复用 zh 已编译函数,绝不 compile(undefined)(否则模块加载即崩)。
export const compilePair = ({ zh, en }) => { const z = eta.compile(zh); return { zh: z, en: en != null ? eta.compile(en) : z } }
// pick: 按 lang 选已编译函数,缺 en 回退 zh。
export const pick = (compiled) => compiled[lang()] ?? compiled.zh
// renderBlock: compilePair + pick 的便捷封装(装配函数用)。
export const renderBlock = (compiled, data) => pick(compiled).call(eta, data)
```

- [ ] **Step 4: 运行，确认通过**

Run: `node --test tests/messages-bilingual.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add common/lib/messages.mjs tests/messages-bilingual.test.mjs
git commit -m "feat(messages): bilingual core — L resolver + compilePair Eta guard"
```

---

### Task 4: 静态导出 → 双语访问器（DESC_* / NO_* / 标签 / 提醒等）

**Files:**
- Modify: `common/lib/messages.mjs`（静态 const → `{zh,en}` 对 + 访问器函数）
- Test: `tests/messages-bilingual.test.mjs`

**转换清单**（每条：`const X = '<zh原文>'` → `const X_T = { zh:'<zh原文>', en: null }` + `export const x = () => L(X_T)`；en 暂留 `null` 回退，阶段1+ 补）。zh 原文逐字节照搬现文件（含全角标点/emoji）。受影响导出：`DESC_SEND/LIST/STATUS/READ/LOCK/LOCK_LIST`、`DESC_REPLY`、`CHANNEL_INSTRUCTIONS`、`BROADCAST_LABEL`、`MISSING_FROM_SEND`、`MISSING_TO_SEND`、`SEND_SELF_FORBIDDEN`、`REPLY_WAITS_HOOK`、`NO_NEIGHBORS`、`REGISTRY_STALE`、`ONLINE_NEIGHBORS_HEAD`、`NO_MESSAGES`、`LOCK_RETRY_HINT`、`LOCK_WAITS_HOOK`、`NO_ACTIVE_LOCKS`、`ACTIVE_LOCKS_HEAD`、`DELIVERY_REMINDER`、`EXPECTS_REPLY_MARK`、`SELF_RECIPIENT_LABEL`、`REPLY_PREVIEW_HEAD`、`WATCHER_ALREADY_LIVE`、`AMBIENT_REARM_INTRO`、`REPLY_TIMEOUT_INJECTION`、`PERSONA_REPLY_NOTE`、`PERSONA_LIST`、`PERSONA_STATUS`、`PERSONA_LOCK`、`PERSONA_READ`、`CHANNEL_ALIAS_NOT_READY`。命名约定：导出小驼峰访问器（`descSend()`、`noNeighbors()`、`broadcastLabel()`…）。

- [ ] **Step 1: 写失败测试（代表抽样 + 命名对照）**

```js
// 追加到 tests/messages-bilingual.test.mjs
import { noNeighbors, descSend, broadcastLabel, deliveryReminder } from '../common/lib/messages.mjs'
test('static accessors return zh by default, non-empty', () => {
  for (const f of [noNeighbors, descSend, broadcastLabel, deliveryReminder]) {
    assert.equal(typeof f, 'function')
    assert.ok(f().length > 0)
  }
  assert.match(noNeighbors(), /没有其他在线邻居/)
  assert.equal(broadcastLabel(), '广播')
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `node --test tests/messages-bilingual.test.mjs`
Expected: FAIL，访问器未导出

- [ ] **Step 3: 实现**

对清单每条按模式转换。示例（其余同模式，zh 照搬现文件）：

```js
const NO_NEIGHBORS_T = { zh: '当前没有其他在线邻居。', en: null }
export const noNeighbors = () => L(NO_NEIGHBORS_T)

const BROADCAST_LABEL_T = { zh: '广播', en: null }
export const broadcastLabel = () => L(BROADCAST_LABEL_T)

const DELIVERY_REMINDER_T = { zh: '（仅在你判断来自邻居的消息确实需要行动/回应时才处理/回复邻居；否则继续手头的工作，不要无意义回信）', en: null }
export const deliveryReminder = () => L(DELIVERY_REMINDER_T)

const DESC_SEND_T = { zh: '向邻居发送点对点消息或广播消息。to 填 "broadcast"（广播）或某邻居别名（点对点）。回复某条具体消息时，把它的 #编号（read/注入里每条前缀的 #xxxxxx）填入 reply_to，便于对方看清是回哪条。若确需对方回应，设 expects_reply=true（消息会标注“期待回应”；对方无相关信息时可不回，发起方可在超时后自行决定）。广播默认不打断 idle 会话（避免惊群）；若这条广播确需立即唤醒全体 idle 接收方，设 wake=true（私信始终唤醒、无需 wake）。', en: null }
export const descSend = () => L(DESC_SEND_T)
// …其余清单项同模式（逐字节照搬现 messages.mjs 的 zh 文本）…
```

保留各条原有 `别并` 注释（移到对应 `_T` 上方）。**护栏②④的变体（`DELIVERY_REMINDER_T` vs `PERSONA_REPLY_NOTE_T`；re-arm 三前缀）保持独立 `_T`，勿合并。**

- [ ] **Step 4: 运行，确认通过**

Run: `node --test tests/messages-bilingual.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add common/lib/messages.mjs tests/messages-bilingual.test.mjs
git commit -m "feat(messages): static exports -> bilingual accessors (zh, en pending)"
```

---

### Task 5: 简单函数双语化 + 签名解构（send / 报错 / 锁文案行）

**Files:**
- Modify: `common/lib/messages.mjs`
- Test: `tests/messages-bilingual.test.mjs`

涉及函数（`L({zh,en})` 包裹，≥2 参转解构，en 暂 null）：`sentBroadcast({from,id})`、`sentP2p({from,to,id,expects_reply})`、`messageTooLong({len,max})`、`broadcastTooFrequent({wait,min})`、`targetOffline(to)`(单参留位置)、`replyWaitsAgent({id,resp})`、`statusTooLong({len,max})`、`statusUpdated(from)`、`lockHeld({resource,from,reentrant})`、`lockNotHeld({resource,holder,state})`、`lockReleased(resource)`、`lockNotFound(resource)`、`lockNotYours({resource,holder,from})`、`lockReacquireWarning({resource,from})`、`unknownLockOp(op)`、`illegalResource(msg)`、`lockProgressLine({resource,outcome})`、`lockFreeNextStep({why,resource,alias})`、`replyNextStep(why)`、`unreadPreviewHead(count)`、`ambientRearmCmd({root,sid,alias})`、`watcherNotArmedHint({root,sid,alias})`、`personaIntro(alias)`、`personaSend(alias)`、`personaStartAnchor(now)`、`personaIdleArmHint({root,sid,alias})`、`currentTimeAnchor(now)`、`deliveryBatchHead(now)`、`statusUpdated(from)`。

- [ ] **Step 1: 写失败测试（功能性：含变量、分支可区分、双语各跑）**

```js
// 追加到 tests/messages-bilingual.test.mjs
import { sentP2p, lockHeld, lockFreeNextStep } from '../common/lib/messages.mjs'
test('sentP2p: object param, expects_reply branch differs, zh+en render', () => {
  const a = sentP2p({ from: 'me', to: 'you', id: '42', expects_reply: true })
  const b = sentP2p({ from: 'me', to: 'you', id: '42', expects_reply: false })
  assert.notEqual(a, b)
  for (const s of [a, b]) { assert.match(s, /me/); assert.match(s, /you/); assert.match(s, /42/) }
  assert.match(a, /要求回应|awaiting reply/)
})
test('lockHeld/lockFreeNextStep: destructured object params', () => {
  assert.match(lockHeld({ resource: 'r', from: 'me', reentrant: false }), /✅.*r/)
  assert.match(lockFreeNextStep({ why: 'timeout', resource: 'r', alias: 'me' }), /lock\(op="acquire", resource="r"\)/)
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `node --test tests/messages-bilingual.test.mjs`
Expected: FAIL，旧签名/未双语

- [ ] **Step 3: 实现（模式示例，其余同模式 zh 照搬）**

```js
export const sentP2p = ({ from, to, id, expects_reply }) => L({
  zh: expects_reply ? `${from} 已发送消息（id=${id}）给 ${to} 并要求回应。` : `${from} 已投递消息（id=${id}）给 ${to}。`,
  en: null,
})
export const lockHeld = ({ resource, from, reentrant }) => L({
  zh: `✅ 你现在持有 ${resource}${reentrant ? '（重入，已持有）' : ''}。完成该区段编辑后请尽快释放：lock(op="release", resource="${resource}")。`,
  en: null,
})
export const lockFreeNextStep = ({ why, resource, alias }) => L({
  zh: `→ 下一步：${why === 'timeout' ? '等锁超时（对方可能也在等 → 考虑改 broadcast 协调或换不冲突区段）；' : '锁可能已释放；'}必须再调 lock(op="acquire", resource="${resource}")，仅当返回 ✅ 才可进入该区段。`,
  en: null,
})
// …其余函数同模式（解构参数 + L({zh:<照搬现文本>, en:null})；单参函数保持位置参数）…
```

**护栏①④：`lockReacquireWarning`/`lockFreeNextStep`/`lockProgressLine` 三 ⚠️ 变体、re-arm 三前缀各保独立函数与注释，勿合并。**

- [ ] **Step 4: 运行，确认通过**

Run: `node --test tests/messages-bilingual.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add common/lib/messages.mjs tests/messages-bilingual.test.mjs
git commit -m "feat(messages): bilingual simple functions + destructured params"
```

---

### Task 6: Eta 装配函数（list / read / lock_list / deliver / persona / lockProgress）

**Files:**
- Modify: `common/lib/messages.mjs`（新增装配函数 + 模板对）
- Test: `tests/messages-bilingual.test.mjs`

新增装配函数（每条 `compilePair` 一次、`renderBlock` 渲染）：`listBlock({anchor,rows})`、`readBlock({anchor,rows})`、`lockListBlock({anchor,rows})`、`deliverBatch({head,lines,reminder})`、`personaBlock({alias,replyNote,anchor,idleArm})`、`lockProgressInjection(lines)`。`rows`/`lines` 为调用方预渲染的字符串数组（list/lock_list 行格式内联进模板；read 行用 `readLine` 预渲染保护护栏③；deliver 行用 `deliverLine` 预渲染）。`readLine`/`deliverLine` 保持单一解构对象、双语化。

- [ ] **Step 1: 写失败测试（结构性 + en 结构冒烟）**

```js
// 追加到 tests/messages-bilingual.test.mjs
import { listBlock, deliverBatch } from '../common/lib/messages.mjs'
test('listBlock: anchor + head + one row per neighbor (zh & en compile/render)', () => {
  const rows = [{ alias: 'a', text: 't1', label: '5m' }, { alias: 'b', text: 't2', label: null }]
  const out = listBlock({ anchor: 'ANCHOR ', rows })
  assert.match(out, /^ANCHOR /)
  assert.equal(out.match(/\n- /g).length, 2)        // 两行
  assert.match(out, /- a：t1（5m）/)
  // en 结构冒烟:lang=en 下可编译可渲染不抛(en 缺失回退 zh 已编译函数)
  const KEY = 'CLAUDE_PLUGIN_OPTION_LANG'; const o = process.env[KEY]
  try { process.env[KEY] = 'en'; assert.doesNotThrow(() => listBlock({ anchor: 'A ', rows })) }
  finally { if (o === undefined) delete process.env[KEY]; else process.env[KEY] = o }
})
test('deliverBatch: head + N lines + reminder', () => {
  const out = deliverBatch({ head: 'HEAD', lines: ['l1', 'l2'], reminder: 'REM' })
  assert.match(out, /^HEAD\n/); assert.match(out, /l1\nl2/); assert.match(out, /REM$/)
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `node --test tests/messages-bilingual.test.mjs`
Expected: FAIL，装配函数未导出

- [ ] **Step 3: 实现（模板对 + compilePair + 装配函数）**

```js
const LIST_TPL = compilePair({
  zh: '<%= it.anchor %>在线邻居：\n<% it.rows.forEach(r=>{ %>- <%= r.alias %>：<%= r.text %><% if(r.label){ %>（<%= r.label %>）<% } %>\n<% }) %>',
  en: null,
})
export const listBlock = ({ anchor, rows }) => renderBlock(LIST_TPL, { anchor, rows })

const DELIVER_BATCH_TPL = compilePair({
  zh: '<%= it.head %>\n<% it.lines.forEach(l=>{ %><%= l %>\n<% }) %><%= it.reminder %>',
  en: null,
})
export const deliverBatch = ({ head, lines, reminder }) => renderBlock(DELIVER_BATCH_TPL, { head, lines, reminder })

// lockListBlock / readBlock / personaBlock 同模式;readBlock 行由 readLine 预渲染。
// readLine / deliverLine 双语化(单一解构对象):
export const readLine = ({ ref, from, to, label, replyRef, body }) => L({
  zh: `[#${ref} ${from}→${to}${label ? ` · ${label}` : ''}${replyRef ? ` ↩#${replyRef}` : ''}] ${body}`,
  en: null,
})
export const deliverLine = ({ ref, from, to, label, replyRef, mark, body }) => L({
  zh: `[#${ref} ${from}→${to}${label ? ` · ${label}` : ''}${replyRef ? ` ↩#${replyRef}` : ''}${mark}] ${body}`,
  en: null,
})
// lockProgressInjection:head + lines.join + ⚠️(护栏①,内联+注释)
const LOCK_PROGRESS_TPL = compilePair({
  zh: '🔓 你在等的区段锁有进展：\n<% it.lines.forEach(l=>{ %><%= l %>\n<% }) %>⚠️ 被唤醒只表示“可以再试”，你**仍未持有**——必须再次 lock(op="acquire", resource=...)，仅当返回 ✅ 才可进入该区段。',
  en: null,
})
export const lockProgressInjection = (lines) => renderBlock(LOCK_PROGRESS_TPL, { lines })
```

`personaBlock` 模板内联 6 句正文（`<%= it.alias %>`），`replyNote`/`anchor`/`idleArm` 由调用方传入（护栏②④保持具名）。`lockListBlock`/`readBlock` 比照 `listBlock`。

- [ ] **Step 4: 运行，确认通过**

Run: `node --test tests/messages-bilingual.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add common/lib/messages.mjs tests/messages-bilingual.test.mjs
git commit -m "feat(messages): Eta assembly blocks (list/read/lock_list/deliver/persona/lockProgress)"
```

---

### Task 7: 调用点改造 — send-core + deliver

**Files:**
- Modify: `common/lib/send-core.mjs`、`common/lib/deliver.mjs`
- Test: `tests/server-outputs.test.mjs`、`tests/deliver.test.mjs`（既有，跑通即可）

- [ ] **Step 1: 改 send-core.mjs**

把 `sentBroadcast(from, shortRef(row.id))` → `sentBroadcast({ from, id: shortRef(row.id) })`；`sentP2p(from, to, shortRef(row.id), expects_reply)` → `sentP2p({ from, to, id: shortRef(row.id), expects_reply })`；`replyWaitsAgent(row.id, resp)` → `replyWaitsAgent({ id: row.id, resp })`；静态串 `MISSING_FROM_SEND` 等 → 访问器 `missingFromSend()` 等；`REPLY_WAITS_HOOK` → `replyWaitsHook()`；`messageTooLong(text.length, max)` → `messageTooLong({ len: text.length, max })`；`broadcastTooFrequent(wait, min)` → `broadcastTooFrequent({ wait, min })`；`targetOffline(to)` 不变（单参）；`SEND_SELF_FORBIDDEN` → `sendSelfForbidden()`。更新 import 列表为访问器名。

- [ ] **Step 2: 改 deliver.mjs（formatMessages → deliverBatch）**

```js
export function formatMessages(messages) {
  const now = Date.now()
  const lines = messages.map((m) => deliverLine({
    ref: shortRef(m.id), from: m.from,
    to: m.to === 'broadcast' ? broadcastLabel() : selfRecipientLabel(),
    label: timeLabel(m.ts, now), replyRef: m.reply_to ? shortRef(m.reply_to) : '',
    mark: m.expects_reply ? expectsReplyMark() : '', body: m.body,
  }))
  return deliverBatch({ head: deliveryBatchHead(now), lines, reminder: deliveryReminder() })
}
```
更新 import：`BROADCAST_LABEL`→`broadcastLabel`、`SELF_RECIPIENT_LABEL`→`selfRecipientLabel`、`EXPECTS_REPLY_MARK`→`expectsReplyMark`、`DELIVERY_REMINDER`→`deliveryReminder`、新增 `deliverBatch`/`deliveryBatchHead`。

- [ ] **Step 3: 运行相关测试**

Run: `node --test tests/server-outputs.test.mjs tests/deliver.test.mjs tests/request-reply.test.mjs`
Expected: PASS（zh 默认，行为不变）。若挂在断言子串，核对 zh 文本逐字节一致。

- [ ] **Step 4: 提交**

```bash
git add common/lib/send-core.mjs common/lib/deliver.mjs
git commit -m "refactor: wire send-core/deliver to bilingual accessors + deliverBatch"
```

---

### Task 8: 调用点改造 — neighbors-server（含静态 X→X() + Eta 装配）

**Files:**
- Modify: `plugins/neighbors/mcp/neighbors-server.mjs`
- Test: `tests/server-outputs.test.mjs`、`tests/mcp-server.test.mjs`、`tests/lock-tools.test.mjs`

- [ ] **Step 1: 改装配与签名**

`list` 返回 → `\`${currentTimeAnchor(now)}\` + listBlock({ anchor: '', rows: list.map(x=>({alias:x.alias,text:x.text,label:timeLabel(x.statusTs,now)})) })`（或把 anchor 并入 listBlock 入参，二选一与模板一致）。同理 `read`→`readBlock`、`lock_list`→`lockListBlock`（行经 `readLine` 等）。锁分支：`lockHeld({resource,from,reentrant})`、`lockNotHeld({resource,holder,state})`、`lockNotYours({resource,holder,from})`、`lockReacquireWarning({resource,from})`。静态 `NO_NEIGHBORS`/`ONLINE_NEIGHBORS_HEAD`/`NO_MESSAGES`/`NO_ACTIVE_LOCKS`/`ACTIVE_LOCKS_HEAD`/`LOCK_RETRY_HINT`/`LOCK_WAITS_HOOK`/`REGISTRY_STALE`/`CHANNEL_ALIAS_NOT_READY` → 访问器 `X()`。`DESC_*` 在 `buildServer()` → `descSend()` 等。`statusTooLong/messageTooLong` 转解构。

- [ ] **Step 2: 运行测试**

Run: `node --test tests/server-outputs.test.mjs tests/mcp-server.test.mjs tests/lock-tools.test.mjs`
Expected: PASS（zh 默认）。子串断言挂则核对 zh 字节。

- [ ] **Step 3: 提交**

```bash
git add plugins/neighbors/mcp/neighbors-server.mjs
git commit -m "refactor: wire neighbors-server to bilingual accessors + Eta blocks"
```

---

### Task 9: 调用点改造 — channel-server（含 :20 模块级特例）

**Files:**
- Modify: `plugins/neighbors-channel/mcp/channel-server.mjs`
- Test: `tests/mcp-server.test.mjs`（或 channel 相关）

- [ ] **Step 1: 改造**

删除模块级 `const INSTRUCTIONS = CHANNEL_INSTRUCTIONS`；在 server 构造点直接调 `channelInstructions()`（lang 在注册时读，部署级全局 OK）。`DESC_REPLY` → `descReply()`（registerTool 处）。`CHANNEL_ALIAS_NOT_READY` → `channelAliasNotReady()`。`formatMessages` 复用不变（已在 Task 7 改）。

- [ ] **Step 2: 运行测试**

Run: `node --test tests/mcp-server.test.mjs`
Expected: PASS

- [ ] **Step 3: 提交**

```bash
git add plugins/neighbors-channel/mcp/channel-server.mjs
git commit -m "refactor: wire channel-server to bilingual accessors (inline instructions at registration)"
```

---

### Task 10: 调用点改造 — 三裸钩子（on-session-start / on-post / watcher-run）

**Files:**
- Modify: `plugins/neighbors/scripts/on-session-start.mjs`、`on-post-tool-use.mjs`、`watcher-run.mjs`
- Test: `tests/hook-session-start.test.mjs`、`tests/hook-post-tool-use.test.mjs`、`tests/watcher-run-output.test.mjs`

- [ ] **Step 1: on-session-start — persona 装配**

`ctx = personaIntro(alias)+PERSONA_LIST+...` → `personaBlock({ alias, replyNote: personaReplyNote(), anchor: personaStartAnchor(Date.now()), idleArm: null })`；agent 模式分支 `personaIdleArmHint(root, sid, alias)` → `personaIdleArmHint({ root, sid, alias })` 作为 `idleArm` 传入。

- [ ] **Step 2: on-post-tool-use**

`lockProgressLine(r.resource, r.outcome)` → `lockProgressLine({ resource: r.resource, outcome: r.outcome })`；`lockProgressInjection(lines)` 不变（已接受数组）；`REPLY_TIMEOUT_INJECTION` → `replyTimeoutInjection()`；`watcherNotArmedHint(root, sid, alias)` → `watcherNotArmedHint({ root, sid, alias })`。

- [ ] **Step 3: watcher-run**

`lockFreeNextStep(why, lockRes, alias)` → `lockFreeNextStep({ why, resource: lockRes, alias })`；`ambientRearmCmd(root, sid, alias)` → `ambientRearmCmd({ root, sid, alias })`；静态 `REPLY_PREVIEW_HEAD`/`AMBIENT_REARM_INTRO`/`WATCHER_ALREADY_LIVE` → 访问器；`unreadPreviewHead(n)` 不变（单参）。`NEIGHBORS_WATCH_FIRE` 机器标记不动。

- [ ] **Step 4: 运行钩子测试**

Run: `node --test tests/hook-session-start.test.mjs tests/hook-post-tool-use.test.mjs tests/watcher-run-output.test.mjs`
Expected: PASS（zh 默认；`watcher-run-output.test.mjs:72` 等位置参数调用已随 Task 5 签名改为解构——同步改测试调用）。

- [ ] **Step 5: 提交**

```bash
git add plugins/neighbors/scripts/on-session-start.mjs plugins/neighbors/scripts/on-post-tool-use.mjs plugins/neighbors/scripts/watcher-run.mjs tests/watcher-run-output.test.mjs
git commit -m "refactor: wire bare hooks to bilingual accessors + destructured params"
```

---

### Task 11: build 重生 + 全量测试 + 裸钩子 Eta spawn 冒烟

**Files:**
- Modify: `tests/messages-bilingual.test.mjs`（加 spawn 冒烟）
- Regen: `plugins/neighbors/scripts/lib/**`、两 `*.bundle.mjs`

- [ ] **Step 1: 加裸钩子 spawn 冒烟（证实无 node_modules 裸钩子能 Eta 渲染）**

```js
// 追加到 tests/messages-bilingual.test.mjs
import { execFileSync } from 'node:child_process'
test('bare hook renders an Eta-assembled message via mirrored lib', () => {
  // 跑一条触发 Eta 装配的钩子路径(例:on-post lockProgressInjection 或 on-session persona),
  // 断言 stdout 含装配结构、进程不抛。具体入口/参数照该钩子既有 spawn 测试范式。
  // (实现时比照 tests/watcher-run-output.test.mjs 的 spawn 设置)
})
```

- [ ] **Step 2: 重生 build 产物**

Run: `npm run build`
Expected: `assembled ... files`、`built ...bundle.mjs`。镜像含 `vendor/eta.mjs`。

- [ ] **Step 3: 全量测试 + freshness**

Run: `npm test`
Expected: 全绿（含 `bundle-freshness.test.mjs`）。

- [ ] **Step 4: 提交（源 + 镜像 + bundle 一并）**

```bash
git add tests/messages-bilingual.test.mjs plugins/neighbors/scripts/lib plugins/neighbors/mcp/neighbors-server.bundle.mjs plugins/neighbors-channel/mcp/channel-server.bundle.mjs
git commit -m "build: regen mirror + bundles for bilingual messages; add bare-hook Eta smoke"
```

---

### Task 12: 头注释框架 + 文档回写 + 末轮对抗复审 + owner 审

**Files:**
- Modify: `common/lib/messages.mjs`（头注释）、`docs/messages-centralization-followups.md`、`docs/ARCHITECTURE.md`

- [ ] **Step 1: 把双语机制 + §3 决策框架写进 messages.mjs 头注释**（静态对→访问器 / `L` / `compilePair` 守护 / 护栏五组 / ≤2 层阈值 / 机器标记不动）。
- [ ] **Step 2: 回写 follow-up 文档**新增「双语 + 模板化增强」小节（Eta vendoring、`lang()`、`L`、签名解构、装配模板化、测试功能化的决策与落点）。
- [ ] **Step 3: 更新 ARCHITECTURE** messages/config/vendor/build 段。
- [ ] **Step 4: 末轮独立对抗复审**（subagent）：逐域抽查双语渲染、`compilePair` 守护、护栏未合并、bundle/镜像一致、zh 字节未漂移；达成共识。
- [ ] **Step 5: 提交 + diff 发 owner 审 + 释锁**

```bash
git add common/lib/messages.mjs docs/messages-centralization-followups.md docs/ARCHITECTURE.md
git commit -m "docs(messages): bilingual framework header + followups + architecture"
```
逐域把 diff 发对应 owner（send/lock→golden-puma；deliver/watch/session-start→scarlet-heron），释放各文件锁。

---

## 阶段1+（后续，分批）

按域分批补 en 模板文本（`_T.en` / 模板 `.en`），**每批以「整装配」为粒度**（避免投递批内 zh/en 混排），过 owner 审，逐步消除 zh 回退。不在本计划范围。
