import { aliasForSession } from '../lib/identity.mjs'
import { collectPending, formatMessages } from '../lib/deliver.mjs'
import { continuationCap } from '../lib/config.mjs'
import { readChain, bumpChain, resetChain } from '../lib/contchain.mjs'
import { readStdin } from '../lib/stdin.mjs'
import { assertBackendOrExit } from '../lib/backend-guard.mjs'

// 主体全程 try/catch 兜底 exit 0（四投递钩子统一健壮性契约，见 on-post-tool-use 注释）：正常路径照常输出
// decision:block 续跑 + exit 0；任何内部错误 → stderr 记一行 + exit 0（不崩、不破坏续跑机制）。
try {
  const input = JSON.parse((await readStdin()) || '{}')
  const sid = input.session_id
  if (!sid) process.exit(0)
  await assertBackendOrExit('on-stop') // 配 redis 但不可达 → 优雅退出，不阻塞会话
  const alias = await aliasForSession(sid)
  if (!alias) process.exit(0)

  // 投递游标统一：钩子（hook 轨）投本会话**一切待告知**（两类 wake，含 channel 漏投的 wake:true 兜底）。
  // channel 与 hook 共享 scanPending、房间单游标；claim-then-emit + 原子 CAS 认领 → 跨进程**绝不重复**
  // （at-most-once：抢到才投、reject 即丢；reject 罕见≈断连，§8 决策选「绝不重」优于「绝不丢」）。
  const { messages, commit } = await collectPending(sid)
  // 无未读待投递 → 重置续跑链、放行（无已投递消息，无需 commit）。
  if (messages.length === 0) {
    await resetChain(sid)
    process.exit(0)
  }

  // 续跑上限（默认 0=不限）：达上限则不投递、不 block，留未读待下次活动投递（不丢），重置链并停下交还用户。
  const cap = continuationCap()
  if (cap > 0 && await readChain(sid) >= cap) {
    await resetChain(sid)
    process.exit(0)
  }

  const delivered = await commit() // claim-then-collect：CAS 认领，返回抢到的；推迟（上限/空）路径不调 commit → 不认领、不丢
  if (delivered.length === 0) { // 全被 channel 并发认领 → 无可 block 的新内容
    await resetChain(sid)
    process.exit(0)
  }
  const reason = `${formatMessages(delivered)}\n` +
    '以上同伴消息需要你关注；若确实需要行动或回应则处理，若无需回应则可直接结束，不要为了回复而回复。'
  // **先 emit（投递这步是 load-bearing），再 bump 续跑计数**：commit 已认领（claim-then-emit），若把 bumpChain 这个
  // 网络写放在 emit 之前、它一旦 reject 就会跳到 catch、exit 0 而**不投出已认领的批次 → 永久丢**（at-most-once 下这是
  // 比 pushOne reject 更常见的丢失面）。故顺序须 commit→emit→bumpChain，且 bumpChain best-effort（计数器掉一次 ≈ 续跑上限
  // 偶尔多放一轮，无害；绝不让它吞掉已投出的 block）。
  process.stdout.write(JSON.stringify({ decision: 'block', reason }))
  await bumpChain(sid).catch(() => {})
  process.exit(0) // 显式收尾：redis 后端的开放 socket 吊住事件循环，须主动退出（FS 后端无此句柄、自然退出）
} catch (e) {
  process.stderr.write(`[intercom on-stop] ${e?.message ?? e}\n`)
  process.exit(0)
}
