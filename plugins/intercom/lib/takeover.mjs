// lib/takeover.mjs
// 别名接管（takeover）域逻辑（spec docs/archive/specs/2026-06-25-alias-takeover-design.md §3.1）。
// 把一个**离线持有**的别名重指到一个**在线**会话 toSid，使未来 send(to=alias) 路由到它。**仅重路由、零迁移**：
// 过去消息留老 sid 信箱（query(as=old_sid) 读）；丢名者的 names HASH 残留由其自己 resume 时 reaffirm 失败 HDEL 清。
//
// 谓词（§3.1）：① 持有者 offline（aliveStateBySid===DEAD）——默认还须过 60s 启动宽限（isClaimReclaimable，
// 挡夺一个 beat 暂陈旧的健康/bootstrap 会话），`force=true` 越宽限（操作者显式断言「确已死」）；② to 必须在线
// （否则把名指向死 sid = 又造黑洞）。self-takeover（to==当前持有者）→ no-op。单发不循环（CAS miss 重读重判一次）。
import { getAliasStore, getSessionStore } from './storage/index.mjs'
import { aliveStateBySid } from './heartbeat.mjs'
import { isClaimReclaimable } from './alias-claim.mjs'

export const NAME_CAP = 4 // 持名上限（spec §7）：非 force 时一个 sid 最多持 4 名（force 无上限）。约束来自 resume 的 O(names) CAS 扇出。

// 持有者是否可被接管：force → 仅 DEAD（越宽限）；否则 DEAD + 过启动宽限（isClaimReclaimable）。
async function holderTakeable(holderRec, force, now) {
  if (force) return (await aliveStateBySid(holderRec.sid)) === 'DEAD'
  return isClaimReclaimable(holderRec, now) // DEAD 且过 60s 宽限
}

// 接管 alias 给 toSid。`by`=发起者 sid（服务器注入,审计/族谱）。
// 返回（供 handler 渲染）：
//   { ok:true, outcome:'taken'|'transferred'|'claimed'|'noop', alias, toSid, version }
//   { ok:false, reason:'to_offline'|'holder_active'|'race' }
// source 三态：to==by（自己接管）→ 'taken'；to≠by（替第三方接管）→ 'transferred'；写入 names 元数据。
export async function takeoverAlias({ alias, toSid, by, force = false }, now = Date.now()) {
  const store = getAliasStore()
  const sessions = getSessionStore()
  // ② to 在线门（硬前置）：把名指向死 sid = 又造黑洞。
  if ((await aliveStateBySid(toSid)) !== 'ONLINE') return { ok: false, reason: 'to_offline' }
  // 持名上限（spec §7）：非 force 时 toSid 已持 >= NAME_CAP 名且本次是「新增名」则拒（force 无上限）。
  // 已持有该名（noop/补登）不算新增、不受限。
  if (!force) {
    const held = await sessions.getNames(toSid)
    if (Object.keys(held).length >= NAME_CAP && !held[alias]) return { ok: false, reason: 'cap_exceeded' }
  }
  const claimed_ts = new Date(now).toISOString()
  const source = by === toSid ? 'taken' : 'transferred'
  const writeName = async (version) =>
    sessions.setName(toSid, alias, { acquired_ts: claimed_ts, source, by, version })
  // 单发不循环：CAS miss（preempt/claim 被并发改）→ 重读重判一次（attempt<2），再失败即 race。
  for (let attempt = 0; attempt < 2; attempt++) {
    const holder = await store.read(alias)
    if (!holder) {
      // 字段缺失（从未认领 / 被 GC 清）→ 退化 claimIfAbsent 为 toSid（§3.1）。
      if (await store.claimIfAbsent(alias, { sid: toSid, claimed_ts, by })) {
        await writeName(1)
        return { ok: true, outcome: 'claimed', alias, toSid, version: 1 }
      }
      continue // 竞态：刚被别人 claim → 重读重判
    }
    if (holder.sid === toSid) {
      // self/已持有 → no-op（不 preempt、不写族谱）；确保 names 有该名（幂等补登）。
      // 补登用 source:system、by=持有者自己——该名本就是目标自有,绝不拿本次接管的 taken/transferred 误标其来源。
      if (!(await sessions.hasName(toSid, alias))) {
        await sessions.setName(toSid, alias, { acquired_ts: claimed_ts, source: 'system', by: holder.sid, version: holder.version })
      }
      return { ok: true, outcome: 'noop', alias, toSid, version: holder.version }
    }
    if (!(await holderTakeable(holder, force, now))) {
      // 持有者在线 / 宽限内未 force → 拒（提示可 force）。
      return { ok: false, reason: 'holder_active' }
    }
    const nv = await store.preempt(alias, holder.version, { sid: toSid, claimed_ts, by })
    if (nv != null) {
      await writeName(nv)
      return { ok: true, outcome: source, alias, toSid, version: nv }
    }
    // preempt CAS miss（持有者 version 被并发改）→ 重读重判（单次）。
  }
  return { ok: false, reason: 'race' }
}
