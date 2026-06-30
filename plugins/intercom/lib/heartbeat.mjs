// 心跳与意图（寄生 `.self`，不另起目录）：beat 刷新存活时间戳；aliveState 给二态存活。
// 天花板：进程级存活 ≠ Claude 循环在推进（空闲≡卡死，进程层同态）；ONLINE 仅证「server 最近在 beat（含推送泵）」。
// §6.0：存活态全部由 SessionStore.listFresh()/freshness() 记录 + 本机 PID 快路径推导，不再回调 onlineAliases（破循环）。
import { getSessionStore } from './storage/index.mjs'
import { localPidLiveness, aliveStateFromRec } from './sessions.mjs'

// 刷新本会话心跳（经 SessionStore.beat：写新鲜 beat_ts；记录未播种则 no-op）。
export async function beat(sid) {
  await getSessionStore().beat(sid)
}

// 某别名最新一次心跳的 epoch ms（取所有持此别名记录中最新者）；null = 无记录（DEAD）。
// 直接读 listFresh（不经 onlineAliases），破除 lastBeatMs↔onlineAliases↔aliveState 循环依赖。
// 注：takeover 1:N 下生产路径一律用 aliveStateBySid/lastBeatBySid（按 sid，接管名正确）；本别名聚合版仅测试在用，
// 反映 self 记录的主 alias 存活（非 aliases 当前归属），故不改它——改 sid-route 会与「writeSelf 不经 claim」的隔离测试冲突。
export async function lastBeatMs(alias) {
  const fresh = await getSessionStore().listFresh()
  let minAge = null
  for (const r of fresh) {
    if (r.alias !== alias || r.ageMs === null) continue
    if (minAge === null || r.ageMs < minAge) minAge = r.ageMs
  }
  return minAge === null ? null : Date.now() - minAge
}

// 二态存活（按别名聚合）：ONLINE(在线:任一持此别名记录 beat 新鲜) | DEAD(离线)。仅测试在用（见 lastBeatMs 注）。
export async function aliveState(alias) {
  const fresh = await getSessionStore().listFresh()
  const recs = fresh.filter((r) => r.alias === alias)
  if (!recs.length) return 'DEAD'
  const { aliveSids, deadLocalSids } = localPidLiveness()
  for (const r of recs) {
    if (aliveStateFromRec(r, aliveSids, deadLocalSids) === 'ONLINE') return 'ONLINE'
  }
  return 'DEAD'
}

// ── sid-keyed 存活查询（阶段1 新增，供后续阶段把内部身份从别名迁到 sid）──
// 按 sid 直读 self 记录的 beat 新鲜度（经 SessionStore.freshness），不按别名聚合 listFresh。
// 叠加本机崩溃 PID 快路径（与 aliveStateFromRec 同一二态分类，保跨调用一致）。

// 某 sid 的二态存活：本机崩溃 PID → 即时 DEAD；否则按其 self 记录 beat 新鲜度判 ONLINE/DEAD。
export async function aliveStateBySid(sid) {
  const ageMs = await getSessionStore().freshness(sid)
  const { aliveSids, deadLocalSids } = localPidLiveness()
  return aliveStateFromRec({ sid, ageMs }, aliveSids, deadLocalSids)
}

// 某 sid 最近一次心跳的 epoch ms；null = 无记录 / 无 beat（DEAD）。
export async function lastBeatBySid(sid) {
  const ageMs = await getSessionStore().freshness(sid)
  return ageMs === null ? null : Date.now() - ageMs
}
