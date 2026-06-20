// send-core：消息发送的单一实现，供 chat 的 send 工具与 channel 的 reply 工具共用。
// 仅依赖 common/lib（node:-only + 本目录模块），install-by-copy 安全。
import { assertAlias } from './paths.mjs'
import { getMessageStore } from './storage/index.mjs'
import { onlineAliases } from './sessions.mjs'
import { sidForAlias } from './alias-claim.mjs'
import { messageMaxChars } from './config.mjs'
import { broadcastMinInterval } from './config.mjs'
import { broadcastWaitSeconds } from './ratelimit.mjs'
import { maxInboxId } from './deliver.mjs'
import { shortRef } from './store.mjs'
import { sessionId, armReplyWait } from './waits.mjs'
import { ulid } from './ulid.mjs'
import { diag } from './diag.mjs'
import { sentBroadcast, sentP2p, replyWaitsHook, replyWaitsAgent, missingFromSend, missingToSend, messageTooLong, broadcastTooFrequent, sendSelfForbidden, targetOffline } from './messages.mjs'

export async function sendMessage({ from, to, body, reply_to = null, expects_reply = false, wake = false }) {
  if (!from) throw new Error(missingFromSend())
  if (!to) throw new Error(missingToSend())
  assertAlias(from)
  const text = body ?? ''
  const max = messageMaxChars() // 0=不限（默认信任）
  if (max > 0 && text.length > max) throw new Error(messageTooLong({ len: text.length, max }))
  const row = { id: ulid(), ts: new Date().toISOString(), from, to, body: text, reply_to }
  if (expects_reply) row.expects_reply = true
  if (wake) row.wake = true // 请求级：标记该广播应唤醒 idle 接收方（私信本就唤醒，此标记主要用于广播）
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
  if (!expects_reply) return base
  // hook 模式（默认）：写 reply .waits 记录，应答到达（走 inbox 必唤醒）或超时由 idle-rewake 复合谓词自动唤醒——无 Bash 悬空引用。
  const sinceId = to !== 'broadcast' ? await maxInboxId(sessionId()) : undefined
  const arm = await armReplyWait(sessionId(), { id: `reply-${row.id}`, reqId: row.id, responder: to !== 'broadcast' ? to : undefined, sinceId })
  if (arm.armed) return `${base}\n${replyWaitsHook()}`
  // 回退（agent 模式 / sid 不可得 / 超 cap）：保留 watcher-run 指令。
  const resp = to !== 'broadcast' ? ` --responder ${to}` : ''
  return `${base}\n${replyWaitsAgent({ id: row.id, resp })}`
}
