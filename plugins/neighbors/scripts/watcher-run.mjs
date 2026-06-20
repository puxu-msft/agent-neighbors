// watcher 入口：由会话以 Bash(run_in_background) 武装；退出 → harness task-notification 唤醒会话。
// 模式：
//   <sid> <alias>                                            → ambient 未读（idle 唤醒，单例 + re-arm）
//   <sid> <alias> --lock-free <resource>                     → transient：等锁释放（一次性，不 re-arm）
//   <sid> <alias> --reply-to <reqId> [--responder <alias>]   → transient：等应答（一次性，不 re-arm）
import { aliasForSession } from '../lib/identity.mjs'
import { idleWatchTimeout, lockWaitTimeout, requestDefaultTimeout, heartbeatTtl } from '../lib/config.mjs'
import { runWatcher, runCondition, claimWatchPid, clearWatchPid } from '../lib/watch.mjs'
import { beat, aliveState } from '../lib/heartbeat.mjs'
import { inboxNew, inboxCur, locksDir } from '../lib/paths.mjs'
import { hasReply, maxInboxId, hasFromAfter, collectUnread, formatMessages } from '../lib/deliver.mjs'
import { listMessages, shortRef } from '../lib/store.mjs'
import { lockFree, lockHeldByMe } from '../lib/locks.mjs'
import { lockFreeNextStep, lockHandedToYou, replyNextStep, replyPreviewHead, unreadPreviewHead, watcherAlreadyLive, ambientRearmIntro, ambientRearmCmd } from '../lib/messages.mjs'
import { assertBackendOrExit } from '../lib/backend-guard.mjs'

const argv = process.argv.slice(2)
const sid = argv[0]
const usage = () => { console.error('usage: watcher-run.mjs <sid> <alias> [--lock-free <res> | --reply-to <id> [--responder <alias>]]'); process.exit(2) }
if (!sid) usage()
await assertBackendOrExit('watcher-run') // guard 须在任何端口调用前：否则 alias 缺省时下行 aliasForSession（走 KV 端口）的 redis 连接会在 guard 前冒泡崩溃/hang
const alias = argv[1] || await aliasForSession(sid)
if (!alias) usage()
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
const lockRes = flag('--lock-free')
const lockNs = flag('--lock-ns') || 'path' // 锁命名空间（缺省 path，兼容旧武装命令）
const replyTo = flag('--reply-to')
const responder = flag('--responder')
const root = (process.env.CLAUDE_PLUGIN_ROOT ?? '').replace(/\/+$/, '')
const stamp = () => new Date().toISOString()
const tickMs = Math.max(1000, Math.floor((heartbeatTtl() * 1000) / 4)) // transient tick：复查谓词 + 打拍 + 早退
// 全模式优雅信号处理：收到终止信号即清理并 exit 0（干净退出 + ambient pidfile 回收）。
// 注：这并**不能**把会话拆除时的终态卡片变成 completed——harness 给已跟踪任务的标签按"谁停止任务"
// 分类，拆除时由 harness 自己停止 → 一律 killed，叶子 exit 0 对其不可见（exp/exit-class 实验已证；
// 故试图 killed→completed 的 A 方案/on-session-end 钩子已移除）。
// 仅 ambient 模式清自己的 pidfile——transient（--reply-to/--lock-free）与 ambient 共用同一 sid 的
// pidfile，若 transient 在此误清会抹掉仍存活的 ambient 的 pidfile（独立审计实测复现的 bug）。
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { if (!lockRes && !replyTo) { try { clearWatchPid(sid) } catch { /* noop */ } } process.exit(0) })

// ── transient：等锁释放或交接给我（一次性）──
if (lockRes) {
  const { why } = await runCondition(sid, {
    watchDirs: [locksDir()],
    predicate: async () => { try { return (await lockFree(lockNs, lockRes)) || (await lockHeldByMe(lockNs, lockRes, alias)) } catch { return true } },
    timeoutMs: lockWaitTimeout() * 1000, tickMs,
    onTick: async () => { await beat(sid, 'waiting'); return null }, // 持有者死 → lockFree 真 → predicate 命中（无需单列 holder-gone）
    whyPreexisting: 'lock-maybe-free', whyMet: 'lock-maybe-free',
  })
  // 命中后区分：锁已交接给我（已持有，直接进）vs 锁释放/超时（仍需重抢）。
  const handed = why !== 'timeout' && await lockHeldByMe(lockNs, lockRes, alias).catch(() => false)
  console.log(`NEIGHBORS_WATCH_FIRE cond=lock-free res=${lockRes} why=${handed ? 'handed' : why} at=${stamp()}`)
  console.log(handed ? lockHandedToYou({ resource: lockRes, ns: lockNs }) : lockFreeNextStep({ why, resource: lockRes, ns: lockNs, alias }))
  process.exit(0)
}

// ── transient：等应答（一次性）──
if (replyTo) {
  const sinceId = await maxInboxId(sid) // 基线：放宽匹配只认基线之后的新消息（信箱按本会话 sid，§2.1）
  const { why } = await runCondition(sid, {
    watchDirs: [inboxNew(alias), inboxCur(alias)],
    // 精确 reply_to 匹配，或（已知应答方时）对端发来任何新消息——容错未线程化的应答
    predicate: async () => (await hasReply(sid, replyTo)) || (responder ? await hasFromAfter(sid, responder, sinceId) : false),
    timeoutMs: requestDefaultTimeout() * 1000, tickMs,
    onTick: async () => { await beat(sid, 'waiting'); return responder && (await aliveState(responder)) === 'DEAD' ? 'responder-gone' : null },
    whyPreexisting: 'reply-arrived', whyMet: 'reply-arrived',
  })
  console.log(`NEIGHBORS_WATCH_FIRE cond=reply reqId=${replyTo} why=${why} at=${stamp()}`)
  if (why === 'reply-arrived') {
    try {
      const r = [...listMessages(inboxNew(alias)), ...listMessages(inboxCur(alias))].filter((m) => m && m.reply_to && shortRef(m.reply_to) === shortRef(replyTo))
      if (r.length) console.log(`${replyPreviewHead()}\n${r.map((m) => `${m.from}: ${m.body}`).join('\n')}`)
    } catch { /* noop */ }
  }
  console.log(replyNextStep(why))
  process.exit(0)
}

// ── ambient：未读（idle 唤醒，单例 + re-arm）──
if (!claimWatchPid(sid)) { console.log(watcherAlreadyLive()); process.exit(0) }
const cleanup = () => clearWatchPid(sid)
const { why } = await runWatcher(sid, alias, { timeoutMs: idleWatchTimeout() * 1000 })
cleanup()
// orphan-guard 触发：父会话已离线，无人可唤醒——静默自终止回收，不输出 re-arm 引导。
if (why === 'session-gone') process.exit(0)
console.log(`NEIGHBORS_WATCH_FIRE why=${why} at=${stamp()}`)
if (why !== 'timeout') {
  try {
    const { messages } = await collectUnread(sid, alias) // 仅 peek，不 commit：让唤醒输出自描述（是谁/说了什么）；正式投递+提交仍由下个动作的 PostToolUse 完成
    if (messages.length) console.log(`${unreadPreviewHead(messages.length)}\n${formatMessages(messages)}`)
  } catch { /* noop */ }
}
console.log(ambientRearmIntro())
console.log(ambientRearmCmd({ root, sid, alias }))
process.exit(0)
