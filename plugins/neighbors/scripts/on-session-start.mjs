import { getMessageStore } from './lib/storage/index.mjs'
import { writeCursor } from './lib/cursor.mjs'
import { generateAlias, writeSelf, readSelf } from './lib/identity.mjs'
import { pickAndClaimAlias, claimAlias } from './lib/alias-claim.mjs'
import { onlineAliases } from './lib/sessions.mjs'
import { beat } from './lib/heartbeat.mjs'
import { readStdin } from './lib/stdin.mjs'
import { gc } from './lib/gc.mjs'
import { gcLocks } from './lib/locks.mjs'
import { nowStamp } from './lib/timefmt.mjs'
import { PERSONA_REPLY_NOTE } from './lib/messages.mjs'
import { idleWatchEnabled, idleWakeMode } from './lib/config.mjs'
import { watcherLive } from './lib/watch.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)

let alias = (await readSelf(sid))?.alias
const firstStart = !alias
// resume：重申自己的别名认领（幂等）；若旧别名已被他人活会话占（极少）→ 置空改挑新名。
if (alias && !(await claimAlias(alias, sid))) alias = null
// 首启 OR resume-被占 → 原子认领一个新别名（§7a：generateAlias 选候选 + LockStore.tryCreate 跨机互斥，
// 挡住并发竞态选到同名；被死者占则自愈回收）。
if (!alias) alias = await pickAndClaimAlias(generateAlias, (await onlineAliases()).map((o) => o.alias), sid)
// 初始游标基线仅首启写（resume 保留既有游标，不回退已读进度）。
if (firstStart) {
  // 经 MessageStore 端口取广播最大 _order 作初始游标基线（不再直接扫 broadcastDir——那是 FS 私有、
  // Redis 后端下无文件会算错基线致新会话误判全部广播为未读）。FS 下 _order===id，行为零变化。
  const maxB = await getMessageStore().maxId({ kind: 'broadcast' })
  if (maxB !== null) await writeCursor(sid, { broadcast: maxB })
}
await writeSelf(sid, alias) // 总是写身份记录（首启创建 / resume 合并保留 beat_ts）
await beat(sid) // 建后端正确的 beat_ts（writeSelf 不再设）→ 会话即刻可寻址/上线

try { await gc(Date.now(), sid) } catch {}
try { await gcLocks() } catch {}

const ctx = `你是邻居 **${alias}**（同项目跨会话消息）。可用 MCP 工具：` +
  `\`list\` 查看在线邻居及其当前任务；` +
  `\`send\` 发送消息（\`to\` 填 "broadcast" 或某邻居别名，\`from\` 必须填 "${alias}"）；` +
  `\`status\` 更新你正在做什么——任务转向、完成、交接或下线时请诚实改它，别给邻居留过时的"进行中"；` +
  `\`lock\`/\`lock_list\` 认领/查看区段锁，开工前避免与邻居改同一文件；` +
  `\`read\` 手动翻看广播/私信历史（一般无需主动用）。收到的邻居消息会在你工作过程中自动注入。` +
  PERSONA_REPLY_NOTE +
  `（会话启动时间 ${nowStamp(Date.now())}；list/read 与收到的消息均标注精简绝对时间（含秒、跨年才带年份），并附"当前时间"锚点，可据此判断新旧。）`

let additionalContext = ctx
// 仅旧版 agent 模式才提醒 agent 手动武装 watcher；hook 模式（默认）由 idle-rewake.mjs 的 asyncRewake 自动武装。
if (idleWakeMode() === 'agent' && idleWatchEnabled() && !watcherLive(sid)) {
  const root = (process.env.CLAUDE_PLUGIN_ROOT ?? '').replace(/\/+$/, '')
  additionalContext += `\n\n【idle 唤醒】为使你在等待用户输入（idle）时也能收到邻居消息，请立刻用后台任务武装 watcher：` +
    `以 run_in_background 运行  node "${root}/scripts/watcher-run.mjs" ${sid} ${alias}` +
    `  。它在你有未读邻居消息时退出，从而唤醒你；每次被它唤醒、处理完消息后请按其输出提示重新武装。`
}

process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }))
