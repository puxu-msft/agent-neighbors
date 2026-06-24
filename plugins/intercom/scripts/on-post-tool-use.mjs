import { aliasForSession } from '../lib/identity.mjs'
import { collectPending, formatMessages } from '../lib/deliver.mjs'
import { readStdin } from '../lib/stdin.mjs'
import { assertBackendOrExit } from '../lib/backend-guard.mjs'

// 主体全程 try/catch 兜底 exit 0（四投递钩子统一健壮性契约）：钩子是后台投递机制，任何内部错误的正确降级是
// 「优雅退出 + 漏投（下次活动钩子必补、不丢）」，绝非崩 exit 1 + stderr 噪声。catch 记一行 stderr 保留可观测性
// （stderr 不进上下文、不影响会话），再 exit 0。注：ensure-deps.mjs 不在此契约内（其非零退出是有意语义）。
try {
  const input = JSON.parse((await readStdin()) || '{}')
  const sid = input.session_id
  if (!sid) process.exit(0)
  await assertBackendOrExit('on-post-tool-use') // 配 redis 但不可达 → 优雅退出，不阻塞会话
  const alias = await aliasForSession(sid)
  if (!alias) process.exit(0)
  // 不在此打 beat：合并后 chat server（含推送泵）的 startBeatLoop 是**唯一存活源**，
  // online/ONLINE 据此诚实反映「合并 server 活着＝能收 wake:true 推送」。若此处按工具活动续命，
  // 会在「server 死、CC 仍在跑别的工具」时把会话假续成 ONLINE（实则收不到推送）——正是合并要消除的不诚实。

  // 投递游标统一：钩子（hook 轨）投本会话**一切待告知**（两类 wake——含 channel 漏投的 wake:true 由 hook 兜底）。
  // channel 与 hook 共享 scanPending，房间用单游标（advanceWatermark 原子前进）；lock 等待已收口为 lock(wait)
  // 同步 handler（§8.2），reply 已消解为线程化标记（§8.1）——本钩子不再注入 lock-progress / reply-timeout / re-arm。
  const { messages, commit } = await collectPending(sid)
  if (messages.length === 0) process.exit(0)
  const delivered = await commit() // claim-then-collect：CAS 认领，返回抢到的（另一面并发抢走的不在内）
  if (delivered.length === 0) process.exit(0) // 全被 channel 并发认领 → 无可投
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: formatMessages(delivered) } }))
  process.exit(0) // 显式收尾：redis 后端的开放 socket 吊住事件循环，须主动退出
} catch (e) {
  process.stderr.write(`[intercom on-post-tool-use] ${e?.message ?? e}\n`)
  process.exit(0)
}
