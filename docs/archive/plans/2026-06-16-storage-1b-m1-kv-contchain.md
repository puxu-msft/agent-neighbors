# Plan 1B-M1 — KV cutover: build enabler + contchain → KVStore

> ⚠️ **已归档·时点快照(仅供溯源)。** storage-1b 阶段1 的 M1 里程碑：搭好「裸钩子能加载 `storage/`」的构建前置 + 把首个真实消费者 `contchain` 切到 `KVStore`（async incr/get/put）。
> **现状：已实现、其后被取代——** 端口切换已落地，但其后多处演进使本计划的机制过时：① `common/lib/`→`plugins/intercom/lib/`、esbuild bundle + `scripts/lib/` 递归镜像 + `bundle-freshness` 测试**全删**（源即唯一真值，无派生物）；② `KVStore` 工厂降为内部 `kvbase`、`contchain` 续跑计数并入 **SessionStore `session:cont:<sid>`**（R3 端口收口）；③ FS 后端删除，Redis 唯一。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) §5 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。

> Worktree `feat/storage-1b`. First real consumer cutover. Scope kept to the most isolated leaf (`contchain`, consumed only by `on-stop.mjs`) plus the one infra prerequisite all future hook cutovers need: assembling `common/lib/storage/` into the bare-hook `scripts/lib/`.

**Goal:** (A) ~~make `build/build.mjs` mirror `common/lib/` **recursively** so `scripts/lib/storage/**` exists for bare hooks~~（现：bundle + `scripts/lib/` 镜像已删，钩子直接 `../lib` 解析唯一真源 `plugins/intercom/lib/`，无构建步骤）; (B) route `contchain` through `KVStore` (async, `incr`/`get`/`put`), awaiting it in `on-stop.mjs` — preserving on-stop's golden-puma de-dup logic unchanged.

**Why these together:** `contchain.mjs` (bare-loaded by `on-stop`) will import `./storage/index.mjs`; that path only exists in `scripts/lib/` after the recursive-assembly change. So (A) is the prerequisite for (B) and for every later hook milestone.

**Invariants:** `npm test` green at the end; `npm run build` regenerates `scripts/lib/**` + bundles and `git status` is clean (bundle-freshness asserts byte-equality); on-stop's external behavior unchanged (de-dup display filter + commit-all preserved).

---

## Task 1: Recursive lib assembly (build enabler)

**Files:** Modify `build/build.mjs`, `tests/bundle-freshness.test.mjs`

- [ ] **Step 1: Replace `assembleLib` with a recursive mirror + add `listLibFiles`.** In `build/build.mjs`, replace the existing `assembleLib()` function with:

```js
// 递归列出 lib 下所有 .mjs 的相对路径（含子目录，如 storage/index.mjs、storage/fs/kv.mjs）。
// build 与 freshness 测试共用，保证"源集合"单一定义。
export function listLibFiles(dir, prefix = '') {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...listLibFiles(join(dir, e.name), rel))
    else if (e.name.endsWith('.mjs')) out.push(rel)
  }
  return out
}

// 把 common/lib 递归镜像到 plugins/neighbors/scripts/lib（含 storage/ 子树）：
// 先整体删除目标再逐文件复制，保证目标是源的精确字节副本、无陈旧（freshness 测试以此为断言）。
export function assembleLib() {
  const srcDir = abs(LIB_SRC)
  const destDir = abs(LIB_DEST)
  rmSync(destDir, { recursive: true, force: true })
  const files = listLibFiles(srcDir)
  for (const rel of files) {
    const dest = join(destDir, rel)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(srcDir, rel), dest)
  }
  return files
}
```

(The existing imports already include `readdirSync, copyFileSync, rmSync, mkdirSync, existsSync` and `join`; add `dirname` to the `node:path` import — it's used now. `existsSync` may become unused; leave or remove per lint.)

- [ ] **Step 2: Update freshness test (b) to compare recursively.** In `tests/bundle-freshness.test.mjs`, change the import `from '../build/build.mjs'` to also import `listLibFiles`, and replace the `生成的裸 lib 副本...字节一致` test body with:

```js
test(`生成的 ${LIB_DEST} 与 ${LIB_SRC} 字节一致（递归，若失败请运行 npm run build 并提交）`, () => {
  const srcDir = abs(LIB_SRC)
  const destDir = abs(LIB_DEST)
  const srcFiles = listLibFiles(srcDir).sort()
  const destFiles = listLibFiles(destDir).sort()
  assert.deepEqual(destFiles, srcFiles, '裸副本（含子目录）须与 common/lib 完全一致')
  for (const rel of srcFiles) {
    assert.equal(
      readFileSync(join(destDir, rel), 'utf8'),
      readFileSync(join(srcDir, rel), 'utf8'),
      `${rel} 字节须与 common/lib 一致`,
    )
  }
})
```

- [ ] **Step 3: Build + verify.** Run `npm run build` (assembles recursively; `scripts/lib/storage/` now exists). Then `node -e "import('./plugins/neighbors/scripts/lib/storage/index.mjs').then(()=>console.log('OK'))"` → `OK` (proves the mirrored storage tree resolves its relative imports). Then `git status --short` — the new `plugins/neighbors/scripts/lib/storage/**` files appear (untracked) + any pruned/changed lib files.

- [ ] **Step 4: Run full suite.** `npm test` → all green (incl. the updated freshness test and `plugin-assets`; if `plugin-assets.test.mjs` asserts the hook-loadable file set and now sees `storage/`, update it minimally to allow the storage subtree — only if it fails).

- [ ] **Step 5: Commit** (the build change + the regenerated mirror are one logical change):
```bash
git add -- build/build.mjs tests/bundle-freshness.test.mjs plugins/neighbors/scripts/lib
git commit -m "build(storage): scripts/lib 递归镜像 common/lib（纳入 storage/ 供裸钩子加载）" -- build/build.mjs tests/bundle-freshness.test.mjs plugins/neighbors/scripts/lib
```
(If `plugin-assets.test.mjs` was edited, add it to both the `add` and `commit` pathspecs.)

---

## Task 2: contchain → KVStore (async), await in on-stop

**Files:** Modify `common/lib/contchain.mjs`, `plugins/neighbors/scripts/on-stop.mjs`, `tests/contchain.test.mjs`

- [ ] **Step 1: Make `tests/contchain.test.mjs` async (failing first).** Replace its test with:

```js
test('read 默认 0；bump 累加；reset 归零；按 sid 隔离', async () => {
  assert.equal(await readChain('s1'), 0)
  await bumpChain('s1'); await bumpChain('s1'); assert.equal(await readChain('s1'), 2)
  await resetChain('s1'); assert.equal(await readChain('s1'), 0)
  await bumpChain('s1'); assert.equal(await readChain('s2'), 0)
})
```

- [ ] **Step 2: Run, verify FAIL** — `node --test tests/contchain.test.mjs` → fails (current sync `readChain` returns a number, but after Step 3 it returns a Promise; before Step 3 the `await` on a number passes trivially, so to see a real RED, run AFTER Step 3 edit OR accept that this test is a guard). Pragmatic: proceed to Step 3, then this test must pass.

- [ ] **Step 3: Rewrite `common/lib/contchain.mjs`:**

```js
// 每会话"连续 Stop-block 续跑次数"。经 KVStore（cont 命名空间）：incr 原子自增（§5.3，消除异步让步点下的丢更）。
// 仍是单写者（同会话同时至多一个 Stop 钩子；PostToolUse 不碰），incr 为硬化。
import { getKvStore } from './storage/index.mjs'

const key = (sid) => ({ ns: 'cont', id: sid })
export async function readChain(sid) { return (await getKvStore().get(key(sid)))?.chain ?? 0 }
export async function bumpChain(sid) { return getKvStore().incr(key(sid), 'chain') }
export async function resetChain(sid) { return getKvStore().put(key(sid), { chain: 0 }) }
```

- [ ] **Step 4: Await the 3 calls in `plugins/neighbors/scripts/on-stop.mjs`.** Change exactly these (keep ALL surrounding de-dup logic — channelMode/channelPushed/display — untouched):
  - line ~24 `resetChain(sid)` → `await resetChain(sid)`
  - line ~30 `if (cap > 0 && readChain(sid) >= cap)` → `if (cap > 0 && await readChain(sid) >= cap)`
  - line ~31 `resetChain(sid)` → `await resetChain(sid)`
  - line ~36 `bumpChain(sid)` → `await bumpChain(sid)`
  (`on-stop.mjs` is already a top-level-`await` script, so these are valid.)

- [ ] **Step 5: Run targeted tests.** `node --test tests/contchain.test.mjs tests/hook-stop.test.mjs` → all pass. (`hook-stop` spawns on-stop as a subprocess; its external block/exit behavior is unchanged, so it should pass. If it fails because it imported `contchain` functions and called them sync, make those call sites `await`.)

- [ ] **Step 6: Build + full suite.** `npm run build` (re-assembles `scripts/lib/contchain.mjs` + rebuilds bundles). `npm test` → all green. `git status --short` → confirm only the regenerated `scripts/lib/contchain.mjs` (+ bundles if changed) are dirty; stage them.

- [ ] **Step 7: Commit** (pathspec incl. regenerated artifacts):
```bash
git add -- common/lib/contchain.mjs plugins/neighbors/scripts/on-stop.mjs tests/contchain.test.mjs plugins/neighbors/scripts/lib/contchain.mjs
git commit -m "refactor(storage): contchain 经 KVStore.incr（async），on-stop await（保留 de-dup 语义）" -- common/lib/contchain.mjs plugins/neighbors/scripts/on-stop.mjs tests/contchain.test.mjs plugins/neighbors/scripts/lib/contchain.mjs
```
(Add the two `*.bundle.mjs` paths to both pathspecs only if `git status` shows them changed.)

---

## Self-review
- Build recursive mirror is the enabler for ALL later hook cutovers (M2/M5/M6) — done once here.
- `contchain` is the only leaf consumed by exactly one hook (`on-stop`), so the async ripple is fully contained; cursor/deliver (6 consumers) are deferred to a later milestone.
- on-stop's de-dup logic (channelMode/channelPushed/display/commit-all) is **not** touched — only the 3 contchain calls get `await`.
- §5.3 `incr` applied (single-writer today, hardening for async).
- bundle-freshness updated to recurse; `git status` clean after build proves artifacts committed.
- Type consistency: `readChain->Promise<number>`, `bumpChain->Promise<number>`, `resetChain->Promise<void>`; key `{ns:'cont',id:sid}`.
