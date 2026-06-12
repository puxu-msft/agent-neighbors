import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeSelf } from '../scripts/lib/identity.mjs'
import { claudeConfigDir } from '../scripts/lib/sessions.mjs'

let seq = 0
// 模拟一个活跃同作用域会话：写 .self（sid→alias）+ 在 PID 注册表写一条 alive 记录（pid=本进程）。
export function registerActive(alias, sid, cwd = process.env.NEIGHBORS_PROJECT_DIR) {
  writeSelf(sid, alias)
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
