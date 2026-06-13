import { broadcastDir } from './lib/paths.mjs'
import { maxId } from './lib/store.mjs'
import { writeCursor } from './lib/cursor.mjs'
import { generateAlias, writeSelf, readSelf } from './lib/identity.mjs'
import { onlineAliases } from './lib/sessions.mjs'
import { readStdin } from './lib/stdin.mjs'
import { gc } from './lib/gc.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)

let alias = readSelf(sid)?.alias
if (!alias) {
  // 首次：仅写 .self（使本会话可被发现/可达，自建 .self/）。
  alias = generateAlias(onlineAliases().map((o) => o.alias))
  writeSelf(sid, alias)
  // 仅当已有广播需防"加入即被历史淹没"时才建游标；空项目不建。
  const maxB = maxId(broadcastDir())
  if (maxB !== null) writeCursor(sid, { broadcast: maxB })
}
// resume：保留既有别名/游标，无需创建任何东西。

try { gc() } catch {}

const ctx = `你是邻居 **${alias}**（同项目跨会话消息）。可用 MCP 工具：` +
  `\`neighbors_list\` 查看在线邻居及其当前任务；` +
  `\`neighbors_send\` 发送消息（\`to\` 填 "broadcast" 或某邻居别名，\`from\` 必须填 "${alias}"）；` +
  `\`neighbors_status\` 更新你正在做什么。收到的邻居消息会在你工作过程中自动注入。` +
  `注意：仅在消息确实需要你行动或回应时才回复；无需处理的消息不要回信，以免无意义往返。`

process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx } }))
