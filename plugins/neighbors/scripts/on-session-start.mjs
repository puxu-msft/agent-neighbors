import { generateAlias, writeSelf, readSelf } from '../lib/identity.mjs'
import { pickAndClaimAlias, claimAlias } from '../lib/alias-claim.mjs'
import { onlineAliases } from '../lib/sessions.mjs'
import { joinProjectRoom } from '../lib/room.mjs'
import { readStdin } from '../lib/stdin.mjs'
import { gc } from '../lib/gc.mjs'
import { gcLocks, gcLockSubs } from '../lib/locks.mjs'
import { personaBlock, personaReplyNote, personaStartAnchor } from '../lib/messages.mjs'
import { assertBackendOrExit } from '../lib/backend-guard.mjs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)
await assertBackendOrExit('on-session-start') // 配 redis 但不可达 → 优雅退出，不阻塞会话启动

let alias = (await readSelf(sid))?.alias
// resume：重申自己的别名认领（幂等）；若旧别名已被他人活会话占（极少）→ 置空改挑新名。
if (alias && !(await claimAlias(alias, sid))) alias = null
// 首启 OR resume-被占 → 原子认领一个新别名（§7a：generateAlias 选候选 + LockStore.tryCreate 跨机互斥，
// 挡住并发竞态选到同名；被死者占则自愈回收）。
if (!alias) alias = await pickAndClaimAlias(generateAlias, (await onlineAliases()).map((o) => o.alias), sid)
await writeSelf(sid, alias) // 原子登记身份 + 即时 beat_ts（首启建 / resume 刷新）→ 会话即刻可寻址/上线。
// 这个 beat_ts 即 §9 的「SessionStart 冷启播种」：chat MCP server 冷启可能 >30s（首次 npm ci），
// 期间无 MCP-beat；此处先播种 beat 使会话在 server 起来前也可寻址，server 起后由其周期 beat 续命。
// 自动加入项目室 __project__（B2，§5/§9）：把本会话 sid auto-join 进项目室（=广播全员室）。
// 真新增（首启 / 此前未在内）才写 join 基线（不回放，沿用 B1 C1 基线先落盘）+ 发 wake:false「X 加入项目室」
// presence（每会话一次：resume 已是成员→不重发）。须在 writeSelf 之后（别名/可寻址已就位、presence from 有名）。
// 取代旧的「首启写广播双水位基线」——广播=项目室，基线由 join 统一建立。
try { await joinProjectRoom({ sid, alias }) } catch {}

try { await gc(Date.now(), sid) } catch {}
try { await gcLocks() } catch {}
try { await gcLockSubs() } catch {}

const additionalContext = personaBlock({ alias, replyNote: personaReplyNote(), anchor: personaStartAnchor(Date.now()) })

process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }))
process.exit(0) // 显式收尾：redis 后端的开放 socket 吊住事件循环，须主动退出（FS 后端无此句柄、自然退出）
