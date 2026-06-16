// 资源区段锁（advisory，协作模型）。经 LockStore 端口落盘：tryCreate(O_EXCL) 原子建 + lease 守护的 steal/remove（防 ABA）。
// 存活/租约用心跳（§heartbeat）：持有者 beat 自动续约；DEAD 或超 LOCK_HOLD_TTL 未活动 → 可回收。
// 同资源 acquire 在进程内经 withKeyLock(acquire:id) 串行，消除 verify-min 的异步让步交错。
import { createHash, randomUUID } from 'node:crypto'
import { canonicalizeResource } from './paths.mjs'
import { conflict } from './lockoverlap.mjs'
import { aliveState, lastBeatMs } from './heartbeat.mjs'
import { lockHoldTtl } from './config.mjs'
import { getLockStore } from './storage/index.mjs'
import { withKeyLock } from './storage/mutex.mjs'

export function lockId(canonical) { return createHash('sha256').update(canonical).digest('hex').slice(0, 16) }

// LockStore.list 返回全部记录；锁记录须含字符串 resource + holder_alias（滤掉别名认领记录/畸形项）。
function isLockRec(rec) { return rec && typeof rec.resource === 'string' && typeof rec.holder_alias === 'string' }
async function listLocks() { return (await getLockStore().list()).filter(isLockRec) }

// 可回收 ⟺ 持有者 DEAD（无存活会话）/ 遗弃（beat 超 LOCK_HOLD_TTL 未刷）/ 显式 ttl_s 过期。
function reclaimable(rec, now = Date.now()) {
  const beat = lastBeatMs(rec.holder_alias)
  if (beat === null) return true
  const holdMs = lockHoldTtl() * 1000
  if (holdMs > 0 && now - beat >= holdMs) return true
  if (rec.ttl_s > 0 && now - Date.parse(rec.acquired_ts) >= rec.ttl_s * 1000) return true
  return false
}

function overlapsCanon(resA, canonB) {
  let ca
  try { ca = canonicalizeResource(resA) } catch { return false }
  return conflict(ca, canonB)
}
const keyOf = (r) => `${r.acquired_ts}|${r.id}` // 总序：早 acquired_ts 优先，同则 id 字典序

// 获取（A2 重试循环）。返回 {held, resource, holder, holderState?, conflictResource?, reentrant?}。
// 整个重试循环在 withKeyLock(acquire:id) 内串行：保证 create 与随后 re-list 之间无同资源异步交错。
export function lockAcquire(resource, holderAlias, { ttlS = 0, note } = {}) {
  const canonical = canonicalizeResource(resource)
  const id = lockId(canonical)
  const store = getLockStore()
  return withKeyLock(`acquire:${id}`, async () => {
    for (let attempt = 0; attempt < 16; attempt++) {
      // 1) 扫重叠：回收可回收者（lease 守护 steal），记下首个存活冲突
      let live = null
      for (const rec of await listLocks()) {
        if (!overlapsCanon(rec.resource, canonical)) continue
        if (reclaimable(rec)) { await store.steal(rec.id, rec.lease); continue }
        live = rec; break
      }
      if (live) {
        if (live.id === id && live.holder_alias === holderAlias) return { held: true, resource: canonical, holder: holderAlias, reentrant: true }
        return { held: false, resource: canonical, holder: live.holder_alias, holderState: aliveState(live.holder_alias), conflictResource: live.resource }
      }
      // 2) 无存活冲突 → tryCreate 原子建（带 lease 代次）
      const rec = { resource: canonical, holder_alias: holderAlias, acquired_ts: new Date().toISOString(), ttl_s: ttlS, lease: randomUUID() }
      if (note) rec.note = String(note)
      if (!(await store.tryCreate(id, rec))) continue // EEXIST：被重占 → 重读循环
      // 3) 重叠 verify-min（不同 id 但重叠的并发创建去重）：有更优先的重叠存活锁 → 我让位（删己锁，安全），退避
      const mineKey = keyOf({ acquired_ts: rec.acquired_ts, id })
      const rivals = (await listLocks()).filter((r) => r.id !== id && !reclaimable(r) && overlapsCanon(r.resource, canonical))
      if (rivals.some((r) => keyOf(r) < mineKey)) { await store.remove(id, rec.lease); continue }
      return { held: true, resource: canonical, holder: holderAlias }
    }
    return { held: false, resource: canonical, error: 'retry-exhausted' }
  })
}

export async function lockRelease(resource, holderAlias) {
  const canonical = canonicalizeResource(resource)
  const id = lockId(canonical)
  const store = getLockStore()
  const rec = await store.read(id)
  if (!rec) return { released: false, reason: 'not-found', resource: canonical }
  if (rec.holder_alias !== holderAlias) return { released: false, reason: 'not-holder', holder: rec.holder_alias, resource: canonical }
  await store.remove(id, rec.lease)
  return { released: true, resource: canonical }
}

export async function lockList() {
  return (await listLocks()).filter((r) => !reclaimable(r)).map((r) => ({
    resource: r.resource, holder: r.holder_alias, state: aliveState(r.holder_alias),
    acquired_ts: r.acquired_ts, ttl_s: r.ttl_s || 0, note: r.note,
  }))
}

// lockFree watcher 谓词：与 canonical 冲突的存活锁是否全部消失。
export async function lockFree(resource) {
  const canonical = canonicalizeResource(resource)
  return !(await listLocks()).some((r) => overlapsCanon(r.resource, canonical) && !reclaimable(r))
}
// 当前与 canonical 冲突的存活持有者别名（无则 null）。供 watcher holder-gone 判定。
export async function lockHolder(resource) {
  const canonical = canonicalizeResource(resource)
  for (const r of await listLocks()) if (overlapsCanon(r.resource, canonical) && !reclaimable(r)) return r.holder_alias
  return null
}
// GC：清所有可回收锁（lease 守护 steal）。SessionStart best-effort 调用。
export async function gcLocks() {
  const store = getLockStore()
  for (const r of await listLocks()) if (reclaimable(r)) await store.steal(r.id, r.lease)
}
