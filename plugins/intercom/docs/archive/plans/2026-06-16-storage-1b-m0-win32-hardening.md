# Plan 1B-M0 — Win32/NTFS FS Hardening

> ⚠️ **已归档·时点快照(仅供溯源)。** storage-1b 阶段1（6 端口存储抽象）的 M0 里程碑：把 FS 后端在原生 Win32/NTFS 上做正确（rename 非单胜出、EPERM 重试），不动 POSIX 行为。
> **现状：已实现、其后整体不再适用——** 6 端口存储抽象已落地，但其后 **FS 后端被整体删除、Redis 成唯一后端**，故本计划针对 FS 的 H1/H2（`atomicWriteJson` rename 重试、`claim` 的 O_EXCL 单胜出、`createJsonExclusive`、NTFS/9p 语义）**随 FS 删除而失效**——Redis 下单胜出靠单 Lua（`CLAIM_LUA`）、`common/lib/` 已迁 `plugins/intercom/lib/`。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) §5 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。

> Bite-sized TDD plan. Executed in worktree `feat/storage-1b`. Adapter/store-internal only — no consumer cutover; the existing suite must stay green throughout.

**Goal:** Make the FS storage layer correct on native Win32/NTFS (jade-vole's real-NTFS findings) without changing POSIX behavior (zero-cost on POSIX — never enters the retry/marker-contention branch).

**Two fixes:**
- **H2** — `atomicWriteJson`'s `rename(tmp→dest)` throws `EPERM`/`EACCES`/`EBUSY` on Win32 when a reader holds `dest`. Add a bounded synchronous backoff-retry around the rename.
- **H1** — Win32 `rename(from→to)` is not a reliable single-winner (concurrent renames all "succeed", one lands), so `claim`'s `moveMessage`-based single-winner double-delivers. Re-implement `claim` to arbitrate the sole winner via O_EXCL (`createJsonExclusive` on `cur/<id>`), which is atomic on both Win32 and POSIX; this also stamps `claimed_ts` atomically (removes the old "briefly absent" window).

---

## Task 1: H2 — `atomicWriteJson` rename retry

**Files:** Modify `common/lib/store.mjs`; Test `tests/store.test.mjs` (add cases)

- [ ] **Step 1: Add failing tests** — append to `tests/store.test.mjs` (it already imports from store.mjs; add `renameWithRetry` to the import and add these tests):

```js
test('renameWithRetry：正常重命名成功（POSIX 首次即成）', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-rwr-')))
  const tmp = join(dir, 'a.tmp'); const dst = join(dir, 'a.json')
  writeFileSync(tmp, '{"x":1}')
  renameWithRetry(tmp, dst)
  assert.equal(readFileSync(dst, 'utf8'), '{"x":1}')
})
test('renameWithRetry：非瞬时错误（ENOENT 源）立即抛、不重试', () => {
  assert.throws(() => renameWithRetry(join(tmpdir(), 'nb-nope-src'), join(tmpdir(), 'nb-nope-dst')), /ENOENT/)
})
test('atomicWriteJson 走 renameWithRetry 仍原子落盘', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-aw-')))
  const f = join(dir, 'k.json')
  atomicWriteJson(f, { a: 1 })
  assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')), { a: 1 })
})
```

Ensure the test file's imports include `writeFileSync, readFileSync` from `node:fs` (add if missing) and `renameWithRetry` from `../common/lib/store.mjs`.

- [ ] **Step 2: Run, verify FAIL** — `node --test tests/store.test.mjs` → fails (`renameWithRetry` not exported).

- [ ] **Step 3: Implement in `common/lib/store.mjs`** — add the helper and route `atomicWriteJson` through it. Add `renameSync` is already imported. Insert near the top (after imports):

```js
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
// Win32/NTFS：rename(tmp→dest) 在有读者持有 dest 时瞬时抛 EPERM/EACCES/EBUSY；短退避重试（同步）。
// POSIX：rename 原子覆盖，永不进重试分支（零成本）。详见 spec「Windows 注意事项」。
export function renameWithRetry(from, to, attempts = 10) {
  for (let i = 0; ; i++) {
    try { renameSync(from, to); return }
    catch (e) {
      if (i >= attempts || !RENAME_RETRY_CODES.has(e.code)) throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 + i * 5) // 同步退避 ~5..50ms
    }
  }
}
```

Then change `atomicWriteJson`'s last line from `renameSync(tmp, file)` to `renameWithRetry(tmp, file)`.

- [ ] **Step 4: Run, verify PASS** — `node --test tests/store.test.mjs` → all pass (existing + 3 new).

- [ ] **Step 5: Commit** (pathspec):
```bash
git commit -m "fix(storage): atomicWriteJson rename 在 Win32 EPERM/EACCES/EBUSY 短退避重试（H2）" -- common/lib/store.mjs tests/store.test.mjs
```

---

## Task 2: H1 — `claim` O_EXCL single-winner arbitration

**Files:** Modify `common/lib/storage/fs/message.mjs`; Test `tests/contract/message-contract.mjs` (add concurrent-claim case)

- [ ] **Step 1: Add a failing/clarifying contract test** — append inside `messageContract` in `tests/contract/message-contract.mjs`:

```js
  test(`[${label}] 并发 claim 仅一个胜出（O_EXCL 仲裁）`, async () => {
    const s = getStore()
    await s.publish({ kind: 'inbox', alias: 'bob', box: 'new' }, { id: '01C', from: 'x', body: 'hi' })
    const r = await Promise.all([s.claim('bob', '01C'), s.claim('bob', '01C'), s.claim('bob', '01C')])
    assert.equal(r.filter(Boolean).length, 1, '并发 claim 应只有一个胜出')
    assert.deepEqual((await s.list({ kind: 'inbox', alias: 'bob', box: 'cur' })).map((m) => m.id), ['01C'])
    assert.deepEqual((await s.list({ kind: 'inbox', alias: 'bob', box: 'new' })).map((m) => m.id), [])
  })
```

- [ ] **Step 2: Run, verify current state** — `node --test tests/contract/fs-message.test.mjs` → the new test PASSES already on POSIX with the old rename impl (rename is single-winner on ext4), but is the regression guard for H1. Confirm green; if it somehow fails, that's a real signal. (The point of H1 is to make it ALSO hold on Win32 via O_EXCL.)

- [ ] **Step 3: Re-implement `claim` in `common/lib/storage/fs/message.mjs`** — replace the whole file with:

```js
// common/lib/storage/fs/message.mjs
import { join } from 'node:path'
import { unlinkSync } from 'node:fs'
import { writeMessage, listMessages, maxId, readJson, createJsonExclusive } from '../../store.mjs'
import { broadcastDir, broadcastTmpDir, inboxNew, inboxCur, inboxTmp } from '../../paths.mjs'

const ID_RE = /^[A-Za-z0-9_-]+$/ // 防 id 含路径穿越字符

function loc(channel) {
  if (channel.kind === 'broadcast') return { dir: broadcastDir(), tmp: broadcastTmpDir() }
  if (channel.kind === 'inbox') {
    const box = channel.box || 'new'
    return { dir: box === 'cur' ? inboxCur(channel.alias) : inboxNew(channel.alias), tmp: inboxTmp(channel.alias) }
  }
  throw new Error(`未知 channel：${JSON.stringify(channel)}`)
}

export function createFsMessageStore() {
  return {
    // FS 排序令牌 = msg.id（单机单时钟）。返回 order 以统一契约（Redis 阶段返回 seq）。
    async publish(channel, msg) { const { dir, tmp } = loc(channel); writeMessage(dir, tmp, msg); return { order: msg.id } },
    async list(channel) { const { dir } = loc(channel); return listMessages(dir).map((m) => ({ ...m, _order: m.id })) },
    async maxId(channel) { const { dir } = loc(channel); return maxId(dir) },
    // 单一胜出：用 O_EXCL 抢建 cur/<id>（Win32 rename 非可靠单胜出，createJsonExclusive 在 Win32+POSIX 皆原子独占）。
    // 胜出者把 {...msg, claimed_ts} 原子写入 cur（无 claimed_ts 缺失窗口）；无论胜负都幂等清掉 new/<id>。
    async claim(alias, id) {
      if (!ID_RE.test(id)) return false
      const src = join(inboxNew(alias), `${id}.json`)
      const dst = join(inboxCur(alias), `${id}.json`)
      const msg = readJson(src)
      if (!msg) return false // 已被认领 / 不存在
      const won = createJsonExclusive(dst, { ...msg, claimed_ts: new Date().toISOString() })
      try { unlinkSync(src) } catch { /* 已移走/ENOENT 忽略 */ }
      return won
    },
  }
}
```

- [ ] **Step 4: Run, verify PASS** — both:
  - `node --test tests/contract/fs-message.test.mjs` → all pass (incl. existing claim test + new concurrent test).
  - `npm test` → full suite still green (claim is only used by the contract here; no consumer uses MessageStore yet).

- [ ] **Step 5: Commit** (pathspec):
```bash
git commit -m "fix(storage): claim 改 O_EXCL 仲裁单一胜出（Win32 rename 非可靠），claimed_ts 原子盖（H1）" -- common/lib/storage/fs/message.mjs tests/contract/message-contract.mjs
```

---

## Task 3: Spec — "Windows 注意事项"

**Files:** Modify `docs/archive/specs/2026-06-16-storage-abstraction-design.md`

- [ ] **Step 1: Append a section** near the end (before §14 风险与回退, or after §11):

```markdown
## §11a Windows / NTFS 注意事项（jade-vole 真机实测，exp/win-fs-poc/）

FS 后端默认 POSIX 语义；以下两点使其可移植到 Win32 原生 NTFS（POSIX 零成本、不进加固分支）：
- **rename 非可靠单胜出**：Win32 下多进程并发 `rename(同 from→同 to)` 全返回 OK 但仅 1 个落地 → `claim` 若靠 rename 单胜出会重复投递。故 `claim` 用 **O_EXCL**（`createJsonExclusive` 抢 `cur/<id>`）仲裁单一胜出，rename 不再承担仲裁。`tryCreate`（锁）本就 O_EXCL，可靠。
- **rename 覆盖在读者持有 dest 时 EPERM**：`atomicWriteJson` 的 `rename(tmp→dest)` 在 Win32 有读者读 dest 时抛 EPERM/EACCES/EBUSY（读者侧无撕裂）。故包**短退避重试**（`renameWithRetry`）。
- **勿放 `/mnt/c`（9p）**：9p 上 `replace` 对读者非原子（读者见瞬时 ENOENT）；neighbors 目录须在原生 NTFS 或 ext4，不在 WSL 的 `/mnt/c` 挂载下。
- 可用原语（Win32 实测）：O_EXCL 建（单胜出可靠）、`kill(pid,0)` 验活、unlink 开着的文件（`FILE_SHARE_DELETE` 立即消失）、无读者时 rename 覆盖。
```

- [ ] **Step 2: Commit** (pathspec):
```bash
git commit -m "docs(storage): spec 增 Windows/NTFS 注意事项（rename 非单胜出 + EPERM 重试 + 勿放 /mnt/c）" -- docs/archive/specs/2026-06-16-storage-abstraction-design.md
```

---

## Self-review
- H1/H2 both covered with tests; H2 transient-EPERM path is Win32-only (covered by jade-vole's POC; POSIX test covers the non-transient-rethrow + normal-write paths).
- `claim` keeps the `ID_RE` path-traversal guard (was in `moveMessage`); drops the now-unused `moveMessage`/`atomicWriteJson` imports from message.mjs.
- No consumer touched; full suite stays green.
- Type consistency: `renameWithRetry(from,to,attempts?)`, `claim(alias,id)->bool` unchanged signature.
