// common/lib/alias-claim.mjs
// 别名原子认领（§7a，跨机）。经 KVStore 独立键空间 ns:alias（key=alias）+ createIfAbsent（SET NX / O_EXCL）
// 保证跨进程/跨机互斥：并发会话不会认领到同一别名（generateAlias 仅按 onlineAliases 去重，挡不住并发竞态
// ——这是第二层硬保证）。
//
// 与资源锁子系统完全解耦（不再寄生 lock 键空间、无 isLockRec 跳过耦合）；认领记录是独立 ns:alias 下的
// 普通 KV 记录,物理隔离于 locksDir。
//
// 自愈回收（免依赖 gc）：被占时若持有者 DEAD（aliveState==DEAD）且认领已过启动宽限（claimed_ts 老于
// CLAIM_GRACE_MS，覆盖 claim→writeSelf 之间的活性空窗，防被竞争者误偷）→ casDelete lease 守卫后重试；
// 活/模糊持有者 → 认领失败（调用方换名）。resume（同 sid）→ 幂等返回已持有。
// gc 兜底回收（gcAliasClaims）复用本模块导出的 isClaimReclaimable,扫 ns:alias 清孤儿（含 claim 后崩溃未 writeSelf 者）。
import { randomUUID } from 'node:crypto'
import { getKvStore } from './storage/index.mjs'
import { kvKey } from './storage/keys.mjs'
import { aliveState } from './heartbeat.mjs'

const CLAIM_GRACE_MS = 60_000 // 启动宽限：新认领在此窗口内绝不被回收（覆盖 claim→writeSelf 活性空窗）

// 认领记录是否可回收（端口无关,gc 与自愈共用单一真源）：过启动宽限 + 持有者 DEAD。
export function isClaimReclaimable(rec, alias, now) {
  const ts = Date.parse(rec.claimed_ts)
  if (!Number.isNaN(ts) && now - ts < CLAIM_GRACE_MS) return false // 启动宽限内：从不回收
  return aliveState(alias).then((s) => s === 'DEAD')
}

// 原子认领 alias 给 sid。返回 true=已持有（新认领/resume/回收死者后重得）；false=被活会话占用（换名重试）。
export async function claimAlias(alias, sid, now = Date.now()) {
  const store = getKvStore()
  const key = kvKey('alias', alias)
  for (let i = 0; i < 8; i++) {
    const rec = { alias_claim: alias, sid, claimed_ts: new Date(now).toISOString(), lease: randomUUID() }
    if (await store.createIfAbsent(key, rec)) return true
    const cur = await store.get(key)
    if (!cur) continue            // 刚消失 → 重试 createIfAbsent
    if (cur.sid === sid) return true // 已是我的（resume）：幂等
    if (await isClaimReclaimable(cur, alias, now)) { await store.casDelete(key, 'lease', cur.lease); continue } // 死者 → 偷后重试
    return false                  // 活/模糊他人占用 → 换名
  }
  return false
}

// 在线挑一个能原子认领到的别名：generateAlias 选候选（避开已知在线 + 已试过的）→ claimAlias 确认。
// 全部失败（极端竞争）→ 回退一个带随机后缀的候选并强行认领（tryCreate 仍原子，最坏也唯一）。
export async function pickAndClaimAlias(generateAlias, onlineAliases, sid, now = Date.now()) {
  const tried = []
  for (let i = 0; i < 16; i++) {
    const cand = generateAlias([...onlineAliases, ...tried])
    if (await claimAlias(cand, sid, now)) return cand
    tried.push(cand)
  }
  const fallback = generateAlias([...onlineAliases, ...tried])
  await claimAlias(fallback, sid, now) // best-effort；fallback 含随机后缀，碰撞概率极低
  return fallback
}

// 释放本会话的别名认领（仅当前持有者可释）。clean-exit/gc 调用；缺失/非持有 → no-op。
export async function releaseAlias(alias, sid) {
  const store = getKvStore()
  const key = kvKey('alias', alias)
  const cur = await store.get(key)
  if (cur && cur.sid === sid) await store.casDelete(key, 'lease', cur.lease)
}

// 别名 → 当前持有者 sid（寻址解析，§2.1）。读 ns:alias 认领记录的 sid 字段。
// 别名未认领（离线/从未存在）→ null（调用方按现有在线门/targetOffline 处理）。
// 这是 alias-claim 的逆查：claim 记录 {alias_claim, sid, ...} 由 sid 持有 alias，此处返回该 sid。
export async function sidForAlias(alias) {
  if (!alias) return null
  const cur = await getKvStore().get(kvKey('alias', alias))
  return cur?.sid ?? null
}
