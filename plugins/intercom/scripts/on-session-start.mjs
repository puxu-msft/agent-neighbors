import { ensureSessionRegistered } from '../lib/identity.mjs'
import { readStdin } from '../lib/stdin.mjs'
import { gc } from '../lib/gc.mjs'
import { gcLocks, gcLockSubs } from '../lib/locks.mjs'
import { personaBlock, personaReplyNote, personaStartAnchor } from '../lib/messages.mjs'
import { assertBackendOrExit } from '../lib/backend-guard.mjs'
import { requestSelfProbe } from '../lib/selfprobe.mjs'

// 主体全程 try/catch 兜底 exit 0（四投递钩子统一健壮性契约，见 on-post-tool-use 注释）：注册/注入任何环节抛错
// → stderr 记一行 + exit 0。注册失败安全——§6「首次工具调用经 ensureSessionRegistered 自愈」会补上、不丢注册。
try {
  const input = JSON.parse((await readStdin()) || '{}')
  const sid = input.session_id
  if (!sid) process.exit(0)
  await assertBackendOrExit('on-session-start') // 配 redis 但不可达 → 优雅退出，不阻塞会话启动

  // 别名注册序列经 ensureSessionRegistered(§6/§10.1):readSelf→re-claim 或 pickAndClaimAlias→writeSelf→joinProjectRoom。
  // 与本钩子内联三段等价(逐字搬入 identity.mjs)；MCP server 的 resolveAlias 自愈共用同一函数,故 SessionStart 那一发
  // 若没打中(冷启竞态优雅退出)时,首次工具调用会自愈补上同样的注册——单发不再是唯一注册时机。
  // 这个 writeSelf 的 beat_ts 即 §10.1 的「SessionStart 冷启播种」:合并 MCP server 冷启可能 >30s(首次 npm ci),
  // 期间无 MCP-beat;此处先播种 beat 使会话在 server 起来前也可寻址,server 起后由其周期 beat 续命。
  const alias = await ensureSessionRegistered(sid)

  // channel 自检探针（spec §5）：请求 server 朝本会话发一条"实时接收就绪"自检。best-effort——
  // 写失败不阻塞会话启动（同 gc 的容错）。server 侧由 arm-read + 2s 轮询感知此标记后发探针。
  try { await requestSelfProbe(sid) } catch {}

  try { await gc(Date.now(), sid) } catch {}
  try { await gcLocks() } catch {}
  try { await gcLockSubs() } catch {}

  const additionalContext = personaBlock({ alias, replyNote: personaReplyNote(), anchor: personaStartAnchor(Date.now()) })

  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }))
  process.exit(0) // 显式收尾：redis 后端的开放 socket 吊住事件循环，须主动退出（FS 后端无此句柄、自然退出）
} catch (e) {
  process.stderr.write(`[intercom on-session-start] ${e?.message ?? e}\n`)
  process.exit(0)
}
