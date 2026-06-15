import { aliasForSession } from './lib/identity.mjs'
import { collectUnread, formatMessages } from './lib/deliver.mjs'
import { readStdin } from './lib/stdin.mjs'
import { idleWatchEnabled, idleWakeMode } from './lib/config.mjs'
import { watcherLive, shouldNudge } from './lib/watch.mjs'
import { beat } from './lib/heartbeat.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)
const alias = aliasForSession(sid)
if (!alias) process.exit(0)
beat(sid, 'active') // 活动期心跳：每次工具调用刷新存活（近免费）

const { messages, commit } = collectUnread(sid, alias)
// 仅旧版 agent 模式：watcher 已死且启用时，活动期顺带提醒 re-arm（节流，避免刷屏）。
// hook 模式（默认）由 idle-rewake.mjs 的 asyncRewake 自动武装，无需 agent 介入。
let needArm = false
if (idleWakeMode() === 'agent' && idleWatchEnabled() && !watcherLive(sid)) needArm = shouldNudge(sid)
if (messages.length === 0 && !needArm) process.exit(0)

let ctx = ''
if (messages.length > 0) { commit(); ctx = formatMessages(messages) }
if (needArm) {
  const root = (process.env.CLAUDE_PLUGIN_ROOT ?? '').replace(/\/+$/, '')
  ctx += (ctx ? '\n\n' : '') +
    `【watcher 未武装】若希望你 idle 时也能被邻居消息唤醒，请以 run_in_background 运行  node "${root}/scripts/watcher-run.mjs" ${sid} ${alias}`
}
if (!ctx) process.exit(0)
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: ctx } }))
