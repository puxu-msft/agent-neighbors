// idle-watcher 入口：由会话以 Bash(run_in_background) 武装。退出 → harness 注入 task-notification 唤醒会话。
import { aliasForSession } from './lib/identity.mjs'
import { idleWatchTimeout } from './lib/config.mjs'
import { runWatcher, watcherLive, writeWatchPid, clearWatchPid } from './lib/watch.mjs'

const sid = process.argv[2]
const alias = process.argv[3] || aliasForSession(sid)
if (!sid || !alias) { console.error('usage: watcher-run.mjs <sid> <alias>'); process.exit(2) }
if (watcherLive(sid)) { console.log('neighbors watcher 已存活，跳过重复武装'); process.exit(0) }

writeWatchPid(sid)
const cleanup = () => clearWatchPid(sid)
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { cleanup(); process.exit(0) })

const { why } = await runWatcher(sid, alias, { timeoutMs: idleWatchTimeout() * 1000 })
cleanup()
const root = (process.env.CLAUDE_PLUGIN_ROOT ?? '').replace(/\/+$/, '')
console.log(`NEIGHBORS_WATCH_FIRE why=${why} at=${new Date().toISOString()}`)
console.log('⟳ 你被邻居消息（或保活超时）唤醒。处理完邻居消息后，请重新武装 watcher，以便下次 idle 仍能被唤醒：')
console.log(`   以 run_in_background 运行  node "${root}/scripts/watcher-run.mjs" ${sid} ${alias}`)
process.exit(0)
