import { shortRef } from './store.mjs'
import { getMessageStore, getRoomStore } from './storage/index.mjs'
import { sidForAlias } from './alias-claim.mjs'
import { PROJECT_RID } from './room.mjs'
import { withKeyLock } from './storage/mutex.mjs'
import { timeLabel } from './timefmt.mjs'
import { deliveryReminder, expectsReplyMark, broadcastLabel, selfRecipientLabel, deliverLine, deliveryBatchHead, deliverBatch } from './messages.mjs'

// 排序/游标一律按 MessageStore 的 _order 令牌（不透明、单调递增的到达序），不再按 msg.id。
// Redis 后端 _order=seq（服务端 INCR 单权威，跨机正确——ULID 内嵌各机墙钟会因偏移错序，seq 不会）。
// 信箱按 sid keyed（§2.1）：own-inbox 读写一律传本会话自己的 sid，不再先解析别名。
//
// wake 正交投递（channel-centric A1，§3/§7）+ B2：channel 投一切 wake:true、钩子投一切 wake:false。
//   - 房间（B1/B2）：per-(sid,rid) 双水位拆两键（RoomStore 双水位）。钩子扫本会话成员房间集（含项目室
//     __project__=广播，SessionStart auto-join）、投 wake:false 室消息、推进各房间 hook 水位（越过一切、
//     跳过 wake:true、跳过自己发的 presence）。B2 后**无独立 broadcast 专路**——__project__ 就是成员房间集之一。
//   - 私信：maildir per-message claim 天然分轨——钩子 claim(expectWake=false) 只认 wake:false 私信，
//     channel claim(expectWake=true) 只认 wake:true 私信，按 wake 互斥、零重叠、零去重。

// 信箱 cur（已认领）的 id 集——供 new∩cur 崩溃残留对账（collectUnread 自愈，不重复投递）。
async function inboxCurIds(sid) {
  return new Set((await getMessageStore().list({ kind: 'inbox', sid, box: 'cur' })).map((m) => m && m.id).filter(Boolean))
}
// 钩子投递：收一切 wake:false（房间含项目室/广播 + 私信），推进各房间 hook 水位、claim(expectWake=false)。
// 房间 hook 水位单调推过一切（投 wake:false、跳过 wake:true）——hook 独立于 chan，无 stranding。
// H2（self-skip sid 化，§17）：自跳过按 `m.from_sid === sid`（会话稳定身份），不再按 `m.from === alias`（展示名）——
// 别名可回收复用，旧同名别名的室消息不会被新会话误判成「自己发的」而跳过。`alias` 仅留作签名兼容（展示用，不参与 self-skip）。
// 旧消息无 from_sid（决策 0.5 无 compat 负担、新代码恒写）→ from_sid===undefined 时不跳过（宁可重投不漏投，与既有容忍一致）。
export async function collectUnread(sid, alias) {
  const ms = getMessageStore()
  const rs = getRoomStore()
  // 房间（B1/B2）：扫本会话成员房间集（含项目室 __project__=广播），每房间投 _order>roomcur:hook 的
  // wake:false（跳过 wake:true、跳过自己发的）。
  const rMsgs = []
  const roomMax = new Map() // rid → 本会话该房间 hook 高水位（越过一切，投 wake:false）
  for (const rid of await rs.memberRooms(sid)) {
    const rh = await rs.readHookWatermark(sid, rid)
    let mx = rh
    for (const m of await rs.list(rid)) {
      if (m._order == null) continue
      if (mx === null || m._order > mx) mx = m._order // hook 水位无条件越过一切（含 wake:true，channel 投它）
      if ((rh === null || m._order > rh) && m.from_sid !== sid && !m.wake) rMsgs.push(m) // 只投 wake:false 室消息（self-skip 按 sid）
    }
    roomMax.set(rid, mx)
  }
  const iMsgs = []
  const inboxIds = []
  // 崩溃残留对账：Redis claim 是单 Lua 原子搬移、永不 new∩cur，故此支恒不入（curIds 与 new 不相交）；
  // 保留为防御性自愈（幂等：cur 已存在 → claim 只幂等清掉 orphan new、不动 cur、不影响投递），且不重复投递。
  const curIds = await inboxCurIds(sid)
  for (const m of await ms.list({ kind: 'inbox', sid, box: 'new' })) {
    if (typeof m.id !== 'string' || !m.id || m.from_sid === sid) continue // m.id（字符串）仍用于 claim；self-skip 按 sid
    if (curIds.has(m.id)) { await ms.claim(sid, m.id, false); continue } // 残留：立即自愈清 orphan new，不投递
    if (m.wake) continue // wake:true 私信归 channel（claim expectWake=true），钩子不碰——按 wake 互斥分轨
    iMsgs.push(m); inboxIds.push(m.id)
  }
  const messages = [...rMsgs, ...iMsgs].sort((a, b) => (a._order < b._order ? -1 : a._order > b._order ? 1 : 0))
  async function commit() {
    return withKeyLock(`commit:${sid}`, async () => {
      // 房间 hook 水位逐房间推进（单调取 max，防回退）。**并发钩子良性**，且勿误判为 §151 灾难：
      // 此处是同一 hook 键被多 hook 进程做**同语义单调 max** RMW——并发最坏是同批被各自注入一次（幂等重复，
      // §8「最坏重复注入一次、绝不丢」），水位单调收敛、不回退到已投批次之下。§7（行 151）警告的是「双水位**合一键**
      // （chan+hook 不同语义 last-write-wins 互覆 → 双显+永不 GC）」，那是语义互毁，与此同序列单调推进两回事；
      // 即便水位卡死，GC 硬上限（gc.mjs overCap 不读水位）兜底清，「永不 GC」已排除。UserPromptSubmit（§9）同构。
      for (const [rid, mx] of roomMax) {
        const p = await rs.readHookWatermark(sid, rid)
        const next = (p === null || (mx !== null && mx > p)) ? mx : p
        await rs.writeHookWatermark(sid, rid, next)
      }
      for (const id of inboxIds) await ms.claim(sid, id, false) // 钩子只认 wake:false 私信
    })
  }
  return { messages, commit }
}

// 只读：收集 `as` 已回复的消息短 ref 集——扫「候选发件人 senders 的信箱(new∪cur) + 项目室(广播)」中 from===as 的 reply_to。
// 供 query 的 unanswered 过滤（与 reply-watcher 无关，§17 V5/4c：勿连带删）。信箱按 sid keyed → senders 别名经 sidForAlias 解析。
// best-effort：被 gc 回收的旧回复不在此集；别名未认领→跳过其信箱。
export async function repliedRefsBy(as, senders) {
  const ms = getMessageStore()
  const out = new Set()
  const collect = (msgs) => { for (const m of msgs) { if (m && m.from === as && m.reply_to) out.add(shortRef(m.reply_to)) } }
  for (const alias of new Set(senders)) {
    if (!alias) continue
    const sid = await sidForAlias(alias)
    if (!sid) continue
    collect(await ms.list({ kind: 'inbox', sid, box: 'new' }))
    collect(await ms.list({ kind: 'inbox', sid, box: 'cur' }))
  }
  collect(await getRoomStore().list(PROJECT_RID))
  return out
}
export function formatMessages(messages) {
  const now = Date.now()
  const lines = messages.map((m) => deliverLine({
    ref: shortRef(m.id), from: m.from,
    // 收件方显示：广播/项目室→「广播」（真广播 to==='broadcast'、项目室 presence to==='#__project__' 同显广播，B2）、
    // 命名房间→「#rid」、私信→「你」。
    to: (m.to === 'broadcast' || m.to === '#__project__') ? broadcastLabel() : (typeof m.to === 'string' && m.to.startsWith('#')) ? m.to : selfRecipientLabel(),
    label: timeLabel(m.ts, now), replyRef: m.reply_to ? shortRef(m.reply_to) : '',
    mark: m.expects_reply ? expectsReplyMark() : '', body: m.body,
  }))
  return deliverBatch({ head: deliveryBatchHead(now), lines, reminder: deliveryReminder() })
}
