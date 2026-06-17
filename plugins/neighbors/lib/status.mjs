import { getKvStore } from './storage/index.mjs'
import { onlineAliases } from './sessions.mjs'

// 状态记录经 KVStore ns 'status'（后端无关；Redis 后端下状态跨机同步，FS 后端映射到 status/<alias>.json）。
export async function setStatus(alias, text) {
  await getKvStore().put({ ns: 'status', id: alias }, { alias, text, ts: new Date().toISOString() })
}
export async function getStatus(alias) { return getKvStore().get({ ns: 'status', id: alias }) }

// 联表活跃邻居与状态。Promise.all 并发取各状态；逐条自守——单个畸形别名（getStatus→assertAlias 抛）
// 不崩整个 list（与 find-session 的 statusFor 自守对称）。
export async function listWithStatus() {
  const online = await onlineAliases()
  return Promise.all(online.map(async (o) => {
    let s = null
    try { s = await getStatus(o.alias) } catch { /* 畸形别名/读错 → 该条状态留空 */ }
    return { alias: o.alias, joinedAt: o.joinedAt, text: s?.text ?? null, statusTs: s?.ts ?? null }
  }))
}
