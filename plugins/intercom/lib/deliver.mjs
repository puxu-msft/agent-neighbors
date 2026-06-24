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
// 投递游标统一（§3/§7）：channel 与 hook **共享一套抓取 + 前进机制**（scanPending + 房间单游标），二者互补——
// `wake` 不再是「路由到两条轨/两个水位」的分区键，只表示「值不值得唤醒空闲 agent」：
//   - 房间（含项目室 __project__=广播，SessionStart auto-join）：per-(sid,rid) **单游标** room:cur:<sid>:<rid>，
//     channel 与 hook 共享、皆经 advanceWatermark 原子单调 max 前进（旧 chan/hook 双水位已塌缩）。
//   - hook（补课）：每 tick 投本会话**一切待告知**（两类 wake），推进单游标越过一切；wake:true 也由 hook 兜底，零 stranding。
//   - channel（实时）：本轮**有可投的 wake:true**才投——并捎带本批一切 wake:false 积压（piggyback）+ 前进游标；
//     全 wake:false → no-op（不投/不前进，留给 hook），故裸 wake:false 不唤醒空闲 agent。
//   - 私信：maildir per-message claim（new→cur，幂等、跨轨天然安全）——channel 投出即 claim、hook 不再扫到。
// 去重语义：**稳态零重复**（游标已越过 / 私信已 claim → 另一轨不再扫到）。channel 与 hook 是两个投递面、
//   emit-before-commit（先投后推进游标/claim，崩溃绝不丢）——故二者**并发**同扫一条尚未越过的消息时最坏**重复投递一次**，
//   落在系统既有「最坏重复一次、绝不丢」容忍内（§8）；消息带 #短号，agent 可辨重复。零重复是稳态保证、非并发瞬时保证。


// 共享抓取核心（投递游标统一，§3/§7）：扫本会话成员房间集（含项目室 __project__=广播）+ 私信 new，
// 收**一切待告知**——房间 _order>单游标（自发仍入、标 skip 以便越过水位）、私信 new（自发跳过、cur 残留标 residue）。
// 两类 wake 都收（wake 不再路由、只决定唤醒）。channel(pump) 与 hook(collectPending) **共享此抓取**，各自决定投递/前进策略：
//   - hook：全量投、无 reject → commit 推进各房间单游标到 max scanned（越过一切含自发）、claim 全部私信。
//   - channel：唤醒门（仅本轮有可投 wake:true 才投）+ 逐条背压（reject 即停）+ 逐条 advanceWatermark/claim。
// H2（self-skip sid 化，§17）：自跳过/越过按 `m.from_sid === sid`（会话稳定身份，别名可回收复用故不按展示名）。
// 旧消息无 from_sid（决策 0.5 无 compat 负担）→ from_sid===undefined≠sid → 不跳过（宁可重投不漏投，与既有容忍一致）。
export async function scanPending(sid) {
  const ms = getMessageStore()
  const rs = getRoomStore()
  const items = []          // { m, rid|null, skip:bool, residue:bool }，按 _order 升序
  const roomMax = new Map() // rid → 本轮该房间 max scanned _order（越过一切，含自发/wake:true）
  for (const rid of await rs.memberRooms(sid)) {
    const wm = await rs.readWatermark(sid, rid)
    let mx = wm
    for (const m of await rs.list(rid)) {
      if (m._order == null) continue
      if (mx === null || m._order > mx) mx = m._order // 单游标无条件越过一切（含自发）
      if (wm === null || m._order > wm) items.push({ m, rid, skip: m.from_sid === sid, residue: false })
    }
    roomMax.set(rid, mx)
  }
  // 私信 cur（已认领）id 集——new∩cur 崩溃残留对账（hook 自愈 claim、channel 跳过，皆不重投）。
  // Redis claim 是单 Lua 原子搬移、永不 new∩cur，故此集常空；保留为防御性自愈（幂等）。
  const curIds = new Set((await ms.list({ kind: 'inbox', sid, box: 'cur' })).map((m) => m && m.id).filter(Boolean))
  for (const m of await ms.list({ kind: 'inbox', sid, box: 'new' })) {
    if (m._order == null || typeof m.id !== 'string' || !m.id || m.from_sid === sid) continue // self-skip 按 sid；id 用于 claim
    items.push({ m, rid: null, skip: false, residue: curIds.has(m.id) })
  }
  items.sort((a, b) => (a.m._order < b.m._order ? -1 : a.m._order > b.m._order ? 1 : 0))
  return { items, roomMax }
}

// 钩子投递（hook 轨，scripts/on-*.mjs）：投本轮**一切待告知**（两类 wake），commit 推进各房间单游标 + claim 私信。
// 全量投、无 I/O reject（单 additionalContext 输出）→ 越过一切、零 stranding（含 channel 漏投的 wake:true 由 hook 兜底）。
export async function collectPending(sid) {
  const ms = getMessageStore()
  const rs = getRoomStore()
  const { items, roomMax } = await scanPending(sid)
  const messages = items.filter((it) => !it.skip && !it.residue).map((it) => it.m) // 实际投递：非自、非残留
  async function commit() {
    return withKeyLock(`commit:${sid}`, async () => {
      // 房间单游标逐房间推进到 max scanned（hook 全量投、越过一切含自发）。advanceWatermark 是 Redis 端原子单调 max
      // ——跨锁（pump:sid vs commit:sid）多写者同语义、不回退、不重投，故无需此处再做 JS-RMW（§151 异语义灾难已与此无关）。
      for (const [rid, mx] of roomMax) await rs.advanceWatermark(sid, rid, mx)
      // 私信：投出的私信按其自身 wake claim（new→cur）；残留（new∩cur 崩溃残留）同样按自身 wake claim
      // ——清 orphan new、不重投。**勿硬编码 false**：wake:true 残留若 claim(false) 会被 claim 的 wake-guard 拒、留孤儿（L1）。
      for (const it of items) {
        if (it.rid !== null) continue
        await ms.claim(sid, it.m.id, !!it.m.wake)
      }
    })
  }
  return { messages, commit }
}

// 只读：list「待处理消息」区块的数据源。复用 scanPending——**不 claim、不前进游标**（纯观测、幂等，可反复调用；
// 游标推进唯一权威是投递机制 channel/hook，list/query 绝不消费消息）。注：scanPending 内 readWatermark 可能触发
// 一次性存储迁移写（双水位→单键），那是格式升级、游标值不变，非投递消费。
// 「未读」= 会被投递的待告知集（scanPending 的非自[skip]、非残留[residue] 项）。私信/房间分别计数，
// expectsReplyCount 只数 expects_reply flag（未读 = 尚未处理，无需 repliedRefsBy 的已回复对账）。
export async function collectUnreadSummary(sid) {
  const { items } = await scanPending(sid)
  const unread = items.filter((it) => !it.skip && !it.residue)
  const inboxCount = unread.filter((it) => it.rid === null).length
  const roomCount = unread.length - inboxCount
  const expectsReplyCount = unread.filter((it) => it.m.expects_reply === true).length
  // 最近 3 条：未读集按 _order 倒序（全局 seq 跨私信/房间流可比）取 3，返回原始消息（渲染交 handler/messages）。
  const recent = unread.slice()
    .sort((a, b) => (a.m._order < b.m._order ? 1 : a.m._order > b.m._order ? -1 : 0))
    .slice(0, 3).map((it) => it.m)
  return { inboxCount, roomCount, expectsReplyCount, recent }
}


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
