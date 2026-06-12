import { aliasForSession } from './lib/identity.mjs'
import { collectUnread, formatMessages } from './lib/deliver.mjs'
import { readStdin } from './lib/stdin.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)
const alias = aliasForSession(sid)
if (!alias) process.exit(0)

const { messages, commit } = collectUnread(sid, alias)
if (messages.length === 0) process.exit(0)
commit()
const reason = `${formatMessages(messages)}\n` +
  '以上邻居消息需要你关注；若确实需要行动或回应则处理，若无需回应则可直接结束，不要为了回复而回复。'
process.stdout.write(JSON.stringify({ decision: 'block', reason }))
