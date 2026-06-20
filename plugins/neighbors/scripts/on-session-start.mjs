import { getMessageStore } from '../lib/storage/index.mjs'
import { writeChanWatermark, writeHookWatermark } from '../lib/cursor.mjs'
import { generateAlias, writeSelf, readSelf } from '../lib/identity.mjs'
import { pickAndClaimAlias, claimAlias } from '../lib/alias-claim.mjs'
import { onlineAliases } from '../lib/sessions.mjs'
import { readStdin } from '../lib/stdin.mjs'
import { gc } from '../lib/gc.mjs'
import { gcLocks, gcLockSubs } from '../lib/locks.mjs'
import { personaBlock, personaReplyNote, personaStartAnchor, personaIdleArmHint } from '../lib/messages.mjs'
import { idleWatchEnabled, idleWakeMode } from '../lib/config.mjs'
import { watcherLive } from '../lib/watch.mjs'
import { assertBackendOrExit } from '../lib/backend-guard.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)
await assertBackendOrExit('on-session-start') // 配 redis 但不可达 → 优雅退出，不阻塞会话启动

let alias = (await readSelf(sid))?.alias
const firstStart = !alias
// resume：重申自己的别名认领（幂等）；若旧别名已被他人活会话占（极少）→ 置空改挑新名。
if (alias && !(await claimAlias(alias, sid))) alias = null
// 首启 OR resume-被占 → 原子认领一个新别名（§7a：generateAlias 选候选 + LockStore.tryCreate 跨机互斥，
// 挡住并发竞态选到同名；被死者占则自愈回收）。
if (!alias) alias = await pickAndClaimAlias(generateAlias, (await onlineAliases()).map((o) => o.alias), sid)
// 初始游标基线仅首启写（resume 保留既有游标，不回退已读进度）。
if (firstStart) {
  // 经 MessageStore 端口取广播最大 _order 作初始双水位基线（不再直接扫 broadcastDir——那是 FS 私有、
  // Redis 后端下无文件会算错基线致新会话误判全部广播为未读）。channel-centric A1：chan + hook 两水位各写一次基线。
  const maxB = await getMessageStore().maxId({ kind: 'broadcast' })
  if (maxB !== null) {
    await writeChanWatermark(sid, { broadcast: maxB })
    await writeHookWatermark(sid, { broadcast: maxB })
  }
}
await writeSelf(sid, alias) // 原子登记身份 + 即时 beat_ts（首启建 / resume 刷新）→ 会话即刻可寻址/上线

try { await gc(Date.now(), sid) } catch {}
try { await gcLocks() } catch {}
try { await gcLockSubs() } catch {}

// 仅旧版 agent 模式才提醒 agent 手动武装 watcher；hook 模式（默认）由 idle-rewake.mjs 的 asyncRewake 自动武装。
const idleArm = (idleWakeMode() === 'agent' && idleWatchEnabled() && !watcherLive(sid))
  ? personaIdleArmHint({ root: (process.env.CLAUDE_PLUGIN_ROOT ?? '').replace(/\/+$/, ''), sid, alias })
  : null
const additionalContext = personaBlock({ alias, replyNote: personaReplyNote(), anchor: personaStartAnchor(Date.now()), idleArm })

process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }))
process.exit(0) // 显式收尾：redis 后端的开放 socket 吊住事件循环，须主动退出（FS 后端无此句柄、自然退出）
