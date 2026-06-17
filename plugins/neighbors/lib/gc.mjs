import { getMessageStore, getKvStore, getLivenessStore } from './storage/index.mjs'
import { onlineAliases, activeSessions } from './sessions.mjs'
import { readCursor } from './cursor.mjs'
import { isClaimReclaimable } from './alias-claim.mjs'

const CUR_RETENTION_MS = 7 * 24 * 60 * 60 * 1000 // 7 天
const DEAD_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000 // 30 天（与 Claude Code transcript 可 resume 期一致）

// 后端无关的 gc：纯域逻辑 over 端口（MessageStore/KVStore/LivenessStore）+ 注册表，绝不碰 FS 物理细节
// （无 readdir/unlink/rmSync/mtime）。物理清理封装在适配器内（如 deleteInbox 的 rmSync）。年龄一律按内容时间戳
// /server-clock，不再用文件 mtime（§9 早已以 content-ts 为主；mtime 仅是 legacy 兜底，端口化后彻底移除）。

// 删所有活跃会话都已读过的广播（_order <= 活跃游标最小值）。经 MessageStore.list/delete。
// 不变量：水位线只取**活会话**游标（onlineAliases→readCursor，绝不扫全部 .cursors——死会话游标会污染水位线）；
// 任一活会话游标为 null（尚未读任何广播）或无活会话 → 不删（绝不丢未读）。
// 异型 _order 守卫：活会话游标若混型（部分串 / 部分数值，如部署切换消息后端却未重置游标）→ 跳过（min 无意义、防误删）。
export async function gcBroadcast() {
  const actives = await onlineAliases()
  if (actives.length === 0) return
  const cursors = []
  for (const a of actives) {
    const c = (await readCursor(a.sid)).broadcast
    if (c === null) return // 有活会话尚未读任何广播 → 不删
    cursors.push(c)
  }
  if (new Set(cursors.map((c) => typeof c)).size > 1) return // 混型游标 → 跳过（部署级：切后端需重置游标）
  let watermark = cursors[0]
  for (const c of cursors) if (c < watermark) watermark = c
  const ms = getMessageStore()
  for (const m of await ms.list({ kind: 'broadcast' })) {
    if (m._order != null && typeof m._order === typeof watermark && m._order <= watermark) await ms.delete({ kind: 'broadcast' }, m.id)
  }
}

// 删各别名 cur/ 中超保留期的已读私信（按 CONTENT claimed_ts，跨后端一致）。经 listInboxAliases + list + delete。
// claim 在两后端均原子盖 claimed_ts（ISO），故新记录恒有；缺 claimed_ts（pre-§9 legacy）→ 保守保留（不再 mtime 兜底）。
// 注：cur 回收按 claim 年龄、与别名存活无关——回收的是"超期已读历史"，活会话的超期历史也清（与原行为一致）。
export async function gcInboxCur(now = Date.now(), retentionMs = CUR_RETENTION_MS) {
  const ms = getMessageStore()
  for (const alias of await ms.listInboxAliases()) {
    try {
      const cur = { kind: 'inbox', alias, box: 'cur' }
      for (const m of await ms.list(cur)) {
        const t = Date.parse(m && m.claimed_ts)
        if (!Number.isNaN(t) && now - t > retentionMs) await ms.delete(cur, m.id)
      }
    } catch { /* 非法别名（assertAlias 抛）/读错 → 跳过该别名，不崩整次 GC */ }
  }
}

// 清"死 + 逾保留期"会话元数据。**驱动自 LivenessStore.listFresh()**（server-clock ageMs，跨后端一致——
// 无 Date.parse(beat_ts) 的数值/ISO 歧义，跨机时钟偏移安全：fresh-by-server-clock 即活，无需本机 PID 可见）。
// 安全不变量：① 跳过 currentSid；② 注册表空 → 整体跳过（无从判定谁活）；③ 保护"活会话"=本机活 PID（activeSids，
// 全局，保护任何项目）∪ server-clock 仍新鲜（ageMs<=retention，含跨机活会话）；④ activeAliases（本项目作用域）
// 复用的别名 → 只删 sid 键、保别名键（status/inbox）。删序：别名数据先于 sid 键，self **最后**删（清理哨兵——
// 崩溃中断下轮 listFresh 仍见 self → 幂等重清）。now 参数仅签名兼容，年龄取自 listFresh（server-clock 权威）。
export async function gcDeadSessions(now = Date.now(), retentionMs = DEAD_SESSION_RETENTION_MS, currentSid = null) {
  const active = activeSessions()
  if (active.length === 0) return // 注册表空 → 整体跳过（安全）
  const activeSids = new Set(active.map((s) => s.sessionId))
  const activeAliases = new Set((await onlineAliases()).map((o) => o.alias))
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
    const alias = rec.alias
    if (alias && !activeAliases.has(alias)) { // 别名未被活会话复用 → 连别名键一起清
      try { await kv.delete({ ns: 'status', id: alias }) } catch { /* 畸形别名忽略 */ }
      try { await ms.deleteInbox(alias) } catch { /* 忽略 */ } // 须单操作（FS 单 rmSync / Redis 单 DEL）：崩溃幂等 + 别名复用保护依赖于此，勿拆成多 await
    }
    for (const ns of ['cursor', 'chan', 'cont']) await kv.delete({ ns, id: sid })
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
  try { await gcInboxCur(now) } catch { /* ignore */ }
  try { await gcAliasClaims(now) } catch { /* ignore */ }
}
