import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeSelf } from '../lib/identity.mjs'
import { claimAlias } from '../lib/alias-claim.mjs'
import { claudeConfigDir } from '../lib/sessions.mjs'
import { joinProjectRoom } from '../lib/room.mjs'

let seq = 0
// 模拟一个活跃同作用域会话：claimAlias 建 alias→sid 映射（§2.1 寻址用，与 SessionStart 同序）+
// writeSelf 原子登记 .self + 即时新鲜 beat_ts（register）→ ENGAGED + 在 PID 注册表写一条 alive 记录（pid=本进程）。
export async function registerActive(alias, sid, cwd = process.env.NEIGHBORS_PROJECT_DIR) {
  await claimAlias(alias, sid) // alias→sid 认领（send 寻址、status/inbox sid 解析依赖此映射，镜像真实 SessionStart）
  await writeSelf(sid, alias) // register 已含初始 beat_ts → ENGAGED，无需单独 beat
  const sdir = join(claudeConfigDir(), 'sessions')
  mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, `mock-${process.pid}-${seq++}.json`), JSON.stringify({ pid: process.pid, sessionId: sid, cwd }))
}
// 模拟 SessionStart 自动加入项目室 __project__（B2）：把 sid auto-join 进项目室（=广播全员室）。
// 广播投递（channel pump / collectUnread）现统一走房间机制，须本会话是 __project__ 成员才会扫到广播——
// 测试里凡需「收广播」的会话，先 joinProject(sid, alias)（基线=加入瞬间 max，不回放历史，沿用真实语义）。
export async function joinProject(sid, alias = null) {
  await joinProjectRoom({ sid, alias })
}
// 写一条指定 pid（可为死 pid）的注册表记录，用于验活测试。
export function registerRaw(sid, cwd, pid) {
  const sdir = join(claudeConfigDir(), 'sessions')
  mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, `mock-${pid}-${seq++}.json`), JSON.stringify({ pid, sessionId: sid, cwd }))
}
