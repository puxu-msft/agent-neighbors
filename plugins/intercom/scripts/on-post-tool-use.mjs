import { aliasForSession } from '../lib/identity.mjs'
import { collectUnread, formatMessages } from '../lib/deliver.mjs'
import { readStdin } from '../lib/stdin.mjs'
import { assertBackendOrExit } from '../lib/backend-guard.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)
await assertBackendOrExit('on-post-tool-use') // 配 redis 但不可达 → 优雅退出，不阻塞会话
const alias = await aliasForSession(sid)
if (!alias) process.exit(0)
// 不在此打 beat：合并后 chat server（含推送泵）的 startBeatLoop 是**唯一存活源**，
// online/ENGAGED 据此诚实反映「合并 server 活着＝能收 wake:true 推送」。若此处按工具活动续命，
// 会在「server 死、CC 仍在跑别的工具」时把会话假续成 ENGAGED（实则收不到推送）——正是合并要消除的不诚实。

// channel-centric：钩子投**一切 wake:false**（collectUnread 已按 wake 分轨过滤）；channel 投 wake:true。
// 二者按 wake 轴互斥、零重叠 → 无去重层。lock 等待已收口为 lock(wait) 同步 handler（§8.2），
// reply 已消解为线程化标记（§8.1）——本钩子不再注入 lock-progress / reply-timeout / re-arm。
const { messages, commit } = await collectUnread(sid, alias)
if (messages.length === 0) process.exit(0)
await commit() // 推进 hook 水位 + claim wake:false 私信
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: formatMessages(messages) } }))
process.exit(0) // 显式收尾：redis 后端的开放 socket 吊住事件循环，须主动退出
