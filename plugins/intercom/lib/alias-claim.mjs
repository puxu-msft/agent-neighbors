// lib/alias-claim.mjs
// 别名原子认领（§7a，跨机）。经 AliasStore（单 HASH `<prefix>aliases`，field=别名名）+ claimIfAbsent（HSETNX）
// 保证跨进程/跨机互斥：并发会话不会认领到同一别名（generateAlias 仅按 onlineAliases 去重，挡不住并发竞态
// ——这是第二层硬保证）。
//
// 与资源锁子系统完全解耦（不再寄生 lock 键空间）；注册字段是独立 AliasStore 端口下的普通 HASH 字段。
//
// ── 阶段4：version 取代随机 lease；reclaimability 按 sid 查存活 ──
// claim/抢占用单调 version 做 CAS 守卫（非随机 uuid lease）。**JS 层「读→查存活→version 守卫抢占」结构**：
// reclaimability 依赖 aliveStateBySid(sid)（读 beat 新鲜度 + 本机 PID），是 **JS 侧**计算、**不能进 claim 的 Lua**，
// 故沿用 JS 层 retry 循环：claimIfAbsent 失败（字段已存在）→ read → 同 sid resume 幂等 / DEAD 且过 grace → preempt
// （version 守卫的原子抢占）/ 活占 → 换名。
//
// 自愈回收（免依赖 gc）：被占时若持有者 DEAD（aliveStateBySid==DEAD）且认领已过启动宽限（claimed_ts 老于
// CLAIM_GRACE_MS，覆盖 claim→writeSelf 之间的活性空窗，防被竞争者误偷）→ preempt 抢占（version+1）后即持有；
// 活/模糊持有者 → 认领失败（调用方换名）。resume（同 sid）→ 幂等返回已持有。
// gc 兜底回收（gcAliasClaims）复用本模块导出的 isClaimReclaimable，扫 AliasStore 清孤儿（含 claim 后崩溃未 writeSelf 者）。
import { getAliasStore } from './storage/index.mjs'
import { aliveStateBySid } from './heartbeat.mjs'

const CLAIM_GRACE_MS = 60_000 // 启动宽限：新认领在此窗口内绝不被回收（覆盖 claim→writeSelf 活性空窗）

// 注册字段是否可回收（端口无关，gc 与自愈共用单一真源）：过启动宽限 + 持有者 sid DEAD。
// 阶段4：按 sid 查存活（aliveStateBySid，内部身份收口 sid），不再按别名聚合（旧 aliveState(alias)）。
export async function isClaimReclaimable(rec, now) {
  const ts = Date.parse(rec.claimed_ts)
  if (!Number.isNaN(ts) && now - ts < CLAIM_GRACE_MS) return false // 启动宽限内：从不回收
  return (await aliveStateBySid(rec.sid)) === 'DEAD'
}

// 原子认领 alias 给 sid。返回 { ok, version }：ok=true=已持有（新认领/resume/抢占死者后重得），version=当前代次；
// ok=false=被活会话占用（换名重试），version=null。version 供调用方传回 writeSelf（self 记录存 version）。
export async function claimAlias(alias, sid, now = Date.now()) {
  const store = getAliasStore()
  const claimed_ts = new Date(now).toISOString()
  for (let i = 0; i < 8; i++) {
    if (await store.claimIfAbsent(alias, { sid, claimed_ts })) return { ok: true, version: 1 } // 新认领 → version 1
    const cur = await store.read(alias)
    if (!cur) continue                               // 刚消失 → 重试 claim
    if (cur.sid === sid) return { ok: true, version: cur.version } // 已是我的（resume）：幂等，保持 version
    if (await isClaimReclaimable(cur, now)) {         // 死者 → version 守卫抢占（version+1）
      const nv = await store.preempt(alias, cur.version, { sid, claimed_ts })
      if (nv != null) return { ok: true, version: nv } // 抢占成功即持有
      continue                                         // 被并发抢占者抢先（version 已变）→ 重试循环
    }
    return { ok: false, version: null }              // 活/模糊他人占用 → 换名
  }
  return { ok: false, version: null }
}

// 在线挑一个能原子认领到的别名：generateAlias 选候选（避开已知在线 + 已试过的）→ claimAlias 确认。
// 返回 { alias, version }。全部失败（极端竞争）→ 回退一个带随机后缀的候选并强行认领（claim 仍原子，最坏也唯一）。
export async function pickAndClaimAlias(generateAlias, onlineAliases, sid, now = Date.now()) {
  const tried = []
  for (let i = 0; i < 16; i++) {
    const cand = generateAlias([...onlineAliases, ...tried])
    const r = await claimAlias(cand, sid, now)
    if (r.ok) return { alias: cand, version: r.version }
    tried.push(cand)
  }
  const fallback = generateAlias([...onlineAliases, ...tried])
  const r = await claimAlias(fallback, sid, now) // best-effort；fallback 含随机后缀，碰撞概率极低
  return { alias: fallback, version: r.version }
}

// 释放本会话的别名认领（仅当前持有者可释）。clean-exit/gc 调用；缺失/非持有 → no-op。
// version 守卫删除：仅当字段 version 仍是当前持有者读到的值才删（被新版本占用则不误删）。
export async function releaseAlias(alias, sid) {
  const store = getAliasStore()
  const cur = await store.read(alias)
  if (cur && cur.sid === sid) await store.releaseIfVersion(alias, cur.version)
}

// 别名 → 当前持有者 sid（寻址解析，§2.1）。读 AliasStore 注册字段的 sid。
// 别名未认领（离线/从未存在）→ null（调用方按现有在线门/targetOffline 处理）。
export async function sidForAlias(alias) {
  return getAliasStore().sidForAlias(alias)
}
