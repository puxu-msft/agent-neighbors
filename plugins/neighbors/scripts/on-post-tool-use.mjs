import { aliasForSession } from '../lib/identity.mjs'
import { collectUnread, formatMessages } from '../lib/deliver.mjs'
import { readStdin } from '../lib/stdin.mjs'
import { idleWatchEnabled, idleWakeMode } from '../lib/config.mjs'
import { watcherLive, shouldNudge } from '../lib/watch.mjs'
import { beat } from '../lib/heartbeat.mjs'
import { channelMode } from '../lib/channelmark.mjs'
import { channelPushed } from '../lib/chancursor.mjs'
import { drainResolved } from '../lib/waits.mjs'
import { lockProgressLine, lockProgressInjection, lockHandedToYou, replyTimeoutInjection, watcherNotArmedHint } from '../lib/messages.mjs'
import { assertBackendOrExit } from '../lib/backend-guard.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)
await assertBackendOrExit('on-post-tool-use') // 配 redis 但不可达 → 优雅退出，不阻塞会话
const alias = await aliasForSession(sid)
if (!alias) process.exit(0)
await beat(sid, 'active') // 活动期心跳：每次工具调用刷新存活（近免费）

const { messages, commit } = await collectUnread(sid, alias)
// 内容去重（仅 EXPLICIT channel 模式，env-agnostic 读标记）：channel 已推送的消息不再经钩子重复注入，
// 但仍 commit（推进读状态，否则已推消息会堆积）。display = 积压 + 尚未推送（仍须钩子显示）。
// auto/无标记 → channelMode!=='channel' → display=全部（Step-1 行为，绝不抑制）。
const dedup = channelMode(sid) === 'channel'
const pushedFlags = dedup ? await Promise.all(messages.map((m) => channelPushed(sid, m))) : []
const display = dedup ? messages.filter((_, i) => !pushedFlags[i]) : messages
// lock-free 唤醒呈现：idle-rewake settle 时写的 .resolved 标记（区段释放/等待超时）。读后删，仅注入一次。
const resolved = await drainResolved(sid)
// 仅旧版 agent 模式：watcher 已死且启用时，活动期顺带提醒 re-arm（节流，避免刷屏）。
// hook 模式（默认）由 idle-rewake.mjs 的 asyncRewake 自动武装，无需 agent 介入。
let needArm = false
if (idleWakeMode() === 'agent' && idleWatchEnabled() && !watcherLive(sid)) needArm = shouldNudge(sid)
// 有未读就必须 commit（含 channel 已推送的，否则它们永远 unread 堆积）；显示与否另算。
if (messages.length > 0) await commit()
if (display.length === 0 && !needArm && resolved.length === 0) process.exit(0)

let ctx = ''
if (display.length > 0) ctx = formatMessages(display)
if (resolved.length > 0) {
  // 按 outcome 分流（**不按 r.resource 存在性**——handed 也有 resource）：
  //   handed → 锁已交接给我（已持有，直接进，绝不"去重抢"）；maybe-free/timeout → 仍需重抢；reply → 应答超时。
  const handed = resolved.filter((r) => r.resource && r.outcome === 'handed')
  const freed = resolved.filter((r) => r.resource && r.outcome !== 'handed')
  const replies = resolved.filter((r) => !r.resource && r.reqId)
  if (freed.length > 0) {
    const lines = freed.map((r) => lockProgressLine({ resource: r.resource, ns: r.ns, outcome: r.outcome }))
    ctx += (ctx ? '\n\n' : '') + lockProgressInjection(lines)
  }
  if (handed.length > 0) {
    ctx += (ctx ? '\n\n' : '') + handed.map((r) => lockHandedToYou({ resource: r.resource, ns: r.ns })).join('\n')
  }
  if (replies.length > 0) {
    ctx += (ctx ? '\n\n' : '') + replyTimeoutInjection()
  }
}
if (needArm) {
  const root = (process.env.CLAUDE_PLUGIN_ROOT ?? '').replace(/\/+$/, '')
  ctx += (ctx ? '\n\n' : '') + watcherNotArmedHint({ root, sid, alias })
}
if (!ctx) process.exit(0)
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: ctx } }))
process.exit(0) // 显式收尾：redis 后端的开放 socket 吊住事件循环，须主动退出（FS 后端无此句柄、自然退出）
