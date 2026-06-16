import { readdirSync, unlinkSync, statSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { broadcastDir, inboxCur, neighborsDir, selfFile, cursorFile, contFile, statusFile, inboxDir } from './paths.mjs'
import { onlineAliases, activeSessions } from './sessions.mjs'
import { readCursor } from './cursor.mjs'
import { readJson } from './store.mjs'

const CUR_RETENTION_MS = 7 * 24 * 60 * 60 * 1000 // 7 天
const DEAD_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000 // 30 天（与 Claude Code transcript 可 resume 期一致）

// 删除所有活跃会话都已读过的广播（文件名 id <= 活跃游标最小值）。
// 任一活跃会话游标为 null（=尚未读任何广播）或无活跃会话 → 不删，保证绝不丢未读。
// 不变量：水位线只读"活会话"游标（onlineAliases→readCursor）；切勿改为扫描全部 .cursors，否则死会话游标会污染水位线。
export async function gcBroadcast() {
  const actives = await onlineAliases()
  if (actives.length === 0) return
  let watermark = null
  for (const a of actives) {
    const c = (await readCursor(a.sid)).broadcast
    if (c === null) return
    if (watermark === null || c < watermark) watermark = c
  }
  if (watermark === null) return
  let names
  try { names = readdirSync(broadcastDir()) } catch { return }
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    if (n.slice(0, -5) <= watermark) {
      try { unlinkSync(join(broadcastDir(), n)) } catch { /* 并发删除/竞态忽略 */ }
    }
  }
}

// 删除各别名 cur/ 中超过保留期的已读私信（cur/ 仅供历史回看，过期可清）。
// §9：保留年龄按 CONTENT 时间戳（claim 时的 O_EXCL 戳 claimed_ts）算，跨后端一致（Redis 无 per-record mtime）；
// 旧记录缺/坏 claimed_ts → 回退 statSync(p).mtimeMs（legacy 兜底）。
export function gcInboxCur(now = Date.now(), retentionMs = CUR_RETENTION_MS) {
  let aliases
  try { aliases = readdirSync(join(neighborsDir(), 'inbox')) } catch { return }
  for (const alias of aliases) {
    let dir
    try { dir = inboxCur(alias) } catch { continue } // 非法别名目录跳过
    let files
    try { files = readdirSync(dir) } catch { continue }
    for (const f of files) {
      if (!f.endsWith('.json')) continue
      const p = join(dir, f)
      try {
        const ms = Date.parse(readJson(p)?.claimed_ts)
        const ageBase = Number.isNaN(ms) ? statSync(p).mtimeMs : ms // 内容戳缺/坏 → mtime 兜底（legacy）
        if (now - ageBase > retentionMs) unlinkSync(p)
      } catch { /* 忽略 */ }
    }
  }
}

// 清"死 + 逾保留期"会话元数据。安全：跳过 currentSid（运行本钩子者）；注册表空则整体跳过；
// 按 sid 删（排除 currentSid 后）安全；按别名删需该别名当前无活会话占用。
// 注意：activeSids 全局（保护任何项目的活会话）；activeAliases 仅本项目作用域（只删本项目命名空间）——有意非对称。
export async function gcDeadSessions(now = Date.now(), retentionMs = DEAD_SESSION_RETENTION_MS, currentSid = null) {
  const active = activeSessions()
  if (active.length === 0) return
  const activeSids = new Set(active.map((s) => s.sessionId))
  const activeAliases = new Set((await onlineAliases()).map((o) => o.alias))
  let names
  try { names = readdirSync(join(neighborsDir(), '.self')) } catch { return }
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    const sid = n.slice(0, -5)
    if (sid === currentSid) continue
    if (activeSids.has(sid)) continue
    let sf, self
    try { sf = selfFile(sid); self = readJson(sf) } catch { continue }
    // §9：保留年龄按 .self CONTENT 的 beat_ts 算（跨后端一致）；缺/坏 → 回退 statSync(sf).mtimeMs（legacy）。
    let ageBase
    const bms = Date.parse(self?.beat_ts)
    if (Number.isNaN(bms)) { try { ageBase = statSync(sf).mtimeMs } catch { continue } }
    else ageBase = bms
    if (now - ageBase <= retentionMs) continue
    const alias = self?.alias
    for (const f of [sf, cursorFile(sid), contFile(sid)]) { try { unlinkSync(f) } catch { /* 不存在忽略 */ } }
    if (alias && !activeAliases.has(alias)) { // try/catch 兼防非法别名 assertAlias 抛错
      try { unlinkSync(statusFile(alias)) } catch {}
      try { rmSync(inboxDir(alias), { recursive: true, force: true }) } catch {}
    }
  }
}

// 会话启动时惰性 GC，best-effort，绝不抛出影响启动。
export async function gc(now = Date.now(), currentSid = null) {
  try { await gcDeadSessions(now, undefined, currentSid) } catch { /* ignore */ }
  try { await gcBroadcast() } catch { /* ignore */ }
  try { gcInboxCur(now) } catch { /* ignore */ }
}
