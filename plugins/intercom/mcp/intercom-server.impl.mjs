// 第三方依赖(SDK/zod)经 _deps.mjs 的 createRequire shim 解析(裸 ESM import 不走 NODE_PATH，实测会崩)。
// 本 impl 仅由 bootstrap(intercom-server.mjs)在依赖就绪后动态 import，故顶层 import _deps 必成功。
import { McpServer, StdioServerTransport, z } from './_deps.mjs'
import { exitOnDisconnect } from './_exit-on-disconnect.mjs'
import { assertAlias, canonicalizeTarget } from '../lib/paths.mjs'
import { shortRef } from '../lib/store.mjs'
import { getMessageStore, getRoomStore, assertBackendReady, getSessionStore } from '../lib/storage/index.mjs'
import { repliedRefsBy, collectUnreadSummary } from '../lib/deliver.mjs'
import { selectMessages } from '../lib/querycore.mjs'
import { registryLooksStale } from '../lib/sessions.mjs'
import { setStatus, listWithStatus } from '../lib/status.mjs'
import { timeLabel, parseTimeBound } from '../lib/timefmt.mjs'
import { statusMaxChars } from '../lib/config.mjs'
import { lockAcquire, lockRelease, lockList, lockId, lockSubscribe, lockUnsubscribe, listLockSubscribers, lockHandoff, lockHeldByMe, lockFree } from '../lib/locks.mjs'
import { resolveAlias, aliasResolveBudget, aliasForSession, resolveIdentity, ensureSessionRegistered } from '../lib/identity.mjs'
import { sendMessage } from '../lib/send-core.mjs'
import { takeoverAlias, NAME_CAP } from '../lib/takeover.mjs'
import { releaseAlias } from '../lib/alias-claim.mjs'
import { manageRoom, addMember, removeMember, assertRid, PROJECT_RID, roomPresence, onlineSidSet } from '../lib/room.mjs'
import { getWatchPort } from '../lib/storage/index.mjs'
import { redisPrefix } from '../lib/storage/redis/conn.mjs'
import { lockWaitTimeout } from '../lib/config.mjs'
import { beat } from '../lib/heartbeat.mjs'
import { requestSelfProbe, readSelfProbe } from '../lib/selfprobe.mjs'
import { armChannelPump, channelHealthy } from './channel-server.impl.mjs'
import { descSend, descList, descStatus, descQuery, queryLine, queryBlock, queryPageFooter, queryCursorConflict, queryRefNotFound, queryRefAmbiguous, queryTimeInvalid, queryTimeRange, descLock, lockHeld, lockNotHeld, lockRetryHint, lockHandedToYou, lockWaitTimedOut, lockReleased, lockNotFound, lockNotYours, noPeers, registryStale, listBlock, channelAliasNotReady, illegalResource, statusTooLong, statusUpdated, noMessages, broadcastLabel, unknownLockAction, unknownIdentity, lockSubscribed, lockUnsubscribed, lockHandedTo, lockHandoffWakeBody, lockReleaseWakeBody, lockWaitAborted, descListRooms, descManageRoom, roomsBlock, roomsExpandTruncated, noRooms, noRoomsMatch, roomMembersBlock, noRoomMembers, noOnlineRoomMembers, roomNotFound, roomManaged, roomMemberOffline, descTakeover, sentTakeover, takeoverToOffline, takeoverHolderActive, takeoverRace, takeoverNotice, takeoverCapExceeded, sendFromNotOwned, statusPrimaryNotOwned, descRelease, sentReleased, releaseNotOwned, channelInstructions } from '../lib/messages.mjs'
import { diag } from '../lib/diag.mjs'

// MCP server 进程注入的本会话 sid（spawn-time 注入、一进程一身份）。缺失/空 → null。
function sessionId() { return process.env.CLAUDE_CODE_SESSION_ID || null }

// 该锁在 Redis 的键名（WatchPort 监听目标：持有者 release/handoff 写此键 → keyspace 事件触发谓词复查）。
function lockKeyFor(target) { return `${redisPrefix()}lock:${lockId(target.ns, target.canonical)}` }

// 房间名（rid）边界校验：与 assertRid 同则，非法 → illegalResource 包装（协议层 zod 已先拦，此为纵深）。
function assertRoomRid(room) {
  try { return assertRid(room) } catch (e) { throw new Error(illegalResource(e.message)) }
}

// lock(wait) 同步阻塞底座（§8.2，CRITICAL）。同步等到「可获取」再尝试 acquire，返回 ✅/❌（超时→❌可重试）。
// 谓词「可获取」= lockHeldByMe(me)（已交接给我，notify=one handoff）∨ lockFree（空闲 ∨ 可回收 DEAD/超租约）。
//   ① acquireExclusive 单 Lua 原子（locks.mjs）——不双授；
//   ② 被交接者醒来 lockHeldByMe 读精确锁记录 holder===me → 直接持有、**不重抢**；
//   ③ notify=all 是「惊群但无双授」：多等者同时醒、各自 acquireExclusive，至多一人 held=true、余者 ❌ 可重试。
// 不做死锁检测。超时/被 CC 砍 → ❌「可重试」，模型自行重发 lock(wait)（决策 4：失败重试覆盖 CC 超时）。
async function waitThenAcquire(target, from, sid, { ttl_s, note, signal }) {
  // 登记订阅：release notify=one 可原子交接给我；其阻塞谓词的 lockHeldByMe 分支命中即返 ✅（不重抢）。
  // async:false=同步阻塞等待者（本 handler 正 await，WatchPort 谓词唤醒，release/handoff 无需给它发 channel 通知）。
  await lockSubscribe(target.ns, target.canonical, { alias: from, sid, async: false })
  try {
    const { why } = await getWatchPort().waitForChange({
      targets: [lockKeyFor(target)],
      // 谓词每 tick / keyspace 事件复查：已交接给我（按 sid 身份）∨ 锁可获取（空闲/可回收）。
      predicate: async () =>
        (await lockHeldByMe(target.ns, target.canonical, sid)) ||
        (await lockFree(target.ns, target.canonical)),
      timeoutMs: lockWaitTimeout() * 1000, // 默认 0=无自定超时；上限交给 CC 的 MCP 调用超时（FINDINGS §六）
      signal, // CC 超时/中断 → notifications/cancelled → abort 此 signal → finally 退订，零孤儿（POC 实证，FINDINGS §六）
    })
    // 命中可获取（preexisting/change）→ 先看是否已被交接给我（已持有、不重抢）。
    if (why === 'preexisting' || why === 'change') {
      if (await lockHeldByMe(target.ns, target.canonical, sid)) {
        diag(`lock wait→handed ns=${target.ns} res=${target.canonical} to=${from}`)
        return lockHandedToYou({ resource: target.canonical, ns: target.ns })
      }
      // 否则尝试 acquire（acquireExclusive 单 Lua 原子；notify=all 惊群下至多一人 held）。
      const r = await lockAcquire(target.ns, target.canonical, { sid, alias: from }, { ttlS: ttl_s || 0, note })
      diag(`lock wait→acquire ns=${target.ns} res=${target.canonical} by=${from} held=${r.held}`)
      if (r.held) return lockHeld({ resource: r.resource, ns: r.ns, from, reentrant: r.reentrant })
      // 被别的醒来者抢先（惊群竞争）→ ❌ 可重试。
      return lockWaitTimedOut({ resource: target.canonical, ns: target.ns, holder: r.holder })
    }
    // 收尾（abort / timeout）再查一次 lockHeldByMe：交接恰在 waitForChange resolve 与本检查之间落地时，锁可能已被交接给我
    // → 返 ✅「已交接、不重抢」，避免把已持有的锁误报为取消/超时（否则模型重发虽靠重入自愈，但中间一拍被误告「未持有」、锁滞留）。
    if (await lockHeldByMe(target.ns, target.canonical, sid)) {
      diag(`lock wait→handed-at-end ns=${target.ns} res=${target.canonical} to=${from} why=${why}`)
      return lockHandedToYou({ resource: target.canonical, ns: target.ns })
    }
    // abort（CC 超时/用户中断，经 signal）→ 优雅收尾文案；自定超时（LOCK_WAIT_TIMEOUT>0 时）→ ❌ 可重试。
    if (why === 'aborted') {
      diag(`lock wait→aborted ns=${target.ns} res=${target.canonical} by=${from}`)
      return lockWaitAborted({ resource: target.canonical, ns: target.ns })
    }
    diag(`lock wait→timeout ns=${target.ns} res=${target.canonical} by=${from} why=${why}`)
    return lockWaitTimedOut({ resource: target.canonical, ns: target.ns })
  } finally {
    // 等待结束（无论结果）拆除订阅：等者已不再阻塞，留着订阅会被后续 release 误交接给醒不来的会话。
    // 用入口捕获的 sid（非 finally 时重读 env——并发会话可能已改 env，重读得 null 会令 hDel 崩）。
    await lockUnsubscribe(target.ns, target.canonical, sid)
  }
}
async function lockAcquireText({ op, path, wait = false, ttl_s, note, signal }) {
  const sid = sessionId()
  const from = await resolveAlias(sid, aliasResolveBudget())
  if (!from) throw new Error(channelAliasNotReady())
  assertAlias(from)
  let target, r
  try {
    target = canonicalizeTarget({ op, path })
    r = await lockAcquire(target.ns, target.canonical, { sid, alias: from }, { ttlS: ttl_s || 0, note })
  } catch (e) { throw new Error(illegalResource(e.message)) }
  diag(`lock acquire ns=${r.ns} res=${r.resource} by=${from} held=${r.held}${r.reentrant ? ' reentrant=1' : ''}${r.held ? '' : ` holder=${r.holder} state=${r.holderState}`}${ttl_s ? ` ttl_s=${ttl_s}` : ''}${wait ? ' wait=1' : ''}`)
  if (r.held) return lockHeld({ resource: r.resource, ns: r.ns, from, reentrant: r.reentrant })
  if (!wait) return `${lockNotHeld({ resource: r.resource, holder: r.holder, state: r.holderState })}${lockRetryHint()}`
  // wait=true：同步阻塞在 WatchPort 直到可获取/交接或被 CC 取消（无自定超时，默认）。sid 入口捕获、贯穿等待（finally 不重读 env）。
  return waitThenAcquire(target, from, sid, { ttl_s, note, signal })
}
// 选 notify=one 的交接目标：to 指定 → 该别名；否则**优先 async:false 活阻塞等待者**(其 lock(wait) 正 await，
// WatchPort 谓词即醒、最可靠、不依赖 channel)，无则退而取最早的 async:true 异步订阅者(idle，靠 channel 唤醒)。
// FIFO 序由 listLockSubscribers 保证。
async function chooseHandoffTarget(target, to) {
  const subs = await listLockSubscribers(target.ns, target.canonical) // 已滤 DEAD、FIFO
  // to 可填同伴别名或会话 sid（可选 @ 前缀）；订阅记录同时带 alias+sid，故按二者任一匹配。无匹配 → 退化 FIFO/all（非错误）。
  const x = to ? (to[0] === '@' ? to.slice(1) : to) : null
  const cands = x ? subs.filter((s) => s.alias === x || s.sid === x) : subs
  return cands.find((s) => s.async === false) || cands[0] || null
}
async function lockReleaseText({ op, path, notify = 'all', to }) {
  const sid = sessionId()
  const from = await resolveAlias(sid, aliasResolveBudget())
  if (!from) throw new Error(channelAliasNotReady())
  assertAlias(from)
  let target
  try { target = canonicalizeTarget({ op, path }) } catch (e) { throw new Error(illegalResource(e.message)) }
  // notify=one：把锁原子交接给一个订阅者（ta 的阻塞谓词 lockHeldByMe 命中被唤醒、醒来即持有、不重抢）。
  if (notify === 'one') {
    const chosen = await chooseHandoffTarget(target, to)
    if (chosen) {
      const h = await lockHandoff(target.ns, target.canonical, sid, { sid: chosen.sid, alias: chosen.alias })
      if (h.handed) {
        await lockUnsubscribe(target.ns, target.canonical, chosen.sid) // 被交接者已得锁，移出订阅
        diag(`lock handoff ns=${target.ns} res=${target.canonical} from=${from} to=${chosen.alias}`)
        // 被交接者若是 async:true 异步订阅者(idle、非阻塞 wait)→ 经 channel wake:true 唤醒它、告知已持锁(stranding 修复)。
        // async:false 活等待者由 WatchPort 谓词自醒，不发冗余通知。best-effort:channel 漏一次由对端下次活动兜底。
        if (chosen.async && chosen.alias !== from) {
          try { await sendMessage({ from, fromSid: sid, to: chosen.alias, body: lockHandoffWakeBody({ resource: target.canonical, ns: target.ns, from }), wake: true }) } catch { /* best-effort */ }
        }
        return lockHandedTo({ resource: target.canonical, ns: target.ns, to: chosen.alias })
      }
      // handoff 失败（holder 已变 / 窄缝被抢）→ 退化 notify=all（下方），绝不发"已交接"误导
    }
    // 无合格交接目标 / handoff 失败 → 退化 all
  }
  // notify=all（默认 / 退化）：释放锁 + 清订阅（订阅者各自被 keyspace 唤醒、谓词 lockFree 命中重抢——惊群但无双授）。
  let r
  try { r = await lockRelease(target.ns, target.canonical, { sid, alias: from }) } catch (e) { throw new Error(illegalResource(e.message)) }
  diag(`lock release ns=${target.ns} res=${r.resource} by=${from} released=${r.released}${r.released ? '' : ` reason=${r.reason}${r.holder ? ` holder=${r.holder}` : ''}`}`)
  if (r.released) {
    const subs = await listLockSubscribers(target.ns, target.canonical) // 捕获后再清(清掉就枚举不到了)
    for (const s of subs) await lockUnsubscribe(target.ns, target.canonical, s.sid)
    // async:true 异步订阅者(idle)经 channel wake:true 唤醒可重抢;async:false 阻塞等待者由 keyspace→WatchPort 谓词
    // (lockFree)自醒重抢，不发冗余通知。best-effort:channel 漏一次由对端下次活动兜底。
    for (const s of subs) {
      if (s.async && s.alias !== from) {
        try { await sendMessage({ from, fromSid: sid, to: s.alias, body: lockReleaseWakeBody({ resource: r.resource, ns: target.ns, from }), wake: true }) } catch { /* best-effort */ }
      }
    }
    return lockReleased(r.resource)
  }
  if (r.reason === 'not-found') return lockNotFound(r.resource)
  return lockNotYours({ resource: r.resource, holder: r.holder, from })
}
async function lockSubscribeText({ op, path }) {
  const sid = sessionId()
  const from = await resolveAlias(sid, aliasResolveBudget())
  if (!from) throw new Error(channelAliasNotReady())
  assertAlias(from)
  let target
  try { target = canonicalizeTarget({ op, path }) } catch (e) { throw new Error(illegalResource(e.message)) }
  await lockSubscribe(target.ns, target.canonical, { alias: from, sid, async: true })
  diag(`lock subscribe ns=${target.ns} res=${target.canonical} by=${from}`)
  return lockSubscribed({ resource: target.canonical, ns: target.ns })
}
async function lockUnsubscribeText({ op, path }) {
  const sid = sessionId()
  const from = await resolveAlias(sid, aliasResolveBudget())
  if (!from) throw new Error(channelAliasNotReady())
  assertAlias(from)
  let target
  try { target = canonicalizeTarget({ op, path }) } catch (e) { throw new Error(illegalResource(e.message)) }
  await lockUnsubscribe(target.ns, target.canonical, sid)
  diag(`lock unsubscribe ns=${target.ns} res=${target.canonical} by=${from}`)
  return lockUnsubscribed({ resource: target.canonical, ns: target.ns })
}

// 房间成员名册（list_rooms 单房视角 + 目录展开共用）：memberRecords 一次拿全员 sid+join_ts → 解析展示名 + 标存活态
// （onlineSids 预算共享,免 per-成员 N+1），**在线优先排序**（次 join_ts 升序=早加入在前,再别名）。返回 [{alias, alive, join_ts}]。
async function roomMemberList(rs, rid, onlineSids) {
  const recs = await rs.memberRecords(rid)
  const members = await Promise.all(recs.map(async (r) => ({
    alias: (await aliasForSession(r.sid)) || r.sid, // 解析不到展示名（死会话残留）→ 退回 sid
    alive: onlineSids.has(r.sid),
    join_ts: r.join_ts,
  })))
  members.sort((a, b) => (Number(b.alive) - Number(a.alive)) || (a.join_ts - b.join_ts) || a.alias.localeCompare(b.alias))
  return members
}

// send.from 的 reply 默认（§3.2）：被回复消息（reply_to=#短号）当初投给的那个名（.to）；该名仍属本会话则用之、
// 否则回退主名。在本会话自己信箱(new+cur)里按 shortRef 定位被回复消息（O(信箱)、有界）；定位/校验失败 → 主名。
async function defaultFromForReply(sid, replyTo, primary) {
  try {
    const ref = String(replyTo).replace(/^#/, '')
    const store = getMessageStore()
    for (const box of ['new', 'cur']) {
      const msgs = await store.list({ kind: 'inbox', sid, box })
      const hit = msgs.find((m) => shortRef(m.id) === ref)
      if (hit?.to && (await getSessionStore().hasName(sid, hit.to))) return hit.to
    }
  } catch { /* 定位失败 → 回退主名 */ }
  return primary
}

export const handlers = {
  // 薄委托：发送逻辑唯一实现在 lib/send-core.mjs。
  // send 必须保留为 handlers 的键（plugin-assets 测试以 handlers 键为注册工具真值来源）。
  // 别名由服务器从注入的 sid 解析后注入（绝不信任模型给的 from）。
  async send(a) {
    const sid = sessionId()
    const primary = await resolveAlias(sid, aliasResolveBudget())
    if (!primary) throw new Error(channelAliasNotReady())
    // H2（§17）：携带发送者 sid 作 self-skip 稳定身份（别名可回收复用、from 仅展示）。
    // 公开入参 message → 内部记录字段 body 的边界映射（内部 sendMessage/m.body 一律按 body，不随 UI 关键词改名）。
    // send.from（§3.2）：以自己持有的哪个名发。显式 from 须 ∈ 自己 names（无法冒充他人）；省略时 reply 默认被回复
    // 消息当初投给的那个名（让对方无缝），否则主名。from 仅展示，fromSid 恒真实 sid → self-skip 完整。
    const { message, from: reqFrom, ...rest } = a
    let from = primary
    if (reqFrom != null) {
      const name = reqFrom[0] === '@' ? reqFrom.slice(1) : reqFrom
      if (!(await getSessionStore().hasName(sid, name))) throw new Error(sendFromNotOwned(name))
      from = name
    } else if (rest.reply_to) {
      from = await defaultFromForReply(sid, rest.reply_to, primary)
    }
    return sendMessage({ ...rest, body: message, from, fromSid: sid })
  },
  // takeover：接管离线别名（§3.1）。alias=要接管的名（可 @）、to=接管后持有者（身份）、force=越启动宽限。
  // `by`=发起者 sid（服务器注入，审计/族谱，绝不信模型）。成功后 best-effort 唤醒被指派者（认知通知）。
  async takeover({ alias, to, force = false }) {
    const sid = sessionId()
    const fromAlias = await resolveAlias(sid, aliasResolveBudget()) // 确保发起者已注册 + 取展示名（wake from）
    if (!fromAlias) throw new Error(channelAliasNotReady())
    const toIdent = await resolveIdentity(to)
    if (!toIdent) throw new Error(unknownIdentity(to))
    const name = alias[0] === '@' ? alias.slice(1) : alias // 容 @ 前缀（与 identityField 一致）
    const r = await takeoverAlias({ alias: name, toSid: toIdent.sid, by: sid, force: !!force })
    if (!r.ok) {
      if (r.reason === 'to_offline') throw new Error(takeoverToOffline(to))
      if (r.reason === 'holder_active') throw new Error(takeoverHolderActive(name))
      if (r.reason === 'cap_exceeded') throw new Error(takeoverCapExceeded({ to, cap: NAME_CAP }))
      throw new Error(takeoverRace(name))
    }
    // 唤醒被指派者（认知通知；非 self、非 noop 才发）。复用已验证的 send(wake:true)，best-effort 吞错。
    if (r.outcome !== 'noop' && toIdent.sid !== sid) {
      try { await sendMessage({ from: fromAlias, fromSid: sid, to: toIdent.alias, body: takeoverNotice({ alias: name, byAlias: fromAlias }), wake: true }) } catch { /* best-effort */ }
    }
    return sentTakeover({ alias: name, to: toIdent.alias, outcome: r.outcome, version: r.version })
  },
  // list：一站式态势概览（同伴 + 活动锁 + 我的房间）。三区块装配，空区块（无锁/无房间）整块略。
  async list() {
    const now = Date.now()
    // ① 在线同伴（含自己；UI 层排除自己）。空 → registryLooksStale 选 registryStale / noPeers 文案。
    const peerList = await listWithStatus()
    const peers = peerList.map((x) => ({ alias: x.alias, text: x.text, label: timeLabel(x.statusTs, now) }))
    const peersEmpty = registryLooksStale() ? registryStale() : noPeers()
    // ② 活动资源锁（与原 lock_list 同口径：holder/存活态 state/note/订阅者；存活态是协调依赖，勿丢）。
    const ls = await lockList()
    const lockRows = await Promise.all(ls.map(async (l) => ({
      resource: l.resource, ns: l.ns, holder: l.holder, state: l.state, note: l.note,
      subscribers: (await listLockSubscribers(l.ns, l.resource)).map((s) => s.alias),
    })))
    // ③ 我加入的房间（含项目室）：反向索引 memberRooms(sid) 直取，按 rid 排序。
    // ④ 待处理消息（只读、不动游标）：collectUnreadSummary 复用 scanPending 算未读私信/房间计数 + 期待回应数 + 最近 3 条；空则整块略。
    const mySid = sessionId()
    const roomRows = []
    let pending = null
    if (mySid) {
      const rs = getRoomStore()
      const onlineSids = await onlineSidSet() // 一次 listFresh,供各房计数(免 per-房 N+1)
      for (const rid of (await rs.memberRooms(mySid)).sort()) {
        const meta = (await rs.meta(rid)) || {}
        const { online, count } = await roomPresence(rid, onlineSids)
        roomRows.push({ rid, description: meta.description || '', count, online, closed: meta.closed === '1' })
      }
      const sum = await collectUnreadSummary(mySid)
      if (sum.inboxCount || sum.roomCount) {
        pending = {
          inboxCount: sum.inboxCount, roomCount: sum.roomCount, expectsReplyCount: sum.expectsReplyCount,
          // 最近 3 条经 queryLine 渲染（真实 to、带 #短号便于和自动投递对账判重复）；广播/项目室 presence → 「广播」标签。
          recentLines: sum.recent.map((m) => queryLine({
            ref: shortRef(m.id), from: m.from,
            to: (m.to === 'broadcast' || m.to === '#__project__') ? broadcastLabel() : m.to,
            label: timeLabel(m.ts, now), replyRef: m.reply_to ? shortRef(m.reply_to) : '', body: m.body,
          })),
        }
      }
    }
    return listBlock({ now, peers, peersEmpty, lockRows, roomRows, pending })
  },
  async status({ text, primary }) {
    const sid = sessionId()
    let from = await resolveAlias(sid, aliasResolveBudget())
    if (!from) throw new Error(channelAliasNotReady())
    assertAlias(from)
    // status.primary（§3.4）：把主名设为自己持有的某个名。**用 setPrimary（RMW 只改 alias/version）而非 writeSelf**
    // ——writeSelf/register 是整记录 SET、会抹掉 status_text（同会话设主名不该清状态）。source 与主名正交、不动。
    if (primary != null) {
      const name = primary[0] === '@' ? primary.slice(1) : primary
      const meta = (await getSessionStore().getNames(sid))[name]
      if (!meta) throw new Error(statusPrimaryNotOwned(name))
      await getSessionStore().setPrimary(sid, name, meta.version)
      from = name
    }
    if (text != null) {
      const t = text ?? ''
      const max = statusMaxChars() // 0=不限（默认信任）
      if (max > 0 && t.length > max) throw new Error(statusTooLong({ len: t.length, max }))
      await setStatus(sid, t) // status 按 sid keyed（§2.1）；并入 self 主记录（self 已有 alias，不再单存）
    }
    return statusUpdated(from)
  },
  // release：主动放弃一个自有别名（让出去供他人认领/讨回，§5 讨回的 ONLINE 侧——持有者主动送出）。
  async release({ alias }) {
    const sid = sessionId()
    const fromAlias = await resolveAlias(sid, aliasResolveBudget())
    if (!fromAlias) throw new Error(channelAliasNotReady())
    const name = alias[0] === '@' ? alias.slice(1) : alias
    const store = getSessionStore()
    if (!(await store.hasName(sid, name))) throw new Error(releaseNotOwned(name))
    await releaseAlias(name, sid)  // version 守卫释放 aliases 认领（仅当前持有者；族谱持久不删）
    await store.delName(sid, name) // 从自己 names HDEL
    // 释放的是主名 → 经 registerSession 重新对账挑主名（reaffirm 幸存名 / 归零补新名）。
    const newPrimary = name === fromAlias ? await ensureSessionRegistered(sid) : null
    return sentReleased({ alias: name, newPrimary })
  },
  async query({ channel, as = null, sender = null, unanswered = false, contains = null, since = null, until = null, before = null, after = null, offset = 0, limit = 20 }) {
    if (before && after) throw new Error(queryCursorConflict())
    // 时间区间边界解析（标准时间 ISO 8601；裸日期按本地含整日，见 parseTimeBound）。非法 → 报错。
    let sinceMs = null, untilMs = null
    if (since != null) { sinceMs = parseTimeBound(since, { end: false }); if (Number.isNaN(sinceMs)) throw new Error(queryTimeInvalid('since', since)) }
    if (until != null) { untilMs = parseTimeBound(until, { end: true }); if (Number.isNaN(untilMs)) throw new Error(queryTimeInvalid('until', until)) }
    if (sinceMs != null && untilMs != null && sinceMs > untilMs) throw new Error(queryTimeRange(since, until))
    // 视角：留空=自己（与 send 同源解析）。as 是身份（同伴别名或会话 sid，可选 @）→ 解析；未知身份报错。
    let viewer, viewerSid
    if (as) {
      const ident = await resolveIdentity(as)
      if (!ident) throw new Error(unknownIdentity(as))
      viewer = ident.alias; viewerSid = ident.sid
    } else {
      const self = sessionId()
      viewer = await resolveAlias(self, aliasResolveBudget()); viewerSid = self
    }
    // sender 同样可别名或 sid → 解析成 alias 作过滤键（消息 from 存 alias）；未知报错。
    let senderAlias = null
    if (sender) {
      const sIdent = await resolveIdentity(sender)
      if (!sIdent) throw new Error(unknownIdentity(sender))
      senderAlias = sIdent.alias
    }
    const lim = Math.min(Math.max(Number.isInteger(limit) ? limit : 20, 1), 100)
    const ms = getMessageStore()
    // 定界
    let scoped
    if (channel === 'inbox') {
      if (!viewerSid) throw new Error(channelAliasNotReady())
      // 信箱按 sid keyed（§2.1）：viewerSid = as 解析出的 sid，或自己的 sid。
      scoped = [
        ...await ms.list({ kind: 'inbox', sid: viewerSid, box: 'new' }),
        ...await ms.list({ kind: 'inbox', sid: viewerSid, box: 'cur' }),
      ]
      // new∩cur 残留去重（崩溃残留：同 id 可能并存）——按 id 保一条
      const seen = new Set(); scoped = scoped.filter((m) => m && m.id && !seen.has(m.id) && seen.add(m.id))
    } else if (channel.startsWith('room:')) {
      // 房间历史（§5）：query(channel="room:<rid>") 查室历史（加入后的补课通道）。未 GC 的全量历史，含 presence。
      const rid = assertRoomRid(channel.slice('room:'.length))
      if (!(await getRoomStore().exists(rid))) throw new Error(roomNotFound(rid))
      scoped = await getRoomStore().list(rid)
    } else {
      scoped = await getRoomStore().list(PROJECT_RID)
    }
    // unanswered 需要 as 已回复集（仅当启用时扫，扫候选发件人 + 广播）
    let repliedRefs = null
    if (unanswered) {
      const senders = [...new Set(scoped.filter((m) => m && m.expects_reply === true && m.from !== viewer).map((m) => m.from))]
      repliedRefs = await repliedRefsBy(viewer, senders)
    }
    const r = selectMessages(scoped, { sender: senderAlias, contains, unanswered, viewer, repliedRefs, sinceMs, untilMs, before, after, offset, limit: lim })
    if (r.error === 'not-found') throw new Error(queryRefNotFound(r.ref))
    if (r.error === 'ambiguous') throw new Error(queryRefAmbiguous(r.ref))
    if (r.page.length === 0) return noMessages()
    const now = Date.now()
    const lines = r.page.map((m) => queryLine({
      ref: shortRef(m.id), from: m.from,
      to: (m.to === 'broadcast' || m.to === '#__project__') ? broadcastLabel() : m.to, // 项目室 presence 同显「广播」（B2）
      label: timeLabel(m.ts, now), replyRef: m.reply_to ? shortRef(m.reply_to) : '', body: m.body,
    }))
    const footer = r.footerDir ? queryPageFooter({ dir: r.footerDir, channel, ref: r.footerRef }) : ''
    return queryBlock({ now, lines, footer })
  },
  // 合并的锁变更工具：一次授权即可 acquire/release/subscribe/unsubscribe（matched group，同风险等级）。查看活动锁用只读 list。
  // 目标 op/path 二选一由 canonicalizeTarget 在 handler 边界强制（恰一，挡空串/双填/全空 → illegalResource）。
  async lock({ action, op, path, wait = false, ttl_s, note, notify, to }, signal = undefined) {
    if (action === 'acquire') return lockAcquireText({ op, path, wait, ttl_s, note, signal })
    if (action === 'release') return lockReleaseText({ op, path, notify, to })
    if (action === 'subscribe') return lockSubscribeText({ op, path })
    if (action === 'unsubscribe') return lockUnsubscribeText({ op, path })
    throw new Error(unknownLockAction(action))
  },
  // ── 房间工具（B1，§5）。全开放权限；from 由 sid 解析（不接受自报）。──
  // list_rooms：房间目录（名 + 描述 + 成员 在线/总 + 我是否在内），按 as 视角过滤、按 id/描述子串搜索；可选 members 档展开成员名册。
  // as 视角（看谁加入的房间，与 query 的 as= 同轴）：留空=自己 / "<别名>"=该同伴 / "__project__"=全部。
  // room 给定 → 单房视角（忽略 as/search，等价旧 query_room；members 默认 all）。
  async list_rooms({ as = null, search = null, room = null, members = 'none' } = {}) {
    const rs = getRoomStore()
    const callerSid = sessionId()
    const onlineSids = await onlineSidSet() // 一次 listFresh,各房/各成员 presence 共用,免 N+1
    // ── 单房视角（room 给定）：忽略 as/search,展开该房名册（= 旧 query_room）。──
    if (room != null) {
      const rid = assertRoomRid(room)
      if (!(await rs.exists(rid))) throw new Error(roomNotFound(rid))
      const full = await roomMemberList(rs, rid, onlineSids)
      if (full.length === 0) return noRoomMembers(rid) // 真空房（无任何成员）
      const display = members === 'online' ? full.filter((m) => m.alive) : full
      if (display.length === 0) return noOnlineRoomMembers(rid) // 有成员但全离线（members:"online" 过滤空）——与真空房区分
      return roomMembersBlock({ now: Date.now(), rid, members: display })
    }
    // ── 目录视角。──
    const mode = (members === 'online' || members === 'all') ? members : 'none'
    let rids, anyRoom
    if (as === PROJECT_RID) {
      rids = await rs.listRooms() // 全局视角：全部房间
      anyRoom = rids.length > 0
    } else {
      // 视角身份：as 留空=自己；否则 as 是身份（同伴别名或会话 sid，可选 @）→ 解析；未知身份报错。
      let viewSid
      if (as) {
        const ident = await resolveIdentity(as)
        if (!ident) throw new Error(unknownIdentity(as))
        viewSid = ident.sid
      } else viewSid = callerSid
      rids = viewSid ? await rs.memberRooms(viewSid) : []
      anyRoom = rids.length > 0 || (await rs.listRooms()).length > 0 // rids 非空即省去额外查询
    }
    if (!anyRoom) return noRooms() // 一个房间都没有（空项目）
    const q = (search ?? '').trim().toLowerCase()
    const matched = []
    for (const rid of rids.sort()) {
      const meta = (await rs.meta(rid)) || {}
      const description = meta.description || ''
      if (q && !(rid.toLowerCase().includes(q) || description.toLowerCase().includes(q))) continue
      matched.push({ rid, description, closed: meta.closed === '1' })
    }
    if (matched.length === 0) return noRoomsMatch() // as 视角无房间 / search 滤空（与"一个房间都没有"区分）
    // 成本闸（M1）：成员展开仅当目录房间数 ≤ 阈值;超出只给计数 + 尾注提示传 room/search 收窄。
    const EXPAND_CAP = 8
    const expand = mode !== 'none' && matched.length <= EXPAND_CAP
    const truncated = mode !== 'none' && matched.length > EXPAND_CAP
    // 跨房并发取 presence(+ 可选成员名册)——让客户端连接层批处理。
    const rows = await Promise.all(matched.map(async (m) => {
      const mine = callerSid ? await rs.isMember(m.rid, callerSid) : false
      const row = { rid: m.rid, description: m.description, closed: m.closed, mine }
      if (expand) {
        const full = await roomMemberList(rs, m.rid, onlineSids) // memberRecords 一次拿全员+join_ts;count/online 由此派生(免再 roomPresence)
        row.count = full.length
        row.online = full.filter((x) => x.alive).length
        row.members = mode === 'online' ? full.filter((x) => x.alive) : full
      } else {
        const p = await roomPresence(m.rid, onlineSids)
        row.count = p.count; row.online = p.online
      }
      return row
    }))
    return roomsBlock({ now: Date.now(), rows, footer: truncated ? roomsExpandTruncated() : '' })
  },
  // manage_room：单一房间写工具——建房（创建者自动加入 + 发 join presence）/ 改 description / 关闭·重开（closed，open/close 语义）/ 成员增删（add/remove，收编 join/leave/invite/kick）。
  // 一次调用可组合多项增量：先 manageRoom 确保房间存在（不存在则建）并应用 description/closed，再按序 add/remove 成员；结果由 roomManaged 汇总成一句。
  async manage_room({ room, description = undefined, closed = undefined, add = [], remove = [] }) {
    const sid = sessionId()
    const from = await resolveAlias(sid, aliasResolveBudget())
    if (!from) throw new Error(channelAliasNotReady())
    const rid = assertRoomRid(room)
    const r = await manageRoom({ rid, description, closed, creatorSid: sid }) // r.created 原子（M1：SADD-returns-1）；同时应用 description/closed
    if (r.created) await addMember({ rid, sid, presence: true, fromAlias: from, whoAlias: from }) // 创建者自动加入（写 join 基线后标可见）+ 发 join presence
    // 成员增删（房间此刻必存在——新建已在上面建好）。每真增删发 wake:false presence。
    const addList = Array.isArray(add) ? add : []
    const remList = Array.isArray(remove) ? remove : []
    const added = []
    const alreadyMembers = [] // ④.3：resolve 成功但 addMember 返 false（已在房中）→ 与「加入」区分,不报错
    for (const entry of addList) {
      // 成员项可填同伴别名或会话 sid（可选 @ 前缀）→ 解析；解析不到 → roomMemberOffline（须可解析才能拉入）。
      const ident = await resolveIdentity(entry)
      if (!ident) throw new Error(roomMemberOffline(entry))
      // presence fromSid=操作者 sid（self-skip 稳定身份，与 from 别名配对）；sid=被加入成员 sid（成员/水位）；whoAlias=展示名。
      if (await addMember({ rid, sid: ident.sid, presence: true, fromAlias: from, fromSid: sid, whoAlias: ident.alias })) added.push(ident.alias)
      else alreadyMembers.push(ident.alias) // 已在房中（真新增=false）：不重发 presence、结果区分呈现
    }
    const removed = []
    for (const entry of remList) {
      const ident = await resolveIdentity(entry)
      if (!ident) continue // 解析不到 → 已不在（leave 已离线者）：幂等跳过，不报错
      if (await removeMember({ rid, sid: ident.sid, presence: true, fromAlias: from, fromSid: sid, whoAlias: ident.alias })) removed.push(ident.alias)
    }
    diag(`room manage rid=${rid} by=${from} created=${r.created} closed=${closed} add=${added.join(',')} already=${alreadyMembers.join(',')} remove=${removed.join(',')}`)
    return roomManaged({ rid, created: r.created, closed, descriptionSet: !r.created && description !== undefined && description !== null, added, removed, alreadyMembers })
  },
}

// MCP 边界校验：zod（从插件 node_modules 加载）用 .regex() 在协议层就拒掉非法别名（结构化报错，
// 与 handler 里的 assertAlias 路径穿越防御互为纵深）。
// identityField：身份输入（同伴别名或会话 sid，可选 @ 前缀）。sid 含大写（ULID）→ 字符集 [A-Za-z0-9_-]；禁 / : . 控制字符（redis key 注入安全）。
// __project__ 等保留 token 亦被此集容纳（list_rooms as 复用）。as/sender/lock-to/成员项均用之。
const identityField = z.string().regex(/^@?[A-Za-z0-9_-]+$/, '身份：同伴别名或会话 sid，可加 @ 前缀（字母数字与 _ - ）')
// send 的 to：身份（别名/sid，可选 @）/ "broadcast" / "#房间名"（§2.1 前缀消歧）——比 identityField 多容 # 前缀。
const sendToField = z.string().regex(/^(#[a-z0-9][a-z0-9_-]*|@?[A-Za-z0-9_-]+)$/, 'to：同伴别名或 sid（可加 @）/ "broadcast" / "#房间名"')
// 房间名（rid）：小写字母数字起始 + 下划线/连字符（与别名同形，寻址靠 #/@ 前缀区分）。
const roomField = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, '房间名仅允许小写字母数字、下划线、连字符，须字母数字起始')
// 锁资源前缀：协议层先拒控制字符/反斜杠/绝对路径前导；canonicalizeResource 再做 normalize + 逃逸断言。
const resourceField = z.string().min(1).max(256).regex(/^[A-Za-z0-9._/-]+$/, 'resource 仅允许字母数字与 . _ / -（仓库相对路径前缀）')
// op 命名空间名：扁平标识符，禁 / 与 :（与 canonicalizeOp 对齐）。op/path 二选一在 canonicalizeTarget 强制（恰一，挡空串/双填/全空 → illegalResource）。
const opField = z.string().min(1).max(256).regex(/^[A-Za-z0-9._-]+$/, 'op 仅允许字母数字与 . _ -（扁平名，禁 / 与 :）')

export function buildServer() {
  // 合并后单一 MCP server：同时注册工具（请求-响应）+ 声明 claude/channel 能力（实时推送泵）。
  // 工具能力由 registerTool 自动声明并与构造期 capabilities 合并（SDK registerCapabilities 是 merge 非 replace）。
  // 参照实现：claude-relay 的单 server 即「tools + experimental.claude/channel」并存。
  const server = new McpServer(
    { name: 'chat', version: '0.2.0' },
    { capabilities: { experimental: { 'claude/channel': {} } }, instructions: channelInstructions() })
  const dSend = descSend()
  server.registerTool('send',
    { description: dSend.summary,
      inputSchema: { to: sendToField.describe(dSend.params.to), message: z.string().describe(dSend.params.message), reply_to: z.string().nullable().optional().describe(dSend.params.reply_to), expects_reply: z.boolean().optional().describe(dSend.params.expects_reply), wake: z.boolean().optional().describe(dSend.params.wake), from: identityField.optional().describe(dSend.params.from) } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.send(a) }] }))
  server.registerTool('list',
    { description: descList(), inputSchema: {} },
    async () => ({ content: [{ type: 'text', text: await handlers.list({}) }] }))
  const dStatus = descStatus()
  server.registerTool('status',
    { description: dStatus.summary,
      inputSchema: { text: z.string().optional().describe(dStatus.params.text), primary: identityField.optional().describe(dStatus.params.primary) } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.status(a) }] }))
  const dQuery = descQuery()
  server.registerTool('query',
    { description: dQuery.summary,
      inputSchema: { channel: z.string().regex(/^(broadcast|inbox|room:[a-z0-9][a-z0-9_-]*)$/, 'channel：broadcast / inbox / room:<房间名>').describe(dQuery.params.channel), as: identityField.optional().describe(dQuery.params.as), sender: identityField.optional().describe(dQuery.params.sender), unanswered: z.boolean().optional().describe(dQuery.params.unanswered), contains: z.string().optional().describe(dQuery.params.contains), since: z.string().optional().describe(dQuery.params.since), until: z.string().optional().describe(dQuery.params.until), before: z.string().optional().describe(dQuery.params.before), after: z.string().optional().describe(dQuery.params.after), offset: z.number().int().nonnegative().optional().describe(dQuery.params.offset), limit: z.number().int().positive().optional().describe(dQuery.params.limit) } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.query(a) }] }))
  const dLock = descLock()
  server.registerTool('lock',
    { description: dLock.summary,
      inputSchema: { action: z.enum(['acquire', 'release', 'subscribe', 'unsubscribe']).describe(dLock.params.action), op: opField.optional().describe(dLock.params.op), path: resourceField.optional().describe(dLock.params.path), wait: z.boolean().optional().describe(dLock.params.wait), ttl_s: z.number().int().nonnegative().optional().describe(dLock.params.ttl_s), note: z.string().max(200).optional().describe(dLock.params.note), notify: z.enum(['one', 'all']).optional().describe(dLock.params.notify), to: identityField.optional().describe(dLock.params.to) } },
    async (a, extra) => ({ content: [{ type: 'text', text: await handlers.lock(a, extra?.signal) }] }))
  // ── 房间工具（B1，§5）。活动锁的只读查看已并入 list（lock_list 工具移除）。──
  const dLr = descListRooms()
  server.registerTool('list_rooms',
    { description: dLr.summary,
      inputSchema: { as: identityField.optional().describe(dLr.params.as), search: z.string().optional().describe(dLr.params.search), room: roomField.optional().describe(dLr.params.room), members: z.enum(['none', 'online', 'all']).optional().describe(dLr.params.members) } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.list_rooms(a) }] }))
  const dMr = descManageRoom()
  server.registerTool('manage_room',
    { description: dMr.summary,
      inputSchema: { room: roomField.describe(dMr.params.room), description: z.string().optional().describe(dMr.params.description), closed: z.boolean().optional().describe(dMr.params.closed), add: z.array(identityField).optional().describe(dMr.params.add), remove: z.array(identityField).optional().describe(dMr.params.remove) } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.manage_room(a) }] }))
  const dTakeover = descTakeover()
  server.registerTool('takeover',
    { description: dTakeover.summary,
      inputSchema: { alias: identityField.describe(dTakeover.params.alias), to: identityField.describe(dTakeover.params.to), force: z.boolean().optional().describe(dTakeover.params.force) } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.takeover(a) }] }))
  const dRelease = descRelease()
  server.registerTool('release',
    { description: dRelease.summary,
      inputSchema: { alias: identityField.describe(dRelease.params.alias) } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.release(a) }] }))
  return server
}

// MCP-beat（§10.1）：合并 server（含推送泵）寿命≈会话 → 周期 beat 作**唯一存活源**（取代 idle-rewake 的 ambient beat、及钩子活动 beat）。
// **ping-gated**：每拍先 channelHealthy(server) ——server.ping() 证 channel(stdout) 健康才打 beat；wedged channel（CC 停读）
// → ping 超时 → 跳过本拍 → 连续 ~3 拍（45s livenessTtl）后会话如实翻 DEAD（presence/锁回收/GC 自动跟随），不再「进程活就谎报在线」。
// 单次慢 ping 由 45s/3-beat 窗口吸收（不会误判健康会话离线）。SessionStart 仍打首次 beat 作冷启播种（server 冷启 >30s
// 期间靠它可寻址；beat() 在 self 未播种时本就 no-op，故首拍 ping 失败也无害——存活由 register 播种、非本循环首拍）。
// **不 unref**：beat 须随会话常驻（exitOnDisconnect 在断开时主动 process.exit，活着时 beat 钉住事件循环、与之兼容）。
// 抽出为可测函数：连接后立即一拍 + 周期 tick；返回 timer（便于测试清理）。sid 缺失 → 不武装（返回 null）。
export function startBeatLoop(server, sid, intervalMs = 15000) {
  if (!sid) return null
  const tick = async () => { if (await channelHealthy(server)) beat(sid).catch(() => {}) }
  tick().catch(() => {}) // 连接后立即一拍，不等首个 interval（与 SessionStart 冷启播种衔接）
  return setInterval(() => { tick().catch(() => {}) }, intervalMs) // 不 unref：随会话常驻
}

// server 自注册兜底（§6/§10.1，第二道防线）：即便 SessionStart 钩子层挂了（如 `${user_config.RUNTIME}` 未设致钩子
// 全废，见 run-js.sh），寿命≈会话、必启动、已注入 sid 的 MCP server 也主动确保本会话注册——否则「从不调用工具的
// 被动会话」会永久隐身（注册原本只在 SessionStart 钩子 或 首次「需别名工具」调用的 resolveAlias 自愈触发；被动会话
// 二者皆不发生）。用 `resolveAlias`（先短轮询等在途 SessionStart 2s→仍无才自愈）而非裸 `ensureSessionRegistered`：
// 给钩子优先机会、命中即复用其别名（幂等，single-flight 去重同进程并发），把与钩子的并发双认领窗口压到最小。
// selfprobe 去重（S1）：仅当标记不存在才 arm——钩子若已 requestSelfProbe 则复用其 ts，避免两次不同 ts 触发
// makeSelfProbeChecker 两次 push（用户收两条 channel-ready）。抽出为可测函数（同 startBeatLoop）；sid 缺失 → no-op。
// 失败路径（钩子全挂）下 resolveAlias 会先空转满预算（≈2s）才自愈——异常路径可接受的一次性冷启延迟。
export async function ensureRegisteredAndProbe(sid) {
  if (!sid) return
  await resolveAlias(sid, aliasResolveBudget()) // 确保注册（等钩子→自愈）：写 self+挑别名+joinProjectRoom+播种 beat
  if ((await readSelfProbe(sid)) == null) await requestSelfProbe(sid) // 兜底 arm channel-ready 自检（去重）
}

// 由 bootstrap(intercom-server.mjs)在依赖就绪后调用：连 stdio 启动统一 MCP server（工具 + channel 推送泵 + beat）。
export async function runStdio() {
  // 启动期 fail-fast：配为 redis 但不可达时打印清晰原因并非零退出（终止 server，避免带病运行/无效调用）。
  try {
    await assertBackendReady()
  } catch (e) {
    process.stderr.write(`[intercom] ${e.message}\n`)
    process.exit(1)
  }
  const transport = new StdioServerTransport()
  const server = buildServer()
  await server.connect(transport)
  exitOnDisconnect(transport) // 客户端断开即自退(stdio client-owned；防 WSL/init 下孤儿累积)
  // server 自注册兜底：fire-and-forget，不阻塞工具面；确保被动会话（从不调工具 + 钩子挂了）也注册、不隐身，
  // 并 arm channel-ready 自检。先于 beat loop——注册播种 self 后，startBeatLoop 的 beat 才非 no-op（beat 未播种则空转）。
  ensureRegisteredAndProbe(sessionId()).catch(() => {})
  startBeatLoop(server, sessionId()) // MCP-beat：唯一存活源（§10.1）——每拍先 server.ping() 证 channel 健康才打，online 诚实反映「可收推送」
  // 武装 channel 推送泵：fire-and-forget，工具面在 connect 后即可用、不被别名解析阻塞。
  armChannelPump(server, sessionId()).catch(() => {})
}
