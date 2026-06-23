// 资源区段锁（advisory，协作模型）。经 LockStore 端口落盘：tryCreate(O_EXCL) 原子建 + lease 守护的 steal/remove（防 ABA）。
// 存活/租约用心跳（§heartbeat）：持有者 beat 自动续约；DEAD 或超 LOCK_HOLD_TTL 未活动 → 可回收。
// 同资源 acquire 在进程内经 withKeyLock(acquire:id) 串行，消除 verify-min 的异步让步交错。
import { createHash, randomUUID } from 'node:crypto'
import { conflict } from './lockoverlap.mjs'
import { aliveState, lastBeatMs } from './heartbeat.mjs'
import { lockHoldTtl } from './config.mjs'
import { getLockStore } from './storage/index.mjs'
import { withKeyLock } from './storage/mutex.mjs'

// lockId 非对称（向后兼容）：path 锁 = sha256(canonical)（与旧版字节相同 → 既有 path 锁 id 不变、零孤儿）；
// op 锁 = sha256('op:'+canonical)。op 名禁 ':'、path canonical 不含 ':' → 两命名空间 id 永不撞。
export function lockId(ns, canonical) {
  const input = ns === 'op' ? `op:${canonical}` : canonical
  return createHash('sha256').update(input).digest('hex').slice(0, 16)
}

// LockStore.list 返回全部记录；锁记录须含字符串 resource + holder_alias（纯防御:滤掉半写/外部写/畸形项）。
// 注:别名认领已迁出 lock 键空间（独立 ns:alias,见 alias-claim.mjs）,此 guard 不再为别名而设,仅留作健壮性。
function isLockRec(rec) { return rec && typeof rec.resource === 'string' && typeof rec.holder_alias === 'string' }
async function listLocks() { return (await getLockStore().list()).filter(isLockRec) }

// 可回收 ⟺ 持有者 DEAD（§6.0 三态，含本机崩溃 PID 快路径 + 跨机 beat 宽窗）/ 遗弃（beat 超 LOCK_HOLD_TTL 未刷）/ 显式 ttl_s 过期。
// §6.0 倒置后 lastBeatMs 枚举全部 .self（不再隐式按存活 PID 过滤），故 DEAD 判定改走 aliveState（含 deadLocalSids 快路径）；
// lastBeatMs 仅用于遗弃窗口（beat 陈旧但仍可寻址）判定。均为 async → 所有过滤站点改 Promise.all-by-index（快照一致，不引入双授予）。
async function reclaimable(rec, now = Date.now()) {
  if ((await aliveState(rec.holder_alias)) === 'DEAD') return true
  const beat = await lastBeatMs(rec.holder_alias)
  if (beat === null) return true
  const holdMs = lockHoldTtl() * 1000
  if (holdMs > 0 && now - beat >= holdMs) return true
  if (rec.ttl_s > 0 && now - Date.parse(rec.acquired_ts) >= rec.ttl_s * 1000) return true
  return false
}

// 锁记录 rec 与目标 {ns,canonical} 是否冲突（命名空间感知；rec.ns 缺省视作 path，兼容升级前无 ns 字段的旧锁）。
function overlaps(rec, ns, canonical) {
  return conflict({ ns: rec.ns, canonical: rec.resource }, { ns, canonical })
}
const keyOf = (r) => `${r.acquired_ts}|${r.id}` // 总序：早 acquired_ts 优先，同则 id 字典序

// 获取。返回 {held, resource, holder, holderState?, conflictResource?, reentrant?}。
// 后端能力分支：
//  · 支持原子提交的后端（Redis 暴露 acquireExclusive）→ 走 acquireViaAtomic：reclaimable/overlap 判定留 JS
//    （端口无关、保 per-port 混用），仅「偷可回收 + 残留重叠即中止 + 建己」由后端单段原子提交，
//    天然消除跨进程双授，无需 in-process mutex/verify-min。
//  · 否则（FS 同机）→ 走 acquireViaScan：整个重试循环在 withKeyLock(acquire:id) 内串行 + verify-min 总序去重。
export function lockAcquire(ns, canonical, holderAlias, { ttlS = 0, note } = {}) {
  const id = lockId(ns, canonical)
  const store = getLockStore()
  if (typeof store.acquireExclusive === 'function') return acquireViaAtomic(store, ns, canonical, id, holderAlias, { ttlS, note })
  return withKeyLock(`acquire:${id}`, () => acquireViaScan(store, ns, canonical, id, holderAlias, { ttlS, note }))
}

// 原子后端路径（Redis）：每轮在 JS 算重叠 + 端口无关 reclaimable → 把可回收者作 steals 传入原子 Lua。
// Lua 原子完成 偷可回收 + 残留重叠即中止 + SET NX 建己。held=false 时区分：
//  · 该冲突 id 在我本轮扫描内且被判活 → 真冲突，报告（含 holderState）；
//  · 否则（并发新建 / lease 已变 / 我判可回收但 Lua 时已非那代）→ 重扫重判（至多多一轮即收敛）。
async function acquireViaAtomic(store, ns, canonical, id, holderAlias, { ttlS, note }) {
  for (let attempt = 0; attempt < 16; attempt++) {
    const overlapping = (await listLocks()).filter((r) => overlaps(r, ns, canonical))
    const recl = await Promise.all(overlapping.map((r) => reclaimable(r)))
    const steals = overlapping.filter((_, i) => recl[i]).map((r) => ({ id: r.id, lease: r.lease }))
    const rec = { resource: canonical, ns, holder_alias: holderAlias, acquired_ts: new Date().toISOString(), ttl_s: ttlS, lease: randomUUID() }
    if (note) rec.note = String(note)
    const res = await store.acquireExclusive({ id, rec, canonical, holderAlias, steals })
    if (res.held) return { held: true, ns, resource: canonical, holder: holderAlias, reentrant: res.reentrant || undefined }
    const judgedLive = overlapping.some((r) => r.id === res.conflictId) && !steals.some((s) => s.id === res.conflictId)
    if (judgedLive || res.sameId) {
      return { held: false, ns, resource: canonical, holder: res.holder, holderState: await aliveState(res.holder), conflictResource: res.conflictResource }
    }
    // 并发新建 / 可回收性已变 → 重扫（下一轮要么判活报告、要么可偷）
  }
  return { held: false, ns, resource: canonical, error: 'retry-exhausted' }
}

// 同机后端路径（FS）：A2 重试循环在 withKeyLock(acquire:id) 内串行：保证 create 与随后 re-list 之间无同资源异步交错。
async function acquireViaScan(store, ns, canonical, id, holderAlias, { ttlS, note }) {
  for (let attempt = 0; attempt < 16; attempt++) {
    // 1) 扫重叠：回收可回收者（lease 守护 steal），记下首个存活冲突
    let live = null
    for (const rec of await listLocks()) {
      if (!overlaps(rec, ns, canonical)) continue
      if (await reclaimable(rec)) { await store.steal(rec.id, rec.lease); continue }
      live = rec; break
    }
    if (live) {
      if (live.id === id && live.holder_alias === holderAlias) return { held: true, ns, resource: canonical, holder: holderAlias, reentrant: true }
      return { held: false, ns, resource: canonical, holder: live.holder_alias, holderState: await aliveState(live.holder_alias), conflictResource: live.resource }
    }
    // 2) 无存活冲突 → tryCreate 原子建（带 lease 代次）
    const rec = { resource: canonical, ns, holder_alias: holderAlias, acquired_ts: new Date().toISOString(), ttl_s: ttlS, lease: randomUUID() }
    if (note) rec.note = String(note)
    if (!(await store.tryCreate(id, rec))) continue // EEXIST：被重占 → 重读循环
    // 3) 重叠 verify-min（不同 id 但重叠的并发创建去重）：有更优先的重叠存活锁 → 我让位（删己锁，安全），退避
    const mineKey = keyOf({ acquired_ts: rec.acquired_ts, id })
    const overlapping = (await listLocks()).filter((r) => r.id !== id && overlaps(r, ns, canonical))
    const ovRecl = await Promise.all(overlapping.map((r) => reclaimable(r)))
    const rivals = overlapping.filter((_, i) => !ovRecl[i])
    if (rivals.some((r) => keyOf(r) < mineKey)) { await store.remove(id, rec.lease); continue }
    return { held: true, ns, resource: canonical, holder: holderAlias }
  }
  return { held: false, ns, resource: canonical, error: 'retry-exhausted' }
}

export async function lockRelease(ns, canonical, holderAlias) {
  const id = lockId(ns, canonical)
  const store = getLockStore()
  const rec = await store.read(id)
  if (!rec) return { released: false, reason: 'not-found', resource: canonical }
  if (rec.holder_alias !== holderAlias) return { released: false, reason: 'not-holder', holder: rec.holder_alias, resource: canonical }
  await store.remove(id, rec.lease)
  return { released: true, resource: canonical }
}

// 列出活锁。now 可注入（默认 Date.now()）：reclaimable 的时间判定用之 → 调用方（如 find-session）可传入
// 确定性 now，消除「显示用注入 now、reclaimable 却用真实墙钟」的不一致（整类时间炸弹根治）。
export async function lockList(now = Date.now()) {
  const recs = await listLocks()
  const recl = await Promise.all(recs.map((r) => reclaimable(r, now)))
  const live = recs.filter((_, i) => !recl[i])
  return Promise.all(live.map(async (r) => ({
    resource: r.resource, ns: r.ns ?? 'path', holder: r.holder_alias, state: await aliveState(r.holder_alias),
    acquired_ts: r.acquired_ts, ttl_s: r.ttl_s || 0, note: r.note,
  })))
}

// lockFree watcher 谓词：与目标 {ns,canonical} 冲突的存活锁是否全部消失。
export async function lockFree(ns, canonical, now = Date.now()) {
  const overlapping = (await listLocks()).filter((r) => overlaps(r, ns, canonical))
  const recl = await Promise.all(overlapping.map((r) => reclaimable(r, now)))
  return !overlapping.some((_, i) => !recl[i])
}
// 当前与目标冲突的存活持有者别名（无则 null）。供 watcher holder-gone 判定。
export async function lockHolder(ns, canonical, now = Date.now()) {
  for (const r of await listLocks()) if (overlaps(r, ns, canonical) && !(await reclaimable(r, now))) return r.holder_alias
  return null
}
// 我是否精确持有该锁（读精确 lockId 记录、holder===alias；不走 overlap）。供 notify=one 交接后被交接者唤醒谓词（F1）。
// 读不到锁记录（交接中间态/已释放）→ false（watcher 容忍中间态、继续等，fs.watch 下一拍重判）。
export async function lockHeldByMe(ns, canonical, alias) {
  const rec = await getLockStore().read(lockId(ns, canonical))
  return !!(rec && rec.holder_alias === alias)
}
// 原子交接：把锁从 fromHolder 转给 toHolder（换 lease + 重置 acquired_ts + 清 note）。
// read 验当前 holder===fromHolder（否则 {handed:false}）→ store.handoff（FS 原子 rename 替换 / Redis 强原子 Lua）。
export async function lockHandoff(ns, canonical, fromHolder, toHolder, now = Date.now()) {
  const id = lockId(ns, canonical)
  const rec = await getLockStore().read(id)
  if (!rec || rec.holder_alias !== fromHolder) return { handed: false }
  return getLockStore().handoff(id, rec.lease, toHolder, randomUUID(), new Date(now).toISOString())
}
// GC：清所有可回收锁（lease 守护 steal）。SessionStart best-effort 调用。
export async function gcLocks(now = Date.now()) {
  const store = getLockStore()
  for (const r of await listLocks()) if (await reclaimable(r, now)) await store.steal(r.id, r.lease)
}

// ── 锁订阅（Phase 2）：把订阅者记进锁索引存储，供释放方枚举/通知/交接（Phase 3）。
// 订阅存储只记「谁在等」;唤醒分两轨（§10）:async:false 阻塞等待者由 WatchPort 谓词自醒（lock(wait) 同步 handler）;
// async:true 异步订阅者（独立 action:subscribe、登记即返回、会话 idle）由 release/handoff 经 channel wake:true 推送唤醒。──
export async function lockSubscribe(ns, canonical, { alias, sid, async = false }, now = Date.now()) {
  const id = lockId(ns, canonical)
  // 同 sid 重订阅保留原 ts（FIFO 公平：先订阅者交接优先；avoid acquire-wait→显式 subscribe 把自己推到队尾）。
  // async 标记每次以最新意图覆盖（wait→false / 独立 subscribe→true）。缺省 false（向后兼容旧记录＝同 wait 语义）。
  const existing = (await getLockStore().listSubscribers(id)).find((s) => s.sid === sid)
  await getLockStore().subscribe(id, { alias, sid, ts: existing ? existing.ts : now, async })
}
export async function lockUnsubscribe(ns, canonical, sid) {
  await getLockStore().unsubscribe(lockId(ns, canonical), sid)
}
// 活订阅者（滤 DEAD；FIFO 序由 store 的 ts 排序保证）。供 lock_list 显示与 Phase 3 notify/handoff 选目标。
// **刻意只滤 DEAD（非 reclaimable）**：订阅是"等锁释放再唤醒我"的长期意图，空闲等待者（AMBIGUOUS）不该因一时 idle 丢订阅。
// 勿"对齐"成 reclaimable（含 beat 陈旧/ttl）——那会回收掉正在长等的活订阅者。
export async function listLockSubscribers(ns, canonical) {
  const subs = await getLockStore().listSubscribers(lockId(ns, canonical))
  const states = await Promise.all(subs.map((s) => aliveState(s.alias)))
  return subs.filter((_, i) => states[i] !== 'DEAD')
}
// GC 订阅：清 DEAD 订阅者条目（+ FS 空目录顺带清，由 store.unsubscribe 负责）。SessionStart best-effort，与 gcLocks 并列。
// 同上：只清 DEAD（不清 AMBIGUOUS）。注：存活按 alias 判，唤醒目标是 sid——别名跨会话回收时旧 sid 订阅可能假活
// （有界：不误唤醒，仅 lock_list 多一行幽灵；Phase 3 选 handoff 目标须按 sid 复核 .waits/<sid>/ 真值）。
export async function gcLockSubs() {
  const store = getLockStore()
  for (const id of await store.listSubLockIds()) {
    for (const s of await store.listSubscribers(id)) {
      if ((await aliveState(s.alias)) === 'DEAD') await store.unsubscribe(id, s.sid)
    }
  }
}
