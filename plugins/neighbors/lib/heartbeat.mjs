// 心跳与意图（寄生 `.self`，不另起目录）：beat 刷新存活时间戳 + 粗粒度 state；aliveState 给三态存活。
// 天花板：进程级存活 ≠ Claude 循环在推进（空闲≡卡死，进程层同态）；ENGAGED 仅证"最近有活动/等待"。
// §6.0：存活态全部由 LivenessStore.listFresh() 记录 + 本机 PID 快路径推导，不再回调 onlineAliases（破循环）。
import { getLivenessStore } from './storage/index.mjs'
import { localPidLiveness, aliveStateFromRec } from './sessions.mjs'

// 刷新本会话心跳（经 LivenessStore.beat：patch .self + 新鲜 beat_ts；.self 未播种则 no-op）。state ∈ active|waiting。
export async function beat(sid, state = 'active') {
  await getLivenessStore().beat(sid, { state })
}

// 某别名最新一次心跳的 epoch ms（取所有持此别名记录中最新者）；null = 无记录（DEAD）。
// 直接读 listFresh（不经 onlineAliases），破除 lastBeatMs↔onlineAliases↔aliveState 循环依赖。
export async function lastBeatMs(alias) {
  const fresh = await getLivenessStore().listFresh()
  let minAge = null
  for (const r of fresh) {
    if (r.alias !== alias || r.ageMs === null) continue
    if (minAge === null || r.ageMs < minAge) minAge = r.ageMs
  }
  return minAge === null ? null : Date.now() - minAge
}

// 三态存活：ENGAGED(beat 新鲜) | AMBIGUOUS(可寻址但 beat 陈旧:空闲/卡死/跨机宽窗) | DEAD。
// 同别名多记录取“最活”态（ENGAGED > AMBIGUOUS > DEAD：任一记录 ENGAGED 即 ENGAGED）。
export async function aliveState(alias) {
  const fresh = await getLivenessStore().listFresh()
  const recs = fresh.filter((r) => r.alias === alias)
  if (!recs.length) return 'DEAD'
  const { aliveSids, deadLocalSids } = localPidLiveness()
  let best = 'DEAD'
  for (const r of recs) {
    const s = aliveStateFromRec(r, aliveSids, deadLocalSids)
    if (s === 'ENGAGED') return 'ENGAGED'
    if (s === 'AMBIGUOUS') best = 'AMBIGUOUS'
  }
  return best
}
