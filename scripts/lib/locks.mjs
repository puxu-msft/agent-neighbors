// 资源区段锁（advisory，协作模型）。A2 原语：wx 原子获取 + 捕获-rename 偷陈旧锁（POC 实测 exp/lock-poc/）。
// 存活/租约用心跳（§heartbeat）：持有者 beat 自动续约；DEAD 或超 LOCK_HOLD_TTL 未活动 → 可回收。
import { createHash } from 'node:crypto'
import { readdirSync, renameSync, unlinkSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { canonicalizeResource, locksDir, lockCapDir } from './paths.mjs'
import { createJsonExclusive, readJson } from './store.mjs'
import { conflict } from './lockoverlap.mjs'
import { aliveState, lastBeatMs } from './heartbeat.mjs'
import { lockHoldTtl } from './config.mjs'

let capSeq = 0
export function lockId(canonical) { return createHash('sha256').update(canonical).digest('hex').slice(0, 16) }
function lockPath(id) { return join(locksDir(), `${id}.json`) }

function listLocks() {
  let names
  try { names = readdirSync(locksDir()) } catch { return [] }
  const out = []
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    const rec = readJson(join(locksDir(), n))
    if (rec && typeof rec.resource === 'string' && typeof rec.holder_alias === 'string') out.push({ id: n.slice(0, -5), ...rec })
  }
  return out
}

// 可回收 ⟺ 持有者 DEAD（无存活会话）/ 遗弃（beat 超 LOCK_HOLD_TTL 未刷）/ 显式 ttl_s 过期。
function reclaimable(rec, now = Date.now()) {
  const beat = lastBeatMs(rec.holder_alias)
  if (beat === null) return true
  const holdMs = lockHoldTtl() * 1000
  if (holdMs > 0 && now - beat >= holdMs) return true
  if (rec.ttl_s > 0 && now - Date.parse(rec.acquired_ts) >= rec.ttl_s * 1000) return true
  return false
}

// 捕获-rename 偷锁（源独占，POC 实测）：rename 锁→唯一捕获名，成功者独占（他人 ENOENT），随即丢弃。
function steal(id) {
  try {
    mkdirSync(lockCapDir(), { recursive: true })
    const cap = join(lockCapDir(), `${id}.${process.pid}.${Date.now()}.${capSeq++}`)
    renameSync(lockPath(id), cap)
    try { unlinkSync(cap) } catch { /* noop */ }
  } catch { /* ENOENT：他人已捕获，无妨 */ }
}

function overlapsCanon(resA, canonB) {
  let ca
  try { ca = canonicalizeResource(resA) } catch { return false }
  return conflict(ca, canonB)
}
const keyOf = (r) => `${r.acquired_ts}|${r.id}` // 总序：早 acquired_ts 优先，同则 id 字典序

// 获取（A2 重试循环）。返回 {held, resource, holder, holderState?, conflictResource?, reentrant?}。
export function lockAcquire(resource, holderAlias, { ttlS = 0, note } = {}) {
  const canonical = canonicalizeResource(resource)
  const id = lockId(canonical)
  for (let attempt = 0; attempt < 16; attempt++) {
    // 1) 扫重叠：回收可回收者，记下首个存活冲突
    let live = null
    for (const rec of listLocks()) {
      if (!overlapsCanon(rec.resource, canonical)) continue
      if (reclaimable(rec)) { steal(rec.id); continue }
      live = rec; break
    }
    if (live) {
      if (live.id === id && live.holder_alias === holderAlias) return { held: true, resource: canonical, holder: holderAlias, reentrant: true }
      return { held: false, resource: canonical, holder: live.holder_alias, holderState: aliveState(live.holder_alias), conflictResource: live.resource }
    }
    // 2) 无存活冲突 → wx 原子建
    const rec = { resource: canonical, holder_alias: holderAlias, acquired_ts: new Date().toISOString(), ttl_s: ttlS }
    if (note) rec.note = String(note)
    if (!createJsonExclusive(lockPath(id), rec)) continue // EEXIST：被重占 → 重读循环
    // 3) 重叠 verify-min（不同 id 但重叠的并发创建去重）：有更优先的重叠存活锁 → 我让位（删己锁，安全），退避
    const mineKey = keyOf({ acquired_ts: rec.acquired_ts, id })
    const rivals = listLocks().filter((r) => r.id !== id && !reclaimable(r) && overlapsCanon(r.resource, canonical))
    if (rivals.some((r) => keyOf(r) < mineKey)) { try { unlinkSync(lockPath(id)) } catch { /* noop */ } ; continue }
    return { held: true, resource: canonical, holder: holderAlias }
  }
  return { held: false, resource: canonical, error: 'retry-exhausted' }
}

export function lockRelease(resource, holderAlias) {
  const canonical = canonicalizeResource(resource)
  const id = lockId(canonical)
  const rec = readJson(lockPath(id))
  if (!rec) return { released: false, reason: 'not-found', resource: canonical }
  if (rec.holder_alias !== holderAlias) return { released: false, reason: 'not-holder', holder: rec.holder_alias, resource: canonical }
  try { unlinkSync(lockPath(id)) } catch { /* noop */ }
  return { released: true, resource: canonical }
}

export function lockList() {
  return listLocks().filter((r) => !reclaimable(r)).map((r) => ({
    resource: r.resource, holder: r.holder_alias, state: aliveState(r.holder_alias),
    acquired_ts: r.acquired_ts, ttl_s: r.ttl_s || 0, note: r.note,
  }))
}

// lockFree watcher 谓词：与 canonical 冲突的存活锁是否全部消失。
export function lockFree(resource) {
  const canonical = canonicalizeResource(resource)
  return !listLocks().some((r) => overlapsCanon(r.resource, canonical) && !reclaimable(r))
}
// 当前与 canonical 冲突的存活持有者别名（无则 null）。供 watcher holder-gone 判定。
export function lockHolder(resource) {
  const canonical = canonicalizeResource(resource)
  for (const r of listLocks()) if (overlapsCanon(r.resource, canonical) && !reclaimable(r)) return r.holder_alias
  return null
}
// GC：清所有可回收锁（捕获-rename）。SessionStart best-effort 调用。
export function gcLocks() {
  for (const r of listLocks()) if (reclaimable(r)) steal(r.id)
}
