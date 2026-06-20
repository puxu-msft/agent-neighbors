// transient lock/reply 等待记录：默认 hook 模式下，handler（MCP server / send-core，有 CLAUDE_CODE_SESSION_ID）
// 写入 .waits/<sid>/<id>.json，idle-rewake 的复合 asyncRewake 谓词读取并据此判定唤醒、超期 GC。
// 纯存储 + 注入式判定（waitMet 接受 deps，便于单测、避免硬耦合 locks/deliver）。
// 仅依赖 common/lib（node:-only），install-by-copy 安全。
import { readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJson, readJson } from './store.mjs'
import { waitsSessionDir, waitFile, waitResolvedDir, waitResolvedFile } from './paths.mjs'
import { idleWakeMode, maxTransientWatchers, lockWaitTimeout, requestDefaultTimeout } from './config.mjs'

// 合法 wait 记录：字符串 id、字符串 kind、数值 deadline（绝对 epoch ms，handler 算好写入，hook 不重算）。
function isWait(w) { return !!w && typeof w.id === 'string' && typeof w.kind === 'string' && typeof w.deadline === 'number' }

// 写入/覆盖一条 wait（同 id 幂等重武装）。deadline 由调用方（handler）算好传入。
export async function writeWait(sid, wait) {
  if (!isWait(wait)) throw new Error('wait 须含字符串 id/kind 与数值 deadline')
  atomicWriteJson(waitFile(sid, wait.id), wait)
}

// 读本会话全部 wait（滤 .resolved 子目录、tmp、畸形）。无目录 → 空数组。
export async function readWaits(sid) {
  let names
  try { names = readdirSync(waitsSessionDir(sid)) } catch { return [] }
  const dir = waitsSessionDir(sid)
  const out = []
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    const w = readJson(join(dir, n))
    if (isWait(w)) out.push(w)
  }
  return out
}

// 删除单条 wait（不存在静默）。满足/过期后由 idle-rewake 调用（先写 resolved 标记再删，崩溃则安全重触发）。
export async function removeWait(sid, id) {
  try { unlinkSync(waitFile(sid, id)) } catch { /* 不存在忽略 */ }
}

// 删除已过期（deadline<=now）的 wait，返回被删 id。每次 hook 运行 prune + SessionStart 兜底，防记录堆积。
export async function pruneWaits(sid, now = Date.now()) {
  const removed = []
  for (const w of await readWaits(sid)) {
    if (w.deadline <= now) { await removeWait(sid, w.id); removed.push(w.id) }
  }
  return removed
}

// 写 lock-free 唤醒呈现标记：.resolved/<id>.json（含 id 便于 drain 后定位）。
// lock-free 满足无消息可推，靠此标记 + PostToolUse 注入 re-acquire 指引（先写标记→再删 wait 保证不丢）。
export async function writeResolved(sid, id, payload) {
  atomicWriteJson(waitResolvedFile(sid, id), { id, ...payload })
}

// 排空 .resolved 标记（读后删，仅注入一次）。on-post-tool-use 调用。
export async function drainResolved(sid) {
  let names
  try { names = readdirSync(waitResolvedDir(sid)) } catch { return [] }
  const dir = waitResolvedDir(sid)
  const out = []
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    const r = readJson(join(dir, n))
    if (r) out.push(r)
    try { unlinkSync(join(dir, n)) } catch { /* noop */ }
  }
  return out
}

// 单条 wait 是否满足。deps={lockFree,hasReply,hasFromAfter} 注入（便于单测、解耦 locks/deliver）。
// reply：先看 hasReply（reply_to 命中，shortRef 归一）；未中且有 responder 时容错 hasFromAfter（应答方未线程化）。
// broadcast 期待回应无 responder 兜底 → 仅靠 hasReply（by-design，见 spec §3）。
// 信箱按 sid keyed（§2.1）：reply 类谓词读本会话自己的信箱，传 sid（非 alias）；lock-free 谓词仍按 alias（持有者展示名）。
export async function waitMet(wait, sid, alias, deps) {
  if (wait.kind === 'lock-free') {
    const ns = wait.ns ?? 'path'
    if (await deps.lockFree(ns, wait.resource)) return true // 锁释放（notify=all / 普通 release / reclaim）
    return deps.lockHeldByMe ? !!(await deps.lockHeldByMe(ns, wait.resource, alias)) : false // 锁交接给我（notify=one handoff，F1）
  }
  if (wait.kind === 'reply') {
    if (await deps.hasReply(sid, wait.reqId)) return true
    return wait.responder ? !!(await deps.hasFromAfter(sid, wait.responder, wait.sinceId)) : false
  }
  return false
}

// 复合谓词：任一未过期 wait 当前满足。idle-rewake 用 hasUnread(...)||anyWaitMet(...) 决定 exit 2。
// 过期（deadline<=now）的 wait 不计（防永久唤醒；由 pruneWaits 清理）。
export async function anyWaitMet(sid, alias, deps, now = Date.now()) {
  for (const w of await readWaits(sid)) {
    if (w.deadline <= now) continue
    if (await waitMet(w, sid, alias, deps)) return true
  }
  return false
}

// idle-rewake 唤醒谓词（runWatcher 复合 predicate）：任一未过期 wait 满足，或任一 wait 过期（需提示）。
// lock-free 过期 → 提示可再试；reply 过期 → 提示超时自行决定（对称 agent watcher-run 超时也唤醒，消灭 hang-forever）。
export async function waitsWouldWake(sid, alias, deps, now = Date.now()) {
  for (const w of await readWaits(sid)) {
    if (w.deadline <= now) return true
    if (await waitMet(w, sid, alias, deps)) return true
  }
  return false
}

// 是否有未过期的 lock-free wait（channel 让位优先级：有则不让位——channel 永不投递 lock-free，无消息可推）。
export async function hasLockWait(sid, now = Date.now()) {
  for (const w of await readWaits(sid)) if (w.kind === 'lock-free' && w.deadline > now) return true
  return false
}

// 退出收尾：对每个满足/过期的 wait 写 resolved 标记 → 删 wait → 汇总 woke（是否应 exit 2）。
// 顺序保证：先写标记再删 wait（崩溃则重触发=安全双发，绝不丢）。
// lock-free 满足/过期、reply 过期 → 写 .resolved（无消息可推，靠标记呈现）；reply 满足 → 回复是真未读，
// 靠 PostToolUse 注入故只置 woke、不写标记。所有满足/过期一律 woke（reply 超时也唤醒，对齐 agent watcher-run）。
export async function settleWaits(sid, alias, deps, now = Date.now()) {
  let woke = false
  for (const w of await readWaits(sid)) {
    const expired = w.deadline <= now
    // lock-free：区分"锁交接给我(handed)"与"锁释放(maybe-free)"——heldByMe 优先（被交接者已持锁，非去重抢）。
    let met = false, lockOutcome = null
    if (!expired) {
      if (w.kind === 'lock-free') {
        const ns = w.ns ?? 'path'
        if (deps.lockHeldByMe && (await deps.lockHeldByMe(ns, w.resource, alias))) { met = true; lockOutcome = 'handed' }
        else if (await deps.lockFree(ns, w.resource)) { met = true; lockOutcome = 'maybe-free' }
      } else { met = await waitMet(w, sid, alias, deps) }
    }
    if (!expired && !met) continue
    if (w.kind === 'lock-free') {
      await writeResolved(sid, w.id, { resource: w.resource, ns: w.ns, outcome: met ? lockOutcome : 'timeout' })
    } else if (w.kind === 'reply' && !met) {
      await writeResolved(sid, w.id, { reqId: w.reqId, responder: w.responder, outcome: 'timeout' })
    }
    woke = true
    await removeWait(sid, w.id)
  }
  return { woke }
}

// ── handler 武装决策（MCP server / send-core 用；两进程均有 CLAUDE_CODE_SESSION_ID env） ──

// MCP server 进程注入的本会话 sid（缺失/空 → null → 调用方回退 agent 文案，不写错址 wait）。
export function sessionId() { return process.env.CLAUDE_CODE_SESSION_ID || null }

// 是否走 hook 模式自动武装，并给出原因（供订阅区分"cap 满→拒"与"agent 模式→回退手动武装"，F7）：
//   'ok'      → 可 hook 武装
//   'agent'   → 非 hook 模式（用户用 agent watcher-run，回退手动武装指令，非失败）
//   'no-sid'  → 无 sid（不能写 .waits）
//   'cap'     → 已达每会话 maxTransientWatchers 上限（hook 模式下的真失败：订阅应拒，不留"能被交接但醒不来"的悬空订阅）
export async function hookWaitReason(sid) {
  if (idleWakeMode() !== 'hook') return 'agent'
  if (!sid) return 'no-sid'
  const cap = maxTransientWatchers()
  if (cap > 0 && (await readWaits(sid)).length >= cap) return 'cap'
  return 'ok'
}
// 是否走 hook 模式自动武装：hook 模式（默认）+ sid 可得 + 未超每会话 cap（maxTransientWatchers）。
// 否则调用方回退 agent watcher-run 文案（byte-unchanged，已 live 验证）。
export async function canArmHookWait(sid) { return (await hookWaitReason(sid)) === 'ok' }

// 武装 lock-free wait（hook 模式）：写 .waits 记录，deadline=now+lockWaitTimeout（handler 算好、hook 不重算）。
// ns 随记录持久化（升级前旧记录无 ns，waitMet 读时默认 'path'）。不可武装 → {armed:false, reason}（调用方据 reason 拼文案/决定是否记录订阅）。
export async function armLockWait(sid, { id, ns, resource, from }, now = Date.now()) {
  const reason = await hookWaitReason(sid)
  if (reason !== 'ok') return { armed: false, reason }
  const deadline = now + lockWaitTimeout() * 1000
  await writeWait(sid, { id, kind: 'lock-free', ns, resource, deadline, from })
  return { armed: true, deadline }
}

// 武装 reply wait（hook 模式）：deadline=now+requestDefaultTimeout；点对点带 responder/sinceId（容错应答方未线程化）。
export async function armReplyWait(sid, { id, reqId, responder, sinceId }, now = Date.now()) {
  if (!(await canArmHookWait(sid))) return { armed: false }
  const deadline = now + requestDefaultTimeout() * 1000
  const w = { id, kind: 'reply', reqId, deadline }
  if (responder) { w.responder = responder; w.sinceId = sinceId }
  await writeWait(sid, w)
  return { armed: true, deadline }
}
