import { aliasForSession } from '../lib/identity.mjs'
import { collectUnread, formatMessages } from '../lib/deliver.mjs'
import { continuationCap } from '../lib/config.mjs'
import { readChain, bumpChain, resetChain } from '../lib/contchain.mjs'
import { readStdin } from '../lib/stdin.mjs'
import { channelMode } from '../lib/channelmark.mjs'
import { channelPushed } from '../lib/chancursor.mjs'
import { assertBackendOrExit } from '../lib/backend-guard.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)
await assertBackendOrExit('on-stop') // 配 redis 但不可达 → 优雅退出，不阻塞会话
const alias = await aliasForSession(sid)
if (!alias) process.exit(0)

const { messages, commit } = await collectUnread(sid, alias)
// 内容去重（仅 EXPLICIT channel 模式）：channel 已推送的消息不再经钩子 block/注入，但仍须 commit（推进读状态）。
// display = 积压 + 尚未推送（钩子负责显示并据此 block/续跑）。auto/无标记 → display=全部（Step-1 行为）。
const dedup = channelMode(sid) === 'channel'
const pushedFlags = dedup ? await Promise.all(messages.map((m) => channelPushed(sid, m))) : []
const display = dedup ? messages.filter((_, i) => !pushedFlags[i]) : messages
// 无须钩子显示的未读（全空，或全被 channel 推过）→ 视同"无未读待投递"：
// commit（推进已推消息读状态，防堆积）、重置续跑链、放行（不为 channel 已交付的消息 block/续跑）。
if (display.length === 0) {
  if (messages.length > 0) await commit()
  await resetChain(sid)
  process.exit(0)
}

// 续跑上限（默认 0=不限）：达上限则不投递、不 block，留未读待下次活动投递（不丢），重置链并停下交还用户。
const cap = continuationCap()
if (cap > 0 && await readChain(sid) >= cap) {
  await resetChain(sid)
  process.exit(0)
}

await commit()
await bumpChain(sid)
const reason = `${formatMessages(display)}\n` +
  '以上邻居消息需要你关注；若确实需要行动或回应则处理，若无需回应则可直接结束，不要为了回复而回复。'
process.stdout.write(JSON.stringify({ decision: 'block', reason }))
process.exit(0) // 显式收尾：redis 后端的开放 socket 吊住事件循环，须主动退出（FS 后端无此句柄、自然退出）
