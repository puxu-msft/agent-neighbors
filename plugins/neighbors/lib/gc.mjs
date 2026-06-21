import { getMessageStore, getKvStore, getLivenessStore } from './storage/index.mjs'
import { onlineAliases, activeSessions } from './sessions.mjs'
import { readChanWatermark, readHookWatermark } from './cursor.mjs'
import { readRoomChanWatermark, readRoomHookWatermark, deleteRoomWatermarks } from './roomcursor.mjs'
import { isClaimReclaimable } from './alias-claim.mjs'
import { roomRetentionFloorMs, roomHardCapMs } from './config.mjs'

const CUR_RETENTION_MS = 7 * 24 * 60 * 60 * 1000 // 7 天
const DEAD_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000 // 30 天（与 Claude Code transcript 可 resume 期一致）

// 后端无关的 gc：纯域逻辑 over 端口（MessageStore/KVStore/LivenessStore）+ 注册表，绝不碰 FS 物理细节
// （无 readdir/unlink/rmSync/mtime）。物理清理封装在适配器内（如 deleteInbox 的 rmSync）。年龄一律按内容时间戳
// /server-clock，不再用文件 mtime（§9 早已以 content-ts 为主；mtime 仅是 legacy 兜底，端口化后彻底移除）。

// 删所有活跃会话都已读过的广播（_order <= 活跃水位最小值）。经 MessageStore.list/delete。
// channel-centric A1 双水位：一条广播对某会话「完全已投递」⟺ chan（wake:true 已投）**与** hook（wake:false 已投）
// 都越过它 → 每会话取 min(chan, hook) 作其投递水位（任一未越过即不可删，绝不丢未投的另一类）。
// 不变量：水位线只取**活会话**水位（onlineAliases→双水位，绝不扫死会话——死会话水位会污染水位线）；
// 任一活会话水位为 null（尚未读任何广播）或无活会话 → 不删（绝不丢未读）。
// 异型 _order 守卫：活会话水位若混型（部分串 / 部分数值）→ 跳过（min 无意义、防误删）。
export async function gcBroadcast() {
  const actives = await onlineAliases()
  if (actives.length === 0) return
  const cursors = []
  for (const a of actives) {
    const chan = (await readChanWatermark(a.sid)).broadcast
    const hook = (await readHookWatermark(a.sid)).broadcast
    if (chan === null || hook === null) return // 有活会话某水位尚未读任何广播 → 不删
    if (typeof chan !== typeof hook) return // 单会话内两水位混型 → 跳过（部署级切换残留）
    cursors.push(chan < hook ? chan : hook) // min(chan,hook)=该会话「两类都已投」的水位
  }
  if (new Set(cursors.map((c) => typeof c)).size > 1) return // 混型水位 → 跳过（部署级：切后端需重置游标）
  let watermark = cursors[0]
  for (const c of cursors) if (c < watermark) watermark = c
  const ms = getMessageStore()
  for (const m of await ms.list({ kind: 'broadcast' })) {
    if (m._order != null && typeof m._order === typeof watermark && m._order <= watermark) await ms.delete({ kind: 'broadcast' }, m.id)
  }
}

// 房间消息 GC（B1，§11）。一条可清 ⟺ (过绝对保留期下限 ∧ 被所有活成员相关水位越过) ∨ 过硬上限（无条件）。
//  ① 绝对保留期下限：按消息内容 ts（ISO）年龄；未过下限 → 绝不清（保补课窗口，与 join 基线=max 解耦）。
//  ② 只看活成员：水位投票只取在线成员（onlineAliases→sid ∩ 房间成员），死成员不 pin（同 gcBroadcast 不变量）。
//     某活成员某房间水位 = min(roomcur:chan, roomcur:hook)（两类都已投才算「该成员已越过」）；
//     任一活成员水位为 null（基线未建/未读）→ 该房间不按水位清（仅硬上限可清）。
//  ③ 硬上限：超此龄无条件清（防一个长期空闲的活成员卡死永不 GC）。
//  ④ 顺序：在 gcDeadSessions 之后跑、按清理后活成员集重算（gc() 编排保证）。
// closed 房间不在此特殊处理：历史照常受①②③回收（§5/§11「解散=封闭，非删除」）。
export async function gcRooms(now = Date.now()) {
  const floorMs = roomRetentionFloorMs()
  const capMs = roomHardCapMs()
  const ms = getMessageStore()
  // 活成员 sid 集（一次算，按房间过滤）。
  const onlineSids = new Set((await onlineAliases()).map((o) => o.sid))
  for (const rid of await ms.listRooms()) {
    const memberSids = await ms.roomMembers(rid)
    const activeMemberSids = memberSids.filter((s) => onlineSids.has(s))
    // 活成员水位线（min over 活成员的 min(chan,hook)）。无活成员 / 某活成员未建基线 → null（不按水位清）。
    let watermark = null
    let waterOk = activeMemberSids.length > 0
    for (const s of activeMemberSids) {
      const chan = await readRoomChanWatermark(s, rid)
      const hook = await readRoomHookWatermark(s, rid)
      if (chan === null || hook === null || typeof chan !== typeof hook) { waterOk = false; break }
      const mn = chan < hook ? chan : hook
      watermark = watermark === null ? mn : (mn < watermark ? mn : watermark)
    }
    for (const m of await ms.list({ kind: 'room', rid })) {
      if (m._order == null) continue
      const ageMs = now - Date.parse(m.ts)
      const overCap = Number.isFinite(ageMs) && ageMs > capMs
      const overFloor = Number.isFinite(ageMs) && ageMs > floorMs
      const crossed = waterOk && watermark !== null && typeof m._order === typeof watermark && m._order <= watermark
      if (overCap || (overFloor && crossed)) await ms.delete({ kind: 'room', rid }, m.id)
    }
  }
}

// 删各会话 cur/ 中超保留期的已读私信（按 CONTENT claimed_ts）。经 listInboxSids + list + delete。
// claim 原子盖 claimed_ts（ISO），故新记录恒有；缺 claimed_ts（legacy）→ 保守保留。
// 注：cur 回收按 claim 年龄、与会话存活无关——回收的是"超期已读历史"，活会话的超期历史也清（与原行为一致）。
// 信箱按 sid keyed（§2.1）：以 sid 枚举/读/删，无别名解析。
export async function gcInboxCur(now = Date.now(), retentionMs = CUR_RETENTION_MS) {
  const ms = getMessageStore()
  for (const sid of await ms.listInboxSids()) {
    try {
      const cur = { kind: 'inbox', sid, box: 'cur' }
      for (const m of await ms.list(cur)) {
        const t = Date.parse(m && m.claimed_ts)
        if (!Number.isNaN(t) && now - t > retentionMs) await ms.delete(cur, m.id)
      }
    } catch { /* 读错 → 跳过该 sid，不崩整次 GC */ }
  }
}

// 清"死 + 逾保留期"会话元数据。**驱动自 LivenessStore.listFresh()**（server-clock ageMs，跨机时钟偏移安全：
// fresh-by-server-clock 即活，无需本机 PID 可见）。
// 安全不变量：① 跳过 currentSid；② 注册表空 → 整体跳过（无从判定谁活）；③ 保护"活会话"=本机活 PID（activeSids，
// 全局，保护任何项目）∪ server-clock 仍新鲜（ageMs<=retention，含跨机活会话）。
// **§2.1 sid-keying 后**：信箱/状态/游标全 keyed by **sid**，故死会话的这些键随 sid 一并清、**无须别名复用守卫**——
// 复用别名的新会话有自己 sid 的信箱/状态，绝不继承死者的（这正是 sid-keying 根除「别名回收继承旧信箱」的所在）。
// 别名认领记录（ns:alias）由 gcAliasClaims 经 lease 守卫单独回收，不在此清。
// 删序：sid 各键先删，self **最后**删（清理哨兵——崩溃中断下轮 listFresh 仍见 self → 幂等重清）。
// now 参数仅签名兼容，年龄取自 listFresh（server-clock 权威）。
export async function gcDeadSessions(now = Date.now(), retentionMs = DEAD_SESSION_RETENTION_MS, currentSid = null) {
  const active = activeSessions()
  if (active.length === 0) return // 注册表空 → 整体跳过（安全）
  const activeSids = new Set(active.map((s) => s.sessionId))
  const kv = getKvStore()
  const ms = getMessageStore()
  for (const rec of await getLivenessStore().listFresh()) {
    const sid = rec.sid
    if (sid === currentSid || activeSids.has(sid)) continue // 本会话 / 本机活 PID → 保留
    // 年龄:有 beat → server-clock ageMs（权威）；无 beat（legacy seed-then-crash 孤儿，①后不再新产生）→ 用 seed ts
    // 兜底（②:回收者完备，任何无-beat_ts 记录终能回收、不永久不可回收）。ts 用客户端墙钟，但 retention(30d)远大于偏移。
    let age = rec.ageMs
    if (age === null) { const seed = Date.parse(rec.ts); age = Number.isNaN(seed) ? null : now - seed }
    if (age === null || age <= retentionMs) continue // 仍新鲜（含跨机活会话）/ 无任何年龄信号 → 保留
    // 信箱/状态/游标全 sid-keyed → 随 sid 一并清，无别名复用守卫（须单操作：Redis 单 DEL，崩溃幂等，勿拆成多 await）。
    try { await ms.deleteInbox(sid) } catch { /* 忽略 */ }
    // 房间残留（B1，§11）：删该 sid 在各所在房间的双水位键，从成员集移除，删 member:rooms 集。
    try {
      for (const rid of await ms.memberRooms(sid)) { try { await deleteRoomWatermarks(sid, rid) } catch { /* 忽略畸形 rid */ } }
      await ms.purgeMemberSid(sid)
    } catch { /* 忽略 */ }
    for (const ns of ['status', 'bccur:chan', 'bccur:hook', 'cont']) await kv.delete({ ns, id: sid })
    await kv.delete({ ns: 'self', id: sid }) // self 最后删（清理哨兵）
  }
}

// 兜底回收死别名认领（ns:alias）。复用 alias-claim 的 isClaimReclaimable + lease 守卫删除,与自愈回收逐字
// 同级（FS advisory / Redis 强原子）。**list 驱动**（非 listFresh 迭代）→ 够到孤儿认领:claim 后崩溃未
// writeSelf 者（认领键存在、永无 .self → listFresh 永不产出）、或 self 已被 gcDeadSessions 删除的残留键。
// lease 守卫保别名复用:被新会话以新 lease 重认领 → casDelete 不符 → no-op。幂等:已被偷/已删 → no-op。
export async function gcAliasClaims(now = Date.now()) {
  const kv = getKvStore()
  for (const { id: alias, obj } of await kv.list('alias')) {
    if (await isClaimReclaimable(obj, alias, now)) {
      try { await kv.casDelete({ ns: 'alias', id: alias }, 'lease', obj.lease) } catch { /* 畸形/并发已删忽略 */ }
    }
  }
}

// 会话启动时惰性 GC，best-effort，绝不抛出影响启动。
export async function gc(now = Date.now(), currentSid = null) {
  try { await gcDeadSessions(now, undefined, currentSid) } catch { /* ignore */ }
  try { await gcBroadcast() } catch { /* ignore */ }
  try { await gcRooms(now) } catch { /* ignore */ } // 在 gcDeadSessions 后跑：按清理后活成员集重算（§11 ④）
  try { await gcInboxCur(now) } catch { /* ignore */ }
  try { await gcAliasClaims(now) } catch { /* ignore */ }
}
