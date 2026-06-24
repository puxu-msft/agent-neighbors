import { shortRef } from './store.mjs'
import { getMessageStore, getRoomStore } from './storage/index.mjs'
import { sidForAlias } from './alias-claim.mjs'
import { PROJECT_RID } from './room.mjs'
import { timeLabel } from './timefmt.mjs'
import { deliveryReminder, expectsReplyMark, broadcastLabel, selfRecipientLabel, deliverLine, deliveryBatchHead, deliverBatch } from './messages.mjs'

// 排序/游标一律按 MessageStore 的 _order 令牌（不透明、单调递增的到达序），不再按 msg.id。
// Redis 后端 _order=seq（服务端 INCR 单权威，跨机正确——ULID 内嵌各机墙钟会因偏移错序，seq 不会）。
// 信箱按 sid keyed（§2.1）：own-inbox 读写一律传本会话自己的 sid，不再先解析别名。
//
// 投递游标统一（§3/§7）：channel 与 hook **共享一套抓取 + 认领机制**（scanPending + 房间单游标），二者互补——
// `wake` 不再是「路由到两条轨/两个水位」的分区键，只表示「值不值得唤醒空闲 agent」：
//   - 房间（含项目室 __project__=广播，SessionStart auto-join）：per-(sid,rid) **单游标** room:cur:<sid>:<rid>，
//     channel 与 hook 共享、皆经 advanceWatermark **原子 CAS** 认领（旧 chan/hook 双水位已塌缩）。
//   - hook（补课）：每 tick 投本会话**一切待告知**（两类 wake）；wake:true 也由 hook 兜底（channel 漏投时）。
//   - channel（实时）：本轮**有可投的 wake:true**才投——并捎带本批一切 wake:false 积压（piggyback）；
//     全 wake:false → no-op（不投/不认领，留给 hook），故裸 wake:false 不唤醒空闲 agent。
//   - 私信：maildir per-message claim（new→cur，单胜出原子）。
// **claim-then-emit（先认领后投，§8 决策）**：channel 与 hook 是**两个进程**的两个投递面，`withKeyLock` 仅进程内、
//   对它们无效——故跨面去重靠**每条一次原子 CAS 认领**（房间 advanceWatermark / 私信 claim，均返回赢/输）：**抢到才投、
//   输了（另一面已认领）就跳过**。这给**绝不重复**（at-most-once）。代价:认领在 emit 之前——若赢者的 emit 失败
//   （channel `pushOne` 真传输故障 reject，罕见≈断连；hook 的 stdout 输出几乎不失败），该条已认领却未投出 → **丢失**
//   （另一面已 CAS 输、不会补；单调游标不可回滚）。这是从旧 at-least-once（最坏重一次）**故意翻转**为 at-most-once
//   （最坏丢一次）：reject 罕见且≈会话终态，权衡后选「绝不重」优于「绝不丢」（消息仍在房间史可 query）。


// 共享抓取核心（投递游标统一，§3/§7）：扫本会话成员房间集（含项目室 __project__=广播）+ 私信 new，
// 收**一切待告知**——房间 _order>单游标（自发仍入、标 skip 以便越过游标）、私信 new（自发跳过、cur 残留标 residue）。
// 两类 wake 都收（wake 不再路由、只决定唤醒）。channel(pump) 与 hook(collectPending) **共享此抓取**，各自决定投递策略：
//   - hook：claim-then-collect 投本会话一切待告知（两类 wake）；CAS 抢到才收，输者跳过（另一面已投）。
//   - channel：唤醒门（仅本轮有可投 wake:true 才投）+ 逐条 CAS claim-then-emit + 背压（reject 即停）。
// **只读、不认领**——认领由 collectPending / pump 在抓取后逐条做。H2（self-skip sid 化，§17）：自跳过/越过按
// `m.from_sid === sid`（会话稳定身份）。旧消息无 from_sid → undefined≠sid → 不跳过（与既有容忍一致）。
export async function scanPending(sid) {
  const ms = getMessageStore()
  const rs = getRoomStore()
  const items = [] // { m, rid|null, skip:bool, residue:bool }，按 _order 升序
  for (const rid of await rs.memberRooms(sid)) {
    const wm = await rs.readWatermark(sid, rid)
    for (const m of await rs.list(rid)) {
      if (m._order == null) continue
      if (wm === null || m._order > wm) items.push({ m, rid, skip: m.from_sid === sid, residue: false })
    }
  }
  // 私信 cur（已认领）id 集——new∩cur 崩溃残留对账（hook 自愈 claim、channel 跳过，皆不重投）。
  // Redis claim 是单 Lua 原子搬移、永不 new∩cur，故此集常空；保留为防御性自愈（幂等）。
  const curIds = new Set((await ms.list({ kind: 'inbox', sid, box: 'cur' })).map((m) => m && m.id).filter(Boolean))
  for (const m of await ms.list({ kind: 'inbox', sid, box: 'new' })) {
    if (m._order == null || typeof m.id !== 'string' || !m.id || m.from_sid === sid) continue // self-skip 按 sid；id 用于 claim
    items.push({ m, rid: null, skip: false, residue: curIds.has(m.id) })
  }
  items.sort((a, b) => (a.m._order < b.m._order ? -1 : a.m._order > b.m._order ? 1 : 0))
  return { items }
}

// 钩子投递（hook 轨，scripts/on-*.mjs）：投本轮**一切待告知**（两类 wake）。返回 { messages, commit }：
//   - `messages`：抓取到的待告知（**未认领**）——供脚本判「有无可投 / 续跑上限是否该推迟」（推迟则不调 commit、不认领 → 不丢）。
//   - `commit()`：**claim-then-collect**——对每条做一次原子 CAS 认领（房间 advanceWatermark / 私信 claim），**返回抢到的子集**
//     供脚本 emit；另一面（channel）并发抢走的 → CAS 输 → 不在返回里（跨进程去重）。自发/越过-skip 仅前进游标不收；残留自愈 claim 清。
// 脚本须 emit `commit()` 的返回值（赢得的），而非 `messages`（抓取集）。认领在 emit 之前——claim-then-emit（§8）。
export async function collectPending(sid) {
  const ms = getMessageStore()
  const rs = getRoomStore()
  const { items } = await scanPending(sid)
  const messages = items.filter((it) => !it.skip && !it.residue).map((it) => it.m) // 待告知（未认领）
  async function commit() {
    const won = []
    for (const it of items) {
      if (it.rid !== null) { // 房间
        if (it.skip) { await rs.advanceWatermark(sid, it.rid, it.m._order); continue } // 自发：越过、不收
        if (await rs.advanceWatermark(sid, it.rid, it.m._order)) won.push(it.m) // CAS 抢到才收
      } else { // 私信
        if (it.residue) { await ms.claim(sid, it.m.id, !!it.m.wake); continue } // 残留自愈、不收
        if (await ms.claim(sid, it.m.id, !!it.m.wake)) won.push(it.m) // CAS 抢到才收
      }
    }
    return won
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
