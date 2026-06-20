import { getKvStore } from './storage/index.mjs'

// 广播双水位（channel-centric A1，§7 / CRITICAL A1）：每会话对广播流持**两个独立 KV 键**
//   - bccur:chan:<sid> —— channel（send-resolve）推进：「channel 已扫到此 _order，其中 wake:true 已投递在线」
//   - bccur:hook:<sid> —— 残留钩子（collectUnread）推进：「钩子已扫到此 _order，其中 wake:false 已投递活动」
// 拆两键 = 单写者隔离：channel 进程只写 chan 键、钩子进程只写 hook 键 → 零跨进程 RMW。
// ⚠️ 绝不可合并为一个 key 的两个字段：KV 适配器 put/patch 是整 key JSON 的 GET→decode→SET（非字段级 HSET），
// 两进程并发写同一 key 会 last-write-wins 互相覆盖水位 → 双显 + 永不 GC（现 cursor/chancursor 分键正确性的同一来源）。
//
// 两水位各自单调推过一切（投自己那类、跳过另一类）：chan 越过一切广播 max（其中 wake:true 已投）、
// hook 越过一切广播 max（其中 wake:false 已投）。无 stranding（hook 独立于 chan）、无双显（wake 互斥投递）。
//
// 令牌 = MessageStore 的 _order（Redis=seq，抗跨机时钟偏移）。null = 尚未读任何广播（基线未建）。

export async function readChanWatermark(sid) {
  return { broadcast: (await getKvStore().get({ ns: 'bccur:chan', id: sid }))?.broadcast ?? null }
}
export async function writeChanWatermark(sid, cursor) {
  await getKvStore().put({ ns: 'bccur:chan', id: sid }, { broadcast: cursor.broadcast ?? null })
}
export async function readHookWatermark(sid) {
  return { broadcast: (await getKvStore().get({ ns: 'bccur:hook', id: sid }))?.broadcast ?? null }
}
export async function writeHookWatermark(sid, cursor) {
  await getKvStore().put({ ns: 'bccur:hook', id: sid }, { broadcast: cursor.broadcast ?? null })
}
