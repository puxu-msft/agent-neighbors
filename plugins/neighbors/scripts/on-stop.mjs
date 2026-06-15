import { aliasForSession } from './lib/identity.mjs'
import { collectUnread, formatMessages } from './lib/deliver.mjs'
import { continuationCap } from './lib/config.mjs'
import { readChain, bumpChain, resetChain } from './lib/contchain.mjs'
import { readStdin } from './lib/stdin.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)
const alias = aliasForSession(sid)
if (!alias) process.exit(0)

const { messages, commit } = collectUnread(sid, alias)
if (messages.length === 0) { resetChain(sid); process.exit(0) } // 平静 → 重置链

// 续跑上限（默认 0=不限）：达上限则不投递、不 block，留未读待下次活动投递（不丢），重置链并停下交还用户。
const cap = continuationCap()
if (cap > 0 && readChain(sid) >= cap) {
  resetChain(sid)
  process.exit(0)
}

commit()
bumpChain(sid)
const reason = `${formatMessages(messages)}\n` +
  '以上邻居消息需要你关注；若确实需要行动或回应则处理，若无需回应则可直接结束，不要为了回复而回复。'
process.stdout.write(JSON.stringify({ decision: 'block', reason }))
