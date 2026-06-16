import { aliasForSession } from './lib/identity.mjs'
import { collectUnread, formatMessages } from './lib/deliver.mjs'
import { readStdin } from './lib/stdin.mjs'
import { idleWatchEnabled, idleWakeMode } from './lib/config.mjs'
import { watcherLive, shouldNudge } from './lib/watch.mjs'
import { beat } from './lib/heartbeat.mjs'
import { channelMode } from './lib/channelmark.mjs'
import { channelPushed } from './lib/chancursor.mjs'
import { drainResolved } from './lib/waits.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)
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
  // 区分 lock-free（有 resource）与 reply 超时（有 reqId、无 resource）。
  const locks = resolved.filter((r) => r.resource)
  const replies = resolved.filter((r) => !r.resource && r.reqId)
  if (locks.length > 0) {
    const lines = locks.map((r) => `• ${r.resource}（${r.outcome === 'timeout' ? '等待超时' : '可能已释放'}）`).join('\n')
    ctx += (ctx ? '\n\n' : '') +
      `🔓 你在等的区段锁有进展：\n${lines}\n⚠️ 被唤醒只表示“可以再试”、你**仍未持有**——必须再次 lock(op="acquire", resource=..., from=你的别名)，仅当返回 ✅ 才可进入该区段。`
  }
  if (replies.length > 0) {
    ctx += (ctx ? '\n\n' : '') +
      `⏳ 你在等的应答已超时，暂无回应——自行决定重问 / 继续 / 放弃。`
  }
}
if (needArm) {
  const root = (process.env.CLAUDE_PLUGIN_ROOT ?? '').replace(/\/+$/, '')
  ctx += (ctx ? '\n\n' : '') +
    `【watcher 未武装】若希望你 idle 时也能被邻居消息唤醒，请以 run_in_background 运行  node "${root}/scripts/watcher-run.mjs" ${sid} ${alias}`
}
if (!ctx) process.exit(0)
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: ctx } }))
