// 心跳与意图（寄生 `.self`，不另起目录）：beat 刷新存活时间戳 + 粗粒度 state；aliveState 给三态存活。
// 天花板：进程级存活 ≠ Claude 循环在推进（空闲≡卡死，进程层同态）；ENGAGED 仅证"最近有活动/等待"。
import { selfFile } from './paths.mjs'
import { atomicWriteJson } from './store.mjs'
import { readSelf } from './identity.mjs'
import { onlineAliases } from './sessions.mjs'
import { heartbeatTtl } from './config.mjs'

// 刷新本会话心跳（read-modify-write，保留 alias/session_id/ts）。state ∈ active|waiting。
export function beat(sid, state = 'active') {
  const self = readSelf(sid)
  if (!self) return // .self 尚未登记（SessionStart 会播种），无可刷新
  atomicWriteJson(selfFile(sid), { ...self, beat_ts: new Date().toISOString(), state })
}

// 三态存活：ENGAGED(beat 新鲜) | AMBIGUOUS(pid 活但 beat 陈旧:空闲/卡死) | DEAD(无存活会话持此别名)。
export function aliveState(alias) {
  const matches = onlineAliases().filter((o) => o.alias === alias) // 已 pid 验活 + 同作用域
  if (matches.length === 0) return 'DEAD'
  const ttlMs = heartbeatTtl() * 1000
  const now = Date.now()
  for (const m of matches) {
    const bt = readSelf(m.sid)?.beat_ts
    if (bt && now - Date.parse(bt) < ttlMs) return 'ENGAGED'
  }
  return 'AMBIGUOUS'
}
