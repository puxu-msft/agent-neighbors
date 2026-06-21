import { getKvStore } from './storage/index.mjs'

// per-(会话,房间)双水位（B1，§6/§7 / CRITICAL A1）：每会话对每个所在房间持**两个独立 KV 键**
//   - roomcur:chan:<sid>:<rid> —— channel（send-resolve）推进：「channel 已扫到此 _order，其中 wake:true 已投递在线成员」
//   - roomcur:hook:<sid>:<rid> —— 残留钩子（collectUnread）推进：「钩子已扫到此 _order，其中 wake:false 已投递活动成员」
// 拆两键 = 单写者隔离（复用 A1 的 bccur 拆键范式）：channel 进程只写 chan 键、钩子进程只写 hook 键 → 零跨进程 RMW。
// ⚠️ 绝不可合并为一个 key 的两个字段：KV 适配器 put/patch 是整 key JSON 的 GET→decode→SET（非字段级 HSET），
// 两进程并发写同一 key 会 last-write-wins 互相覆盖水位 → 双显 + 永不 GC（与 cursor.mjs 同一正确性来源）。
//
// 令牌 = MessageStore 的 _order（Redis=seq）。null = 尚未读该房间任何消息（基线未建）。
// id = `<sid>:<rid>`：sid 与 rid 均无冒号（rid /^[a-z0-9...]/、sid UUID）→ 拼接无歧义。

const idOf = (sid, rid) => `${sid}:${rid}`

export async function readRoomChanWatermark(sid, rid) {
  return (await getKvStore().get({ ns: 'roomcur:chan', id: idOf(sid, rid) }))?.order ?? null
}
export async function writeRoomChanWatermark(sid, rid, order) {
  await getKvStore().put({ ns: 'roomcur:chan', id: idOf(sid, rid) }, { order: order ?? null })
}
export async function readRoomHookWatermark(sid, rid) {
  return (await getKvStore().get({ ns: 'roomcur:hook', id: idOf(sid, rid) }))?.order ?? null
}
export async function writeRoomHookWatermark(sid, rid, order) {
  await getKvStore().put({ ns: 'roomcur:hook', id: idOf(sid, rid) }, { order: order ?? null })
}
// 死会话清理（gcDeadSessions）：删该 sid 在某房间的两条水位键。幂等。
export async function deleteRoomWatermarks(sid, rid) {
  await getKvStore().delete({ ns: 'roomcur:chan', id: idOf(sid, rid) })
  await getKvStore().delete({ ns: 'roomcur:hook', id: idOf(sid, rid) })
}
