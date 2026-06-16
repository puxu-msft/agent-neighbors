import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeSelf } from '../common/lib/identity.mjs'
import { beat } from '../common/lib/heartbeat.mjs'
import { claudeConfigDir } from '../common/lib/sessions.mjs'

let seq = 0
// 模拟一个活跃同作用域会话：写 .self（sid→alias）+ beat 建新鲜 beat_ts（writeSelf 不再设）→ ENGAGED
// + 在 PID 注册表写一条 alive 记录（pid=本进程）。
export async function registerActive(alias, sid, cwd = process.env.NEIGHBORS_PROJECT_DIR) {
  await writeSelf(sid, alias)
  await beat(sid) // 建后端正确的 beat_ts → ENGAGED（writeSelf 不再设）
  const sdir = join(claudeConfigDir(), 'sessions')
  mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, `mock-${process.pid}-${seq++}.json`), JSON.stringify({ pid: process.pid, sessionId: sid, cwd }))
}
// 写一条指定 pid（可为死 pid）的注册表记录，用于验活测试。
export function registerRaw(sid, cwd, pid) {
  const sdir = join(claudeConfigDir(), 'sessions')
  mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, `mock-${pid}-${seq++}.json`), JSON.stringify({ pid, sessionId: sid, cwd }))
}
