import { aliasForSession } from '../lib/identity.mjs'
import { collectUnread, formatMessages } from '../lib/deliver.mjs'
import { readStdin } from '../lib/stdin.mjs'
import { assertBackendOrExit } from '../lib/backend-guard.mjs'

// UserPromptSubmit = 第三个 wake:false 投递点（§9，前两个为 PostToolUse/Stop；SessionStart 只注入 persona、不走
// collectUnread）：用户提交 prompt → 喂模型**前**投一次积压的 wake:false
// 邻居消息，让模型在生成回答**前**就知情。补「人类驱动 + 纯文本回答轮」缺口——该轮无工具调用 → PostToolUse
// 不触发，否则只有 Stop 在回答**之后**续跑补投（用户先看到不知情的回答）。对纯 agent-to-agent（无人敲 prompt）
// 场景此钩子永不触发、零收益、零代价。
//
// 投递语义与 on-post-tool-use 完全同构（复用 collectUnread/commit：只投 wake:false、self-skip 按 sid、房间
// hook 水位单调推进、私信 claim(expectWake=false)、幂等）；与本 turn 后续 PostToolUse 共享同一组单调门、天然
// 去重；并发面与 PostToolUse 同构且良性（单调 max + GC 硬上限，见 deliver.mjs commit 注释 / §7）。
// **不 beat**（存活源已收口到 chat MCP server 周期 beat，§10）、**不碰续跑链**（contchain 是 Stop 私有单写者）。
//
// ⚠️ 相位特有铁律 I7：UserPromptSubmit 的 **exit 2（或 exit 0 + decision:block）会抹掉用户刚提交的 prompt**
//    （CC 平台语义：exit 2=阻塞错误抹 prompt；exit 1 等其它非零码非阻塞、prompt 仍处理，但会显示一条 hook-error
//    并占默认 30s timeout）。故**全程 try/catch 兜底 exit 0**：既杜绝 exit 2 抹 prompt、也免非零码的 hook-error
//    噪声；宁可漏投（下次活动钩子必补、绝不丢）也绝不吞/扰用户输入。这是它区别于其它三钩子（不在用户输入路径上、
//    失败仅漏投）的相位特有收口，hook-user-prompt-submit.test 的「非法输入不抹 prompt」用例守护它。
try {
  const input = JSON.parse((await readStdin()) || '{}')
  const sid = input.session_id
  if (!sid) process.exit(0)
  await assertBackendOrExit('on-user-prompt-submit') // I8：配 redis 但不可达 → 优雅 exit 0，绝不阻塞用户提交（默认 30s timeout 内）
  const alias = await aliasForSession(sid)
  if (!alias) process.exit(0)

  // channel-centric：钩子投一切 wake:false（collectUnread 已按 wake 分轨过滤），channel 投 wake:true。
  const { messages, commit } = await collectUnread(sid, alias)
  if (messages.length === 0) process.exit(0) // I6：空批静默，不注入空 additionalContext
  await commit() // 推进各房间 hook 水位 + claim wake:false 私信（与 PostToolUse 同一组单调门）
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: formatMessages(messages) } }))
  process.exit(0) // 显式收尾：redis 后端的开放 socket 吊住事件循环，须主动退出
} catch (e) {
  process.stderr.write(`[intercom on-user-prompt-submit] ${e?.message ?? e}\n`)
  process.exit(0) // I7 铁律：任何内部错误绝不非零退出（会抹用户 prompt），宁可漏投；stderr 记一行保留可观测性
}
