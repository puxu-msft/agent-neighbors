// hook 武装的 ambient idle 唤醒路径：由 CC 以 asyncRewake 后台运行（SessionStart 冷启 + Stop 每轮重武装）。
// 阻塞监听本会话未读，结束时真有未读 → exit 2 触发 asyncRewake 唤醒；超时/孤儿/无未读 → exit 0（不唤醒）。
import { readStdin } from './lib/stdin.mjs'
import { aliasForSession } from './lib/identity.mjs'
import { idleWatchEnabled, idleWatchTimeout, idleWakeMode, deliveryMode } from './lib/config.mjs'
import { runWatcher, claimWatchPid, clearWatchPid } from './lib/watch.mjs'
import { hasUnread } from './lib/deliver.mjs'
import { channelLive } from './lib/channelmark.mjs'

let input
try { input = JSON.parse((await readStdin()) || '{}') } catch { process.exit(0) } // 非法 stdin → 优雅退出(不唤醒)
const sid = input.session_id
if (!sid || !idleWatchEnabled() || idleWakeMode() !== 'hook') process.exit(0)
const alias = aliasForSession(sid)
if (!alias) process.exit(0)
// 投递去重：channel server operational(存活标记新鲜)且非 hooks 模式 → 让位(channel 负责唤醒)。
// 纯 peek 标记:不武装监听、不碰消息/游标/commit;仅抑制冗余的 content-less 唤醒。标记陈旧/缺失 → 照常武装。
if (deliveryMode() !== 'hooks' && channelLive(sid)) process.exit(0)
if (!claimWatchPid(sid)) process.exit(0)              // 单例：已有 watcher 存活 → 不重复、不重唤醒
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { try { clearWatchPid(sid) } catch { /* noop */ } process.exit(0) })
const { why } = await runWatcher(sid, alias, { timeoutMs: idleWatchTimeout() * 1000 })
clearWatchPid(sid)
// 真有未读 → exit 2 触发 asyncRewake 唤醒；超时/孤儿/无未读 → exit 0（不唤醒）。投递+commit 仍由下个动作的 PostToolUse 完成（本启动器只 peek，绝不 commit）。
process.exit(await hasUnread(sid, alias) ? 2 : 0)
