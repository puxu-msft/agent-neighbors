import { getMessageStore } from './lib/storage/index.mjs'
import { writeCursor } from './lib/cursor.mjs'
import { generateAlias, writeSelf, readSelf } from './lib/identity.mjs'
import { pickAndClaimAlias, claimAlias } from './lib/alias-claim.mjs'
import { onlineAliases } from './lib/sessions.mjs'
import { readStdin } from './lib/stdin.mjs'
import { gc } from './lib/gc.mjs'
import { gcLocks } from './lib/locks.mjs'
import { PERSONA_REPLY_NOTE, personaIntro, PERSONA_LIST, personaSend, PERSONA_STATUS, PERSONA_LOCK, PERSONA_READ, personaStartAnchor, personaIdleArmHint } from './lib/messages.mjs'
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
await writeSelf(sid, alias) // 原子登记身份 + 即时 beat_ts（首启建 / resume 刷新）→ 会话即刻可寻址/上线

try { await gc(Date.now(), sid) } catch {}
try { await gcLocks() } catch {}

const ctx = personaIntro(alias) + PERSONA_LIST + personaSend(alias) + PERSONA_STATUS + PERSONA_LOCK + PERSONA_READ +
  PERSONA_REPLY_NOTE + personaStartAnchor(Date.now())

let additionalContext = ctx
// 仅旧版 agent 模式才提醒 agent 手动武装 watcher；hook 模式（默认）由 idle-rewake.mjs 的 asyncRewake 自动武装。
if (idleWakeMode() === 'agent' && idleWatchEnabled() && !watcherLive(sid)) {
  const root = (process.env.CLAUDE_PLUGIN_ROOT ?? '').replace(/\/+$/, '')
  additionalContext += `\n\n` + personaIdleArmHint(root, sid, alias)
}

process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }))
