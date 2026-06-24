// send-core：消息发送的单一实现（合并 server 的 send 工具；lock 释放/交接的唤醒也走它）。
// 仅依赖本目录 lib 模块（node:-only），install-by-copy 安全。
import { assertAlias } from './paths.mjs'
import { getMessageStore, getRoomStore } from './storage/index.mjs'
import { onlineAliases } from './sessions.mjs'
import { resolveIdentity } from './identity.mjs'
import { isRoomClosed, assertRid, PROJECT_RID } from './room.mjs'
import { messageMaxChars } from './config.mjs'
import { broadcastMinInterval } from './config.mjs'
import { broadcastWaitSeconds } from './ratelimit.mjs'
import { shortRef } from './store.mjs'
import { ulid } from './ulid.mjs'
import { diag } from './diag.mjs'
import { sentBroadcast, sentP2p, sentP2pOffline, sentRoom, missingFromSend, missingToSend, messageTooLong, broadcastTooFrequent, sendSelfForbidden, targetOffline, roomNotFound, roomSendClosed } from './messages.mjs'

// 房间在线态（回执 <online>/<count>）：count=房间成员总数，online=成员中当前在线者（成员 sid ∩ 在线 sid）。
// 在线判定与 list 同口径（onlineAliases）。注：按房间 members SET 的事实计数，**不保证含发送者**——发往未加入的
// 房间（#room 不校验成员资格）、或项目室自动加入（fire-and-forget）尚未落地时，发送者可能不计入；非 bug。
async function roomPresence(rs, rid) {
  const members = await rs.members(rid)
  const onlineSids = new Set((await onlineAliases()).map((o) => o.sid))
  return { online: members.filter((s) => onlineSids.has(s)).length, count: members.length }
}

// 寻址前缀消歧（§2.1，裁决 P2）：to="@别名" 私信 / to="#房间名" 聊天室 / to="broadcast" 项目室。
// B2：广播=项目室 __project__ 的便捷别名——`to="broadcast"` 等价于发 `#__project__` 房间（全员自动加入）。
// 无隐式回退、无静默错投。`@` 前缀可选（裸别名兼容现有 send 接口/测试，handler 的 zod 别名正则不含 #/@）。
//
// H2（self-skip sid 化，§17）：消息除 `from`=发送者别名（展示快照）外，携带 `from_sid`=发送者 sid。
// 投递自跳过（pump/collectUnread）按 `from_sid` 比较——sid 是会话稳定身份、永不复用，故别名被回收复用后
// 新会话不会把旧同名别名的室消息误判成「自己发的」而跳过/越过（→丢失）。`from`（别名）只作展示，self-skip 不再用它。
export async function sendMessage({ from, fromSid = null, to, body, reply_to = null, expects_reply = false, wake } = {}) {
  if (!from) throw new Error(missingFromSend())
  if (!to) throw new Error(missingToSend())
  assertAlias(from)
  const text = body ?? ''
  const max = messageMaxChars() // 0=不限（默认信任）
  if (max > 0 && text.length > max) throw new Error(messageTooLong({ len: text.length, max }))
  // from_sid=发送者 sid（self-skip 稳定身份）；缺失（理论上新代码不产生）→ 省略字段，self-skip 退化为不跳过（宁可重投不漏投）。
  const row = { id: ulid(), ts: new Date().toISOString(), from, to, body: text, reply_to }
  if (fromSid) row.from_sid = fromSid
  if (expects_reply) row.expects_reply = true // 仅线程化标记（回执/reply_to 显示）——end-turn 模型下无等待机械（§8.1）
  // wake 默认「按目标分」（§8 唤醒轴）：私信=定向单收件人→默认唤醒（wake:true，立刻送达、无惊群之虞）；
  // 广播/房间=多收件人→默认不唤醒（wake:false，惊群守卫）。显式传入的 wake（含 false）永远优先于按目标默认。
  const directed = to !== 'broadcast' && !to.startsWith('#') // p2p 私信（其余=广播/房间）
  const effWake = wake == null ? directed : !!wake
  if (effWake) row.wake = true // 请求级：标记该消息应唤醒 idle 接收方（channel 投一切 wake:true）
  let base
  if (to === 'broadcast') {
    // 广播=项目室 __project__（B2）：限频按发往项目室判定（沿用 BROADCAST_MIN_INTERVAL）。项目室不可 closed，无需 closed 守卫。
    const rs = getRoomStore()
    const min = broadcastMinInterval()
    if (min > 0) {
      const wait = broadcastWaitSeconds(await rs.list(PROJECT_RID), from, Date.now(), min)
      if (wait > 0) throw new Error(broadcastTooFrequent({ wait, min }))
    }
    await rs.post(PROJECT_RID, row); base = sentBroadcast({ from, id: shortRef(row.id), ...(await roomPresence(rs, PROJECT_RID)) })
  } else if (to.startsWith('#')) {
    // 聊天室（§2.1）：#<rid> 发室消息。房间须存在；closed 拒发（§5）。
    const rid = assertRid(to.slice(1))
    const rs = getRoomStore()
    if (!(await rs.exists(rid))) throw new Error(roomNotFound(rid))
    if (await isRoomClosed(rid)) throw new Error(roomSendClosed(rid))
    await rs.post(rid, row); base = sentRoom({ from, rid, id: shortRef(row.id), ...(await roomPresence(rs, rid)) })
  } else {
    // p2p：to 是身份（同伴别名或会话 sid，可选 @ 前缀，§2.1）→ 解析成 {sid, alias}。
    const ident = await resolveIdentity(to)
    if (!ident) throw new Error(targetOffline(to)) // 既非活别名也非已知 sid
    const toAlias = ident.alias, toSid = ident.sid
    // 自发自收禁止：按 sid 比（稳定身份）；缺 fromSid 时回退比 alias。
    if ((fromSid && toSid === fromSid) || toAlias === from) throw new Error(sendSelfForbidden())
    // 在线门（在线发现按 alias 集判，解析出的展示名）。离线 = 软回执（用户裁定）：解析到了同伴但其离线 →
    // **不投递**（信箱按 sid 存、死会话 sid 永不回收 → 投了即死信），返回明确「未投递」回执而非抛错。
    if (!(await onlineAliases()).some((o) => o.alias === toAlias)) {
      diag(`send-skip-offline ${from}→${toAlias} (offline)`)
      return sentP2pOffline({ from, to: toAlias })
    }
    // 信箱按 sid keyed（§2.1）：投递到 inbox:<toSid>。row.to 存解析出的别名（展示一致：query/投递渲染 from→to 用别名而非原始 sid/@输入）。
    row.to = toAlias
    await getMessageStore().post({ kind: 'inbox', sid: toSid, box: 'new' }, row); base = sentP2p({ from, to: toAlias, id: shortRef(row.id), expects_reply })
  }
  diag(`send id=${row.id} ${from}→${to} len=${text.length}${expects_reply ? ' expects_reply=1' : ''}${reply_to ? ` reply_to=${reply_to}` : ''}`)
  // §8.1 reply 消解：expects_reply 仅线程化，无等待武装。回复作为普通消息按其 wake 经 channel/钩子自然到达；
  // agent 发完即结束回合（已交还用户、不死锁），代价是放弃「等不到主动告知超时」（已接受降级，§8.1）。
  return base
}
