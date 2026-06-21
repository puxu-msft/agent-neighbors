// send-core：消息发送的单一实现，供 chat 的 send 工具与 channel 的 reply 工具共用。
// 仅依赖 common/lib（node:-only + 本目录模块），install-by-copy 安全。
import { assertAlias } from './paths.mjs'
import { getMessageStore } from './storage/index.mjs'
import { onlineAliases } from './sessions.mjs'
import { sidForAlias } from './alias-claim.mjs'
import { messageMaxChars } from './config.mjs'
import { broadcastMinInterval } from './config.mjs'
import { broadcastWaitSeconds } from './ratelimit.mjs'
import { shortRef } from './store.mjs'
import { ulid } from './ulid.mjs'
import { diag } from './diag.mjs'
import { sentBroadcast, sentP2p, missingFromSend, missingToSend, messageTooLong, broadcastTooFrequent, sendSelfForbidden, targetOffline } from './messages.mjs'

export async function sendMessage({ from, to, body, reply_to = null, expects_reply = false, wake = false }) {
  if (!from) throw new Error(missingFromSend())
  if (!to) throw new Error(missingToSend())
  assertAlias(from)
  const text = body ?? ''
  const max = messageMaxChars() // 0=不限（默认信任）
  if (max > 0 && text.length > max) throw new Error(messageTooLong({ len: text.length, max }))
  const row = { id: ulid(), ts: new Date().toISOString(), from, to, body: text, reply_to }
  if (expects_reply) row.expects_reply = true // 仅线程化标记（回执/reply_to 显示）——end-turn 模型下无等待机械（§8.1）
  if (wake) row.wake = true // 请求级：标记该消息应唤醒 idle 接收方（channel 投一切 wake:true）
  let base
  if (to === 'broadcast') {
    const min = broadcastMinInterval()
    if (min > 0) {
      const wait = broadcastWaitSeconds(await getMessageStore().list({ kind: 'broadcast' }), from, Date.now(), min)
      if (wait > 0) throw new Error(broadcastTooFrequent({ wait, min }))
    }
    await getMessageStore().publish({ kind: 'broadcast' }, row); base = sentBroadcast({ from, id: shortRef(row.id) })
  } else {
    assertAlias(to)
    if (to === from) throw new Error(sendSelfForbidden())
    if (!(await onlineAliases()).some((o) => o.alias === to)) throw new Error(targetOffline(to))
    // 信箱按 sid keyed（§2.1）：收件别名 → 当前持有者 sid，投递到 inbox:<sid>。解析不到（未认领/离线）
    // → 维持 targetOffline 行为（上面的在线门通常已挡下，此处守竞态：在线但 claim 记录刚消失）。
    const toSid = await sidForAlias(to)
    if (!toSid) throw new Error(targetOffline(to))
    await getMessageStore().publish({ kind: 'inbox', sid: toSid, box: 'new' }, row); base = sentP2p({ from, to, id: shortRef(row.id), expects_reply })
  }
  diag(`send id=${row.id} ${from}→${to} len=${text.length}${expects_reply ? ' expects_reply=1' : ''}${reply_to ? ` reply_to=${reply_to}` : ''}`)
  // §8.1 reply 消解：expects_reply 仅线程化，无等待武装。回复作为普通消息按其 wake 经 channel/钩子自然到达；
  // agent 发完即结束回合（已交还用户、不死锁），代价是放弃「等不到主动告知超时」（已接受降级，§8.1）。
  return base
}
