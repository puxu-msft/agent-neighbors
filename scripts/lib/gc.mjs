import { readdirSync, unlinkSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { broadcastDir, inboxCur, neighborsDir } from './paths.mjs'
import { onlineAliases } from './sessions.mjs'
import { readCursor } from './cursor.mjs'

const CUR_RETENTION_MS = 7 * 24 * 60 * 60 * 1000 // 7 天

// 删除所有活跃会话都已读过的广播（文件名 id <= 活跃游标最小值）。
// 任一活跃会话游标为 null（=尚未读任何广播）或无活跃会话 → 不删，保证绝不丢未读。
export function gcBroadcast() {
  const actives = onlineAliases()
  if (actives.length === 0) return
  let watermark = null
  for (const a of actives) {
    const c = readCursor(a.sid).broadcast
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

// 删除各别名 cur/ 中 mtime 超过保留期的已读私信（cur/ 仅供历史回看，过期可清）。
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
      try { if (now - statSync(p).mtimeMs > retentionMs) unlinkSync(p) } catch { /* 忽略 */ }
    }
  }
}

// 会话启动时惰性 GC，best-effort，绝不抛出影响启动。
export function gc(now = Date.now()) {
  try { gcBroadcast() } catch { /* ignore */ }
  try { gcInboxCur(now) } catch { /* ignore */ }
}
