import { broadcastDir } from './lib/paths.mjs'
import { maxId } from './lib/store.mjs'
import { writeCursor } from './lib/cursor.mjs'
import { generateAlias, writeSelf, readSelf } from './lib/identity.mjs'
import { onlineAliases } from './lib/sessions.mjs'
import { readStdin } from './lib/stdin.mjs'
import { gc } from './lib/gc.mjs'
import { nowStamp } from './lib/timefmt.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)

let alias = readSelf(sid)?.alias
if (!alias) {
  alias = generateAlias(onlineAliases().map((o) => o.alias))
  const maxB = maxId(broadcastDir())
  if (maxB !== null) writeCursor(sid, { broadcast: maxB })
}
writeSelf(sid, alias) // 总是写：首启登记 + resume 刷新 mtime（仍只触及 .self，足迹不变）

try { gc(Date.now(), sid) } catch {}

const ctx = `你是邻居 **${alias}**（同项目跨会话消息）。可用 MCP 工具：` +
  `\`list\` 查看在线邻居及其当前任务；` +
  `\`send\` 发送消息（\`to\` 填 "broadcast" 或某邻居别名，\`from\` 必须填 "${alias}"）；` +
  `\`status\` 更新你正在做什么——任务转向、完成、交接或下线时请诚实改它，别给邻居留过时的"进行中"。收到的邻居消息会在你工作过程中自动注入。` +
  `注意：仅在消息确实需要你行动或回应时才回复；无需处理的消息不要回信，以免无意义往返。` +
  `（会话启动时间 ${nowStamp(Date.now())}；list/read 与收到的消息均标注相对+绝对时间，并附"当前时间"锚点，可据此判断新旧。）`

process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx } }))
