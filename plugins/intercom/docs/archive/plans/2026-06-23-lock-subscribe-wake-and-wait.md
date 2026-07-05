# Lock subscribe-wake + wait-no-timeout Implementation Plan

> ⚠️ **已归档·时点快照(仅供溯源)。** 本计划修复 lock 订阅 stranding（idle 订阅者在 release/handoff 时永不被唤醒）——经 channel `wake:true` 唤醒之，并令 `lock(wait)` 无自定超时同步阻塞（接 CC 的 MCP 超时 + 取消）。
> **现状：已实现并合入 main，为当前设计——今日（2026-06-23）刚完成。** lock 订阅按 `async` 轴分两类（同步阻塞等待者由 WatchPort 自醒、异步订阅者由 channel `wake:true` 唤醒），`lock(wait)` 同步阻塞 handler 去自定超时、接 MCP abort 信号。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) §10/§11 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the lock-subscribe stranding bug (idle subscribers never woken on release/handoff) by waking them via the channel `wake:true` mechanism, and make `lock(wait)` block with no self-imposed timeout (relying on CC's MCP timeout + cancellation).

**Architecture:** Tag each lock subscriber record with `async:boolean` to distinguish synchronous blocking waiters (`lock(wait)` → `async:false`, woken by the WatchPort predicate) from idle async subscribers (`lock(action:subscribe)` → `async:true`, woken by a `wake:true` channel push). On `release`/`handoff`, post a `wake:true` notice to the relevant `async:true` subscriber(s) so their channel pump wakes them. Drop the 30s self-timeout in `waitThenAcquire` (`timeoutMs:0`) and wire the MCP request abort signal (`extra.signal`) so CC timeout/interrupt cleanly tears down the subscription. No async-rewake subsystem is reintroduced — this reuses the post-§10 channel wake primitive.

**Tech Stack:** Node ESM (`.mjs`), Redis storage (`getLockStore`), MCP SDK (`server.registerTool`), `bun test` (run from `plugins/intercom/`). All user-facing text lives in `lib/messages.mjs` (bilingual `L({zh,en})`).

---

## ⚠️ Dependency: indigo-otter's concurrent surface rework

A peer (indigo-otter) is concurrently reworking the read-only tool surface in the SAME files, and holds path locks on `mcp/intercom-server.impl.mjs` + `lib/messages.mjs`. Their changes (per coordination): **delete the `lock_list` tool** (merge its display into `list`, reusing `lockListRow`), add `list_rooms` scope/search. They confirmed they do **NOT** touch `lockSubscribed` / `lockHandedTo` / `waitThenAcquire` / `lockSubscribeText` / `lockReleaseText` core logic — only `list`/`list_rooms` handlers + two `descLock` text refs (`显示在 lock_list`→`list`, `查看用 lock_list`→`list`).

**This plan executes AFTER indigo-otter broadcasts completion.** Task 0 rebases onto their landed structure. The code below is written against the current structure; rebase-sensitive points are flagged inline with `⚠️ REBASE`.

---

## File Structure

| File | Responsibility | Change |
|------|----------------|--------|
| `plugins/intercom/lib/locks.mjs` | Lock domain logic (subscribe/handoff/list) | Add `async` to subscriber rec; `chooseHandoffTarget` prefers live waiters; fix stale `.waits` comments |
| `plugins/intercom/mcp/intercom-server.impl.mjs` | MCP handlers (`lock` action dispatch, wait/release/subscribe) | Thread `async` flag + `extra.signal`; channel-wake on release/handoff; `timeoutMs:0` |
| `plugins/intercom/lib/messages.mjs` | All user-facing text | New wake-notice helpers; `descLock` wait/subscribe wording |
| `plugins/intercom/lib/config.mjs` | Config knobs | `LOCK_WAIT_TIMEOUT` default 30→0 |
| `plugins/intercom/tests/lock-subscribe.test.mjs` | Subscribe/wake behavior tests | Assert `async` field + wake-on-release/handoff |
| `plugins/intercom/tests/lock-tools.test.mjs` | Lock acquire/release/handoff tests | Assert handoff prefers live waiter |
| `docs/ARCHITECTURE.md` | §10 wait/lock model | Update wait-no-timeout + subscribe-wake |

**Note on storage:** `getLockStore().subscribe(id, rec)` persists the whole `rec` as JSON and `listSubscribers` parses it back ([redis/lock.mjs:198-214](../../../plugins/intercom/lib/storage/redis/lock.mjs#L198-L214)). Adding `async` to `rec` needs **no store change** — it flows through automatically.

---

## Adversarial-review revisions (READ before executing)

A plan review against live code found these — all folded into the tasks below, but called out here so they're not missed:

**R1 — Test harness is `registerActive`/`asAlias`/`T`, NOT `withTestNs`.** The fabricated `withTestNs(async () => {…})` wrapper in early drafts does NOT exist. The real harness in `tests/lock-subscribe.test.mjs` ([header lines 1-49](../../../plugins/intercom/tests/lock-subscribe.test.mjs)):
```javascript
import { handlers } from '../mcp/intercom-server.impl.mjs'
import { lockSubscribe, listLockSubscribers, lockAcquire } from '../lib/locks.mjs'
import { getMessageStore } from '../lib/storage/index.mjs'   // add if asserting inboxes
import { registerActive } from './helpers.mjs'
const T = (raw) => canonicalizeTarget(raw)
async function asAlias(sid, fn) { process.env.CLAUDE_CODE_SESSION_ID = sid; try { return await fn() } finally { delete process.env.CLAUDE_CODE_SESSION_ID } }
const t = (name, fn) => test(name, { skip: skipReason }, fn)   // skips if Redis down
// beforeEach flushes the test namespace.
```
Every test body below uses this shape — **no `withTestNs`**:
```javascript
t('…', async () => {
  await registerActive('crimson-fox', 'sidH')   // holder — MUST register (else DEAD-filtered / fails online gate)
  await registerActive('amber-fox', 'sidA')     // subscriber — MUST register
  await asAlias('sidH', () => lockAcquire('op', 'deploy', 'crimson-fox', { ttlS: 0 }))
  await lockSubscribe('op', 'deploy', { alias: 'amber-fox', sid: 'sidA', async: true })
  await asAlias('sidH', () => handlers.lock({ action: 'release', op: 'deploy', notify: 'one' }))
  const inbox = await getMessageStore().list({ kind: 'inbox', sid: 'sidA', box: 'new' })
  assert.equal(inbox[0]?.wake, true)
})
```
**Why `registerActive` is mandatory for holder AND subscribers:** `listLockSubscribers` filters DEAD ([locks.mjs:173-177](../../../plugins/intercom/lib/locks.mjs#L173)) and `sendMessage`'s online gate ([send-core.mjs:55](../../../plugins/intercom/lib/send-core.mjs#L55)) requires the target in `onlineAliases`. An unregistered alias is DEAD → the subscriber vanishes from the list and the wake send throws `targetOffline` (caught, so no wake) → test false-fails.

**R2 — `async` is backward-compatible as `false`.** Legacy subscriber records written before this change have no `async` field → `s.async === undefined`. `chooseHandoffTarget` uses `s.async === false` (undefined ≠ false → falls to FIFO fallback) and release uses `if (s.async && …)` (undefined → falsy → no wake). So a legacy record is treated like a sync waiter: not preferred, not channel-woken — WatchPort/aliveness backstops it. This is correct and bounded (subscriptions are short-lived; they refresh post-deploy). `lockSubscribe`'s `async = false` default (Task 1) covers all new writes.

**R3 — Dangling `lock_list` references are indigo-otter's cleanup, coordinate ownership.** The review found stale `lock_list` refs in `personaBlock` ([messages.mjs:~288](../../../plugins/intercom/lib/messages.mjs)), `SKILL.md` (allowed-tools list + body), `docs/ARCHITECTURE.md:~124` (tool table row), `docs/README.md:~43`. These are fallout from indigo-otter **deleting the `lock_list` tool** — they own that rename (`lock_list`→`list`). **Before Task 7, confirm in channel whether indigo-otter cleaned these.** My Task 7 only owns the lock **wait/subscribe semantics** wording (`descLock` wait/subscribe, `.waits` comments, ARCHITECTURE §10). If indigo-otter left the `lock_list` refs, flag it to them rather than absorbing it (closeout-triage-by-ownership). The exception: where a file I must edit anyway (e.g. ARCHITECTURE.md) has BOTH a §10 semantic change (mine) and a §124 tool-table `lock_list` row (theirs), coordinate the single-file edit order to avoid clobbering.

---

## Task 0: Rebase onto post-indigo-otter structure

**Files:** all target files (read-only sync).

- [ ] **Step 1: Confirm indigo-otter's rework is COMMITTED (not just in the working tree)**

⚠️ Adversarial review found indigo-otter's changes were in the **uncommitted working tree** (`git status` = `M`, NOT in `git log`). Do NOT execute on their dirty tree — building on uncommitted changes risks colliding with their pending commit. First confirm in channel that their work is committed + broadcast, then verify BOTH committed state and tree cleanliness:
```bash
cd /home/xp/src/neighbors
git log --oneline -8                       # their lock_list-removal commit should appear
git status --short plugins/intercom/        # their target files should be CLEAN (committed), not M
grep -n "registerTool('lock_list'" plugins/intercom/mcp/intercom-server.impl.mjs  # expect: gone
grep -n "lockListRow\|descLock" plugins/intercom/lib/messages.mjs                  # lockListRow kept; descLock → "list"
```
Expected: a committed indigo-otter commit in `git log`; their files CLEAN in `git status` (if still `M`, they haven't committed — wait/coordinate); `lock_list` registerTool gone; `lockListRow` present. If their files are still dirty, STOP and coordinate — do not start.

- [ ] **Step 2: Coordinate before touching shared files**

```
list  → see who's online
status → "rebasing lock-subscribe-wake onto new structure; touching locks.mjs/intercom-server.impl.mjs/messages.mjs lock paths"
send broadcast predeclaring the exact files + lock symbols, confirm zero overlap
```
Acquire a `path` lock on `plugins/intercom/mcp/intercom-server.impl.mjs` if anyone else may touch it.

- [ ] **Step 3: Re-read the current lock code**

Read `waitThenAcquire`, `lockReleaseText`, `lockSubscribeText`, `chooseHandoffTarget`, the `lock` registerTool callback, and `lib/locks.mjs` `lockSubscribe`/`listLockSubscribers`/`chooseHandoffTarget`. Confirm the line anchors below still match; adjust if indigo-otter shifted them.

---

## Task 1: Add `async` field to subscriber record

**Files:**
- Modify: `plugins/intercom/lib/locks.mjs` (`lockSubscribe`)
- Modify: `plugins/intercom/mcp/intercom-server.impl.mjs` (`waitThenAcquire`, `lockSubscribeText`)
- Test: `plugins/intercom/tests/lock-subscribe.test.mjs`

- [ ] **Step 1: Write the failing test**

Add to `tests/lock-subscribe.test.mjs`:
```javascript
t('subscribe via action:subscribe marks async:true; via wait marks async:false', async () => {
  await withTestNs(async () => {
    // 独立 subscribe → async:true
    await lockSubscribe('op', 'deploy', { alias: 'amber-fox', sid: 'sidA', async: true })
    const subs = await listLockSubscribers('op', 'deploy')
    assert.equal(subs.length, 1)
    assert.equal(subs[0].async, true, '独立 subscribe 应标 async:true')
    assert.equal(subs[0].alias, 'amber-fox')
  })
})
```
(Use the file's existing test harness — `withTestNs`/imports as already present in lock-subscribe.test.mjs.)

- [ ] **Step 2: Run test to verify it fails**

Run: `cd plugins/intercom && bun test tests/lock-subscribe.test.mjs -t "marks async"`
Expected: FAIL (`subs[0].async` is `undefined`).

- [ ] **Step 3: Add `async` param to `lockSubscribe`**

In `lib/locks.mjs`, change `lockSubscribe` (currently ~line 161):
```javascript
export async function lockSubscribe(ns, canonical, { alias, sid, async = false }, now = Date.now()) {
  const id = lockId(ns, canonical)
  // 同 sid 重订阅保留原 ts（FIFO 公平）。async 标记每次以最新意图覆盖（wait→false / 独立 subscribe→true）。
  const existing = (await getLockStore().listSubscribers(id)).find((s) => s.sid === sid)
  await getLockStore().subscribe(id, { alias, sid, ts: existing ? existing.ts : now, async })
}
```

- [ ] **Step 4: Pass `async` from the two callers**

In `mcp/intercom-server.impl.mjs`:
- `waitThenAcquire` (~line 45): `await lockSubscribe(target.ns, target.canonical, { alias: from, sid, async: false })`
- `lockSubscribeText` (~line 144): `await lockSubscribe(target.ns, target.canonical, { alias: from, sid, async: true })`

- [ ] **Step 5: Run test to verify it passes**

Run: `cd plugins/intercom && bun test tests/lock-subscribe.test.mjs -t "marks async"`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add plugins/intercom/lib/locks.mjs plugins/intercom/mcp/intercom-server.impl.mjs plugins/intercom/tests/lock-subscribe.test.mjs
git commit -m "feat(lock): tag subscriber record with async flag (wait=false / subscribe=true)" -- plugins/intercom/lib/locks.mjs plugins/intercom/mcp/intercom-server.impl.mjs plugins/intercom/tests/lock-subscribe.test.mjs
```

---

## Task 2: Add wake-notice message helpers

**Files:**
- Modify: `plugins/intercom/lib/messages.mjs`
- Test: `plugins/intercom/tests/messages-bilingual.test.mjs` (key presence only — do NOT assert full text per repo convention)

- [ ] **Step 1: Add the helpers**

In `lib/messages.mjs`, near `lockHandedTo`/`lockReleased` (the lock-message cluster), add:
```javascript
// 锁交接给「异步订阅者」时,经 channel wake:true 推送的唤醒通知正文(被交接者已持有该锁)。
export const lockHandoffWakeBody = ({ resource, ns, from }) => L({ zh: `🤝 ${from} 把锁 ${ns === 'op' ? 'op:' : ''}${resource} 交接给你——你现在已持有它(无需重抢),用完请 release。`, en: null })
// 锁释放(notify=all)时,经 channel wake:true 通知曾订阅的「异步订阅者」可重抢。
export const lockReleaseWakeBody = ({ resource, ns, from }) => L({ zh: `🔓 ${from} 释放了锁 ${ns === 'op' ? 'op:' : ''}${resource}——你之前订阅的,现在可重新 acquire。`, en: null })
```

- [ ] **Step 2: Verify module loads (no compile/eta break)**

Run: `cd plugins/intercom && node -e "import('./lib/messages.mjs').then(m=>console.log(typeof m.lockHandoffWakeBody, typeof m.lockReleaseWakeBody))"`
Expected: `function function`

- [ ] **Step 3: Commit**

```bash
git add plugins/intercom/lib/messages.mjs
git commit -m "feat(lock): add channel wake-notice bodies for handoff/release" -- plugins/intercom/lib/messages.mjs
```

---

## Task 3: Channel-wake the handoff target (notify=one)

**Files:**
- Modify: `plugins/intercom/mcp/intercom-server.impl.mjs` (`chooseHandoffTarget`, `lockReleaseText`)
- Test: `plugins/intercom/tests/lock-subscribe.test.mjs`

- [ ] **Step 1: Write the failing test**

```javascript
t('handoff to async subscriber posts wake:true notice to its inbox', async () => {
  await withTestNs(async () => {
    await lockAcquire('op', 'deploy', 'crimson-fox', { ttlS: 0 }) // holder
    await lockSubscribe('op', 'deploy', { alias: 'amber-fox', sid: 'sidA', async: true }) // idle subscriber
    // crimson-fox releases notify=one → hands to amber-fox + wakes it
    await handlers.lock({ action: 'release', op: 'deploy', notify: 'one' }) // from=crimson-fox via sid
    const inbox = await getMessageStore().list({ kind: 'inbox', sid: 'sidA', box: 'new' })
    assert.equal(inbox.length, 1, '被交接的异步订阅者应收到一条通知')
    assert.equal(inbox[0].wake, true, '通知须 wake:true(channel 唤醒 idle)')
    assert.match(inbox[0].body, /交接给你/)
  })
})
```
⚠️ Adapt `from`/sid injection to the test harness (the handler resolves `from` from `sessionId()`; the harness must set `CLAUDE_CODE_SESSION_ID` to crimson-fox's sid, as existing lock tests do).

- [ ] **Step 2: Run test to verify it fails**

Run: `cd plugins/intercom && bun test tests/lock-subscribe.test.mjs -t "handoff to async"`
Expected: FAIL (inbox empty — no wake posted).

- [ ] **Step 3: Make `chooseHandoffTarget` prefer live waiters**

In `intercom-server.impl.mjs` (~line 100):
```javascript
// 选 notify=one 的交接目标：to 指定 → 该别名；否则**优先活阻塞等待者(async:false,WatchPort 即醒、最可靠)**,
// 无则退而取最早的异步订阅者(async:true,需 channel 唤醒)。FIFO 序由 listLockSubscribers 保证。
async function chooseHandoffTarget(target, to) {
  const subs = await listLockSubscribers(target.ns, target.canonical) // 已滤 DEAD、FIFO
  const cands = to ? subs.filter((s) => s.alias === to) : subs
  return cands.find((s) => s.async === false) || cands[0] || null
}
```

- [ ] **Step 4: Wake the chosen target if it is async**

In `lockReleaseText`, in the `notify === 'one'` branch after a successful handoff (after `lockUnsubscribe(...chosen.sid)`, ~line 118), add:
```javascript
        // 被交接者若是异步订阅者(idle,非阻塞 wait)→ 经 channel wake:true 唤醒它,告知已持锁。
        // async:false 的活等待者由 WatchPort 谓词自醒,无需(也不发)冗余通知。
        if (chosen.async && chosen.alias !== from) {
          try { await sendMessage({ from, fromSid: sid, to: chosen.alias, body: lockHandoffWakeBody({ resource: target.canonical, ns: target.ns, from }), wake: true }) } catch { /* best-effort:channel 漏一次由对端下次活动兜底 */ }
        }
```
Add imports at top of file: `sendMessage` (from `../lib/send-core.mjs` — already imported), `lockHandoffWakeBody` (from `../lib/messages.mjs` — add to the existing import list).

- [ ] **Step 5: Run test to verify it passes**

Run: `cd plugins/intercom && bun test tests/lock-subscribe.test.mjs -t "handoff to async"`
Expected: PASS.

- [ ] **Step 6: Run the full lock suite to check no regression**

Run: `cd plugins/intercom && bun test tests/lock-subscribe.test.mjs tests/lock-tools.test.mjs`
Expected: all PASS.

- [ ] **Step 7: Commit**

```bash
git add plugins/intercom/mcp/intercom-server.impl.mjs plugins/intercom/tests/lock-subscribe.test.mjs
git commit -m "feat(lock): channel-wake async handoff target; prefer live waiters" -- plugins/intercom/mcp/intercom-server.impl.mjs plugins/intercom/tests/lock-subscribe.test.mjs
```

---

## Task 4: Channel-wake all async subscribers on release (notify=all)

**Files:**
- Modify: `plugins/intercom/mcp/intercom-server.impl.mjs` (`lockReleaseText` notify=all branch)
- Test: `plugins/intercom/tests/lock-subscribe.test.mjs`

- [ ] **Step 1: Write the failing test**

```javascript
t('release notify=all posts wake:true to every async subscriber, skips sync waiters', async () => {
  await withTestNs(async () => {
    await lockAcquire('op', 'deploy', 'crimson-fox', { ttlS: 0 })
    await lockSubscribe('op', 'deploy', { alias: 'amber-fox', sid: 'sidA', async: true })
    await lockSubscribe('op', 'deploy', { alias: 'teal-lynx', sid: 'sidB', async: false }) // 阻塞等待者
    await handlers.lock({ action: 'release', op: 'deploy', notify: 'all' })
    const a = await getMessageStore().list({ kind: 'inbox', sid: 'sidA', box: 'new' })
    const b = await getMessageStore().list({ kind: 'inbox', sid: 'sidB', box: 'new' })
    assert.equal(a.length, 1, '异步订阅者应被唤醒通知')
    assert.equal(a[0].wake, true)
    assert.equal(b.length, 0, '阻塞等待者由 WatchPort 自醒,不发冗余通知')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd plugins/intercom && bun test tests/lock-subscribe.test.mjs -t "notify=all posts wake"`
Expected: FAIL (sidA inbox empty).

- [ ] **Step 3: Wake async subscribers in the notify=all branch**

In `lockReleaseText`, in the `if (r.released)` block (~line 130), capture subscribers BEFORE unsubscribing them and wake the async ones:
```javascript
  if (r.released) {
    const subs = await listLockSubscribers(target.ns, target.canonical)
    for (const s of subs) await lockUnsubscribe(target.ns, target.canonical, s.sid)
    // 异步订阅者(idle)经 channel wake:true 唤醒可重抢;async:false 阻塞等待者由 WatchPort 自醒,不发冗余通知。
    for (const s of subs) {
      if (s.async && s.alias !== from) {
        try { await sendMessage({ from, fromSid: sid, to: s.alias, body: lockReleaseWakeBody({ resource: r.resource, ns: target.ns, from }), wake: true }) } catch { /* best-effort */ }
      }
    }
    return lockReleased(r.resource)
  }
```
Add `lockReleaseWakeBody` to the messages import list.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd plugins/intercom && bun test tests/lock-subscribe.test.mjs -t "notify=all posts wake"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add plugins/intercom/mcp/intercom-server.impl.mjs plugins/intercom/tests/lock-subscribe.test.mjs
git commit -m "feat(lock): channel-wake async subscribers on notify=all release" -- plugins/intercom/mcp/intercom-server.impl.mjs plugins/intercom/tests/lock-subscribe.test.mjs
```

---

## Task 5: `lock(wait)` — drop self-timeout, wire abort signal

**Files:**
- Modify: `plugins/intercom/lib/config.mjs` (`LOCK_WAIT_TIMEOUT` default)
- Modify: `plugins/intercom/mcp/intercom-server.impl.mjs` (`waitThenAcquire`, `lockAcquireText`, `lock` registerTool callback)
- Test: `plugins/intercom/tests/lock-tools.test.mjs`

- [ ] **Step 1: Verify `waitForChange` treats `timeoutMs:0` as no-timeout**

Read `lib/storage/redis/watch.mjs`: confirm the `toTimer` (setTimeout) is armed only when `timeoutMs > 0`. If it always arms, the change is instead "pass no `timeoutMs`". Record the exact behavior before coding.

- [ ] **Step 2: Default `LOCK_WAIT_TIMEOUT` to 0 (no self-cap)**

In `lib/config.mjs`:
```javascript
// 0 = 不自定超时:lock(wait) 同步阻塞至获取或被 CC 取消(超时/中断,均发 notifications/cancelled,见 exp/mcp-forced-wait/FINDINGS.md §六)。
export const lockWaitTimeout = () => intOption('LOCK_WAIT_TIMEOUT', 0)
```

- [ ] **Step 3: Thread `extra.signal` into the lock handler chain**

⚠️ REBASE: confirm the `lock` registerTool callback signature post-indigo-otter. Change the `lock` tool registration callback to accept `extra` and pass its signal:
```javascript
  server.registerTool('lock', { /* …schema unchanged… */ },
    async (a, extra) => ({ content: [{ type: 'text', text: await handlers.lock(a, extra?.signal) }] }))
```
In `handlers.lock`, thread the signal to acquire:
```javascript
  async lock({ action, op, path, wait = false, ttl_s, note, notify, to }, signal = undefined) {
    if (action === 'acquire') return lockAcquireText({ op, path, wait, ttl_s, note, signal })
    // …rest unchanged…
  },
```
In `lockAcquireText`, accept and forward `signal`:
```javascript
async function lockAcquireText({ op, path, wait = false, ttl_s, note, signal }) {
  // …unchanged until the wait branch…
  return waitThenAcquire(target, from, sid, { ttl_s, note, signal })
}
```

- [ ] **Step 4: Use `timeoutMs:0` + `signal` in `waitThenAcquire`**

```javascript
async function waitThenAcquire(target, from, sid, { ttl_s, note, signal }) {
  await lockSubscribe(target.ns, target.canonical, { alias: from, sid, async: false })
  try {
    const { why } = await getWatchPort().waitForChange({
      targets: [lockKeyFor(target)],
      predicate: async () =>
        (await lockHeldByMe(target.ns, target.canonical, from)) ||
        (await lockFree(target.ns, target.canonical)),
      timeoutMs: lockWaitTimeout() * 1000, // 默认 0 = 无自定超时;CC MCP 超时/取消经 signal 兜底
      signal, // CC 超时/中断 → notifications/cancelled → abort → finally 退订(零孤儿,FINDINGS §六)
    })
    if (why === 'aborted') { diag(`lock wait→aborted ns=${target.ns} res=${target.canonical} by=${from}`); return lockWaitAborted({ resource: target.canonical, ns: target.ns }) }
    // …existing 'preexisting'/'change'/timeout handling unchanged…
```
Keep the existing `finally { await lockUnsubscribe(...) }` — it already cleans up on abort.

- [ ] **Step 5: Add the `lockWaitAborted` message helper**

In `lib/messages.mjs`:
```javascript
// lock(wait) 被 CC 取消(超时/用户中断)时的优雅收尾文案。订阅已在 finally 拆除。
export const lockWaitAborted = ({ resource, ns }) => L({ zh: `⏹️ 等待 ${ns === 'op' ? 'op:' : ''}${resource} 已被取消(超时或中断);订阅已清。可重发 lock(wait) 继续等;若需长期等待,考虑在后台任务里运行并用 TaskOutput 轮询。`, en: null })
```
Add `lockWaitAborted` to the messages import list in `intercom-server.impl.mjs`.

- [ ] **Step 6: Write a test for abort cleanup**

```javascript
t('lock(wait) aborted via signal unsubscribes and returns aborted message', async () => {
  await withTestNs(async () => {
    await lockAcquire('op', 'deploy', 'crimson-fox', { ttlS: 0 }) // held by other
    const ac = new AbortController()
    const p = handlers.lock({ action: 'acquire', op: 'deploy', wait: true }, ac.signal) // from=amber-fox via sid
    await new Promise((r) => setTimeout(r, 50)) // let it subscribe + block
    assert.equal((await listLockSubscribers('op', 'deploy')).length, 1, '阻塞期间应有订阅')
    ac.abort()
    const out = await p
    assert.match(out, /已被取消|取消/, '应返回 aborted 文案')
    assert.equal((await listLockSubscribers('op', 'deploy')).length, 0, 'abort 后订阅应被 finally 清除')
  })
})
```
⚠️ Requires the test harness to set the waiter's sid via `CLAUDE_CODE_SESSION_ID` and the holder under a different alias. Confirm `getWatchPort()` in the test env honors the abort signal (it should — `waitForChange` wires `signal.addEventListener('abort', onAbort)`).

- [ ] **Step 7: Run tests**

Run: `cd plugins/intercom && bun test tests/lock-tools.test.mjs tests/lock-subscribe.test.mjs`
Expected: all PASS, including the new abort test.

- [ ] **Step 8: Commit**

```bash
git add plugins/intercom/lib/config.mjs plugins/intercom/lib/messages.mjs plugins/intercom/mcp/intercom-server.impl.mjs plugins/intercom/tests/lock-tools.test.mjs
git commit -m "feat(lock): wait blocks with no self-timeout, abort-graceful via MCP cancellation" -- plugins/intercom/lib/config.mjs plugins/intercom/lib/messages.mjs plugins/intercom/mcp/intercom-server.impl.mjs plugins/intercom/tests/lock-tools.test.mjs
```

---

## Task 6: Update the existing handoff test that baked in no-wake

**Files:**
- Modify: `plugins/intercom/tests/lock-handoff.test.mjs` (the test at ~lines 90-99 that exercised handoff to a standalone subscriber and asserted only that handoff succeeds)

- [ ] **Step 1: Read the current test**

Read `tests/lock-handoff.test.mjs` around the standalone-subscribe handoff scenario. Identify the assertion block that ends at handoff success without checking wake.

- [ ] **Step 2: Add the wake assertion**

Extend that test so that, when the standalone (`async:true`) subscriber is handed the lock, it also asserts a `wake:true` notice landed in the subscriber's inbox:
```javascript
  // 交接给独立(async:true)订阅者后,应有 wake:true 通知投到其信箱(stranding 修复)。
  const inbox = await getMessageStore().list({ kind: 'inbox', sid: <subscriberSid>, box: 'new' })
  assert.equal(inbox.length, 1)
  assert.equal(inbox[0].wake, true)
```
⚠️ If indigo-otter migrated/renamed assertions in this file, rebase onto their version. Ensure the subscriber is registered with `async: true` (matching the standalone-subscribe path).

- [ ] **Step 3: Run test**

Run: `cd plugins/intercom && bun test tests/lock-handoff.test.mjs`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add plugins/intercom/tests/lock-handoff.test.mjs
git commit -m "test(lock): assert handoff to idle subscriber now wakes it" -- plugins/intercom/tests/lock-handoff.test.mjs
```

---

## Task 7: Docs + wording writeback

**Files:**
- Modify: `plugins/intercom/lib/locks.mjs` (stale `.waits` comments at ~160/180)
- Modify: `plugins/intercom/lib/messages.mjs` (`descLock` wait + subscribe wording)
- Modify: `docs/ARCHITECTURE.md` (§10 wait/lock model)

- [ ] **Step 1: Fix stale `.waits` comments in locks.mjs**

Replace the `.waits`-referencing comments (~line 160 "唤醒仍靠 .waits lock-free wait" and ~line 180 "Phase 3 选 handoff 目标须按 sid 复核 .waits/<sid>/ 真值") with the current reality:
- Line ~160: `// 订阅存储只记「谁在等」;唤醒分两轨:async:false 阻塞等待者由 WatchPort 谓词自醒;async:true 异步订阅者由 release/handoff 经 channel wake:true 推送唤醒(§10)。`
- Line ~180: `// 选 handoff 目标优先 async:false 活等待者(WatchPort 即醒);async:true 退路靠 channel 唤醒。DEAD 订阅由 aliveState 过滤兜底。`

- [ ] **Step 2: Update `descLock` wait + subscribe wording**

⚠️ REBASE onto indigo-otter's `descLock`. In `lib/messages.mjs`:
- `wait`: replace `超时（约 30s）或被抢先则返回 ❌「可重试」` with `同步阻塞至获取/交接或被 CC 取消(超时/中断);被抢先返回 ❌「可重试」。无自定超时(默认),由 CC 的 MCP 调用超时兜底。`
- `action` subscribe clause: the promise `释放或交接时唤醒你` is now backed (channel wake) — keep it; optionally clarify `(idle 时经 channel 唤醒)`.

- [ ] **Step 3: Update ARCHITECTURE.md §10**

In the §10 wait/lock section, update to reflect: (a) `lock(wait)` blocks with no self-timeout, relying on CC's MCP timeout + cancellation (cite `exp/mcp-forced-wait/FINDINGS.md` §六); (b) lock subscribers split by `async` flag — sync waiters woken by WatchPort, async subscribers woken by channel `wake:true` on release/handoff. Read the section first, edit the specific lock/wait paragraphs only.

- [ ] **Step 4: Verify messages module + run full suite**

Run: `cd plugins/intercom && node -e "import('./lib/messages.mjs').then(()=>console.log('ok'))" && bun test`
Expected: `ok` + full suite green.

- [ ] **Step 5: Commit**

```bash
git add plugins/intercom/lib/locks.mjs plugins/intercom/lib/messages.mjs docs/ARCHITECTURE.md
git commit -m "docs(lock): wait-no-timeout + subscribe-wake reality; drop stale .waits refs" -- plugins/intercom/lib/locks.mjs plugins/intercom/lib/messages.mjs docs/ARCHITECTURE.md
```

---

## Task 8: Final adversarial review + full suite

- [ ] **Step 1: Run the complete test suite**

Run: `cd plugins/intercom && bun test`
Expected: all green (note baseline count from before, e.g. 470+).

- [ ] **Step 2: Dispatch an adversarial subagent review**

Review the full diff (`git diff <base>..HEAD -- plugins/intercom/ docs/ARCHITECTURE.md`) against the code for: (a) does an idle `async:true` subscriber now reliably get a `wake:true` inbox message on both handoff and release? (b) are sync `async:false` waiters never sent a redundant notice? (c) does `lock(wait)` with `timeoutMs:0` + `signal` actually unsubscribe on abort (no orphan)? (d) any lock-holder display surface (now in `list`) still shows holder aliveState? (e) self-send guard (`alias !== from`) and best-effort try/catch correct?

- [ ] **Step 3: Address findings, re-run suite, final commit if needed.**

---

## Self-Review Notes (author)

- **Spec coverage:** Task 1 = `async` field (Point 2); Tasks 3-4 = B channel-wake (the fix); Task 5 = wait-no-timeout + abort (Point 1, POC-validated); Task 6 = update the buggy-behavior test; Task 7 = docs/wording; (a) holder-visibility = preserved by indigo-otter's `list` reusing `lockListRow`, verified in Task 8 step (d).
- **Type consistency:** subscriber rec shape `{alias, sid, ts, async}` consistent across `lockSubscribe`/`listSubscribers`/`chooseHandoffTarget`/release. Message helpers `lockHandoffWakeBody`/`lockReleaseWakeBody`/`lockWaitAborted` defined in Task 2/5, used in Tasks 3/4/5.
- **Best-effort caveat (documented, accepted by user — decision (a) = no TTL):** on a non-patched deployment where channel push is disabled, the `wake:true` notice is dropped → an idle subscriber may still not wake. This is the SAME limitation as all `wake:true`; the user chose visibility-at-inspect (holder aliveState in `list`) over a TTL backstop. The 2s pump poll re-pushes on patched deployments; no auto-reclaim is added.
