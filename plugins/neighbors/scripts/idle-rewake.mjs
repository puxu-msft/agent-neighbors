// hook 武装的 ambient idle 唤醒路径：由 CC 以 asyncRewake 后台运行（SessionStart 冷启 + Stop 每轮重武装）。
// 阻塞监听本会话未读 + transient lock/reply 等待（.waits），结束时有未读或 wait 满足/超时 → exit 2 唤醒；否则 exit 0。
import { readStdin } from '../lib/stdin.mjs'
import { aliasForSession } from '../lib/identity.mjs'
import { idleWatchEnabled, idleWatchTimeout, idleWakeMode, deliveryMode } from '../lib/config.mjs'
import { runWatcher, claimWatchPid, clearWatchPid } from '../lib/watch.mjs'
import { hasUnread, hasReply, hasFromAfter } from '../lib/deliver.mjs'
import { lockFree, lockHeldByMe } from '../lib/locks.mjs'
import { settleWaits, hasLockWait } from '../lib/waits.mjs'
import { channelLive } from '../lib/channelmark.mjs'
import { assertBackendOrExit } from '../lib/backend-guard.mjs'

let input
try { input = JSON.parse((await readStdin()) || '{}') } catch { process.exit(0) } // 非法 stdin → 优雅退出(不唤醒)
const sid = input.session_id
if (!sid || !idleWatchEnabled() || idleWakeMode() !== 'hook') process.exit(0)
await assertBackendOrExit('idle-rewake') // 配 redis 但不可达 → 优雅退出，绝不在 watch 轮询里 hang
const alias = await aliasForSession(sid)
if (!alias) process.exit(0)
// 复合谓词依赖：lock-free（locks）+ lock-held-by-me（交接，F1）+ reply（deliver）。idle-rewake 组装，注入给 runWatcher/settleWaits。
const waitDeps = { lockFree, lockHeldByMe, hasReply, hasFromAfter }
// 投递去重让位：channel server operational(标记新鲜)且非 hooks 模式 → 让位(channel 负责唤醒)。
// 但有 lock-wait 待定时即使 channel 活也保持武装——channel 永不投递 lock-free(无消息可推)，必须自盯(§2e)。
if (deliveryMode() !== 'hooks' && channelLive(sid) && !(await hasLockWait(sid))) process.exit(0)
if (!claimWatchPid(sid)) process.exit(0)              // 单例：已有 watcher 存活 → 不重复、不重唤醒
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { try { clearWatchPid(sid) } catch { /* noop */ } process.exit(0) })
await runWatcher(sid, alias, { timeoutMs: idleWatchTimeout() * 1000, waitDeps })
clearWatchPid(sid)
// 收尾：满足/过期的 wait 写 .resolved 标记(lock-free) + 移除；woke=有 wait 唤醒事件。
// exit 2 iff 有未读 或 有 wait 唤醒。投递+commit 仍由下个动作的 PostToolUse 完成（本启动器只 peek，绝不 commit）。
const unread = await hasUnread(sid, alias)
const { woke } = await settleWaits(sid, alias, waitDeps)
process.exit(unread || woke ? 2 : 0)
