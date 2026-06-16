// send-core：消息发送的单一实现，供 chat 的 send 工具与 channel 的 reply 工具共用。
// 仅依赖 common/lib（node:-only + 本目录模块），install-by-copy 安全。
import { assertAlias } from './paths.mjs'
import { getMessageStore } from './storage/index.mjs'
import { onlineAliases } from './sessions.mjs'
import { messageMaxChars } from './config.mjs'
import { broadcastMinInterval } from './config.mjs'
import { broadcastWaitSeconds } from './ratelimit.mjs'
import { maxInboxId } from './deliver.mjs'
import { shortRef } from './store.mjs'
import { sessionId, armReplyWait } from './waits.mjs'
import { ulid } from './ulid.mjs'
import { diag } from './diag.mjs'

export async function sendMessage({ from, to, body, reply_to = null, expects_reply = false, wake = false }) {
  if (!from) throw new Error('缺少 from：请填入你在 SessionStart 收到的本会话别名。')
  if (!to) throw new Error('缺少 to：填 "broadcast" 或某邻居别名。')
  assertAlias(from)
  const text = body ?? ''
  const max = messageMaxChars() // 0=不限（默认信任）
  if (max > 0 && text.length > max) throw new Error(`消息过长（${text.length}>${max} 字符）；请精简/拆分，或调高 MESSAGE_MAX_CHARS。`)
  const row = { id: ulid(), ts: new Date().toISOString(), from, to, body: text, reply_to }
  if (expects_reply) row.expects_reply = true
  if (wake) row.wake = true // 请求级：标记该广播应唤醒 idle 接收方（私信本就唤醒，此标记主要用于广播）
  let base
  if (to === 'broadcast') {
    const min = broadcastMinInterval()
    if (min > 0) {
      const wait = broadcastWaitSeconds(await getMessageStore().list({ kind: 'broadcast' }), from, Date.now(), min)
      if (wait > 0) throw new Error(`广播过于频繁：请再等约 ${wait}s（已设 ${min}s 最小间隔）；紧急可改用点对点。`)
    }
    await getMessageStore().publish({ kind: 'broadcast' }, row); base = `已发送广播（id=${shortRef(row.id)}）。`
  } else {
    assertAlias(to)
    if (to === from) throw new Error('to 不能是你自己（from）——点对点不能自发自收；自我备忘请用 status 或直接记录。')
    if (!(await onlineAliases()).some((o) => o.alias === to)) throw new Error(`目标邻居 "${to}" 不在线或不存在；先用 list 查看。`)
    await getMessageStore().publish({ kind: 'inbox', alias: to, box: 'new' }, row); base = `已发送给 ${to}（id=${shortRef(row.id)}）。`
  }
  diag(`send id=${row.id} ${from}→${to} len=${text.length}${expects_reply ? ' expects_reply=1' : ''}${reply_to ? ` reply_to=${reply_to}` : ''}`)
  if (!expects_reply) return base
  // hook 模式（默认）：写 reply .waits 记录，应答到达（走 inbox 必唤醒）或超时由 idle-rewake 复合谓词自动唤醒——无 Bash 悬空引用。
  const sinceId = to !== 'broadcast' ? await maxInboxId(from) : undefined
  const arm = await armReplyWait(sessionId(), { id: `reply-${row.id}`, reqId: row.id, responder: to !== 'broadcast' ? to : undefined, sinceId })
  if (arm.armed) return `${base}\n期待回应。结束本回合即可——应答到达（或超时）会自动唤醒你；醒后应答已在信箱，直接读；超时 / 对端下线则自行决定重问或继续。`
  // 回退（agent 模式 / sid 不可得 / 超 cap）：保留 watcher-run 指令。
  const resp = to !== 'broadcast' ? ` --responder ${to}` : ''
  return `${base}\n期待回应。要等应答被唤醒：以 run_in_background 运行你的 watcher-run 命令（含本会话 session_id 与别名）并在末尾追加  --reply-to ${row.id}${resp}  ，然后结束本回合。reply-arrived 唤醒后应答会自动注入、直接读；超时 / 对端下线则自行决定重问或继续。`
}
