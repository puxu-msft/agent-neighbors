// idle-watcher 核心：阻塞监听本会话未读，有未读即结束 → background task 完成 → harness 注入 task-notification 唤醒会话。
// runWatcher 返回 {why} 而非 process.exit，便于测试；进程控制（pidfile/信号/输出）在 watcher-run.mjs。
// fs.watch 监听循环已下沉至 WatchPort（storage/fs/watch.mjs）；本模块只做语义编排（why 映射 + orphan-guard + ambient beat）与 pidfile 单例。
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { broadcastDir, inboxNew, watchDir, watchPidFile, nudgeFile, locksDir } from './paths.mjs'
import { hasUnread } from './deliver.mjs'
import { waitsWouldWake } from './waits.mjs'
import { activeSessions, registryLooksStale } from './sessions.mjs'
import { getWatchPort } from './storage/index.mjs'
import { beat } from './heartbeat.mjs'

// 父会话离线后 idle watcher 的自终止巡检间隔（连续 2 拍判离线方退出，防注册表瞬时抖动误杀活会话）。
const ORPHAN_CHECK_MS = 60000

// pidfile 内容：本机标识 + pid（machineId 机器作用域，§11）。旧格式（纯数字）向后兼容：无 machineId 视为本机。
function readPidfile(sid) {
  const raw = readFileSync(watchPidFile(sid), 'utf8').trim()
  try {
    const o = JSON.parse(raw)
    if (o && typeof o === 'object') return { pid: o.pid, machineId: o.machineId ?? hostname() }
  } catch { /* 退化到旧纯数字格式 */ }
  return { pid: parseInt(raw, 10), machineId: hostname() } // 旧格式：当作本机
}

// pidfile 单例验活（§11 机器作用域）：仅当 machineId===本机 且 pid 存活才算"本机有活 watcher"。
// 异机 pidfile（跨机同 repoKey）一律视为 NOT-live-locally → 本机仍可认领自己的 watcher（保单机单例语义）。
// 死/缺/坏 sid 一律 false（kill(pid,0) 抛 ESRCH）。
export function watcherLive(sid) {
  try {
    const { pid, machineId } = readPidfile(sid)
    if (machineId !== hostname()) return false // 异机持有者：对本机不算 live
    if (!Number.isFinite(pid) || pid <= 0) return false
    process.kill(pid, 0)
    return true
  } catch { return false }
}
// 原子认领单例 pidfile（O_EXCL）：空→true 并写入本 {machineId,pid}；被本机存活持有者占用→false（认输，跳过重复武装）；
// 持有者已死/异机/坏→夺取（unlink 后再 wx，O_EXCL 仍仲裁并发夺取，至多一人成功）。
// 闭合「watcherLive 检查 → 写入」的 check-then-act 竞态（曾致同会话重复 ambient watcher）。
export function claimWatchPid(sid, pid = process.pid) {
  mkdirSync(watchDir(), { recursive: true })
  const content = JSON.stringify({ machineId: hostname(), pid })
  try {
    writeFileSync(watchPidFile(sid), content, { flag: 'wx' })
    return true
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
    if (watcherLive(sid)) return false // 本机存活持有者 → 认输（异机/死持有者 watcherLive=false → 走夺取）
    try { rmSync(watchPidFile(sid)) } catch { /* 并发夺取者已删 */ }
    try { writeFileSync(watchPidFile(sid), content, { flag: 'wx' }); return true } catch { return false }
  }
}
export function clearWatchPid(sid) { try { rmSync(watchPidFile(sid)) } catch { /* 已不在 */ } }

// 提醒节流：距上次超过 everyMs 才返回 true 并打点；避免每次 PostToolUse 刷屏 re-arm 提醒。
export function shouldNudge(sid, everyMs = 300000) {
  try {
    const f = nudgeFile(sid)
    let stale = true
    try { stale = (Date.now() - statSync(f).mtimeMs) > everyMs } catch { stale = true }
    if (!stale) return false
    mkdirSync(watchDir(), { recursive: true })
    writeFileSync(f, String(Date.now()))
    return true
  } catch { return false }
}

// 通用条件 watcher 核（业务无关）：委托 WatchPort.waitForChange 监听 watchDirs，predicate 真即结束；可选周期 tick 驱动早退/打拍。
// 映射 port why → 旧契约：preexisting→whyPreexisting；change→whyMet；timeout→timeout；onTick 早退串→原样透传。
// why：预先满足→whyPreexisting；事件/tick 复查满足→whyMet；超时→timeout；onTick 返回非空→该值（早退）。
export async function runCondition(sid, {
  watchDirs = [], predicate, timeoutMs = 0, tickMs = 0, onTick,
  whyPreexisting = 'preexisting', whyMet = 'met',
} = {}) {
  const { why } = await getWatchPort().waitForChange({
    targets: watchDirs, predicate, onTick, tickMs, timeoutMs,
  })
  if (why === 'preexisting') return { why: whyPreexisting }
  if (why === 'change') return { why: whyMet }
  if (why === 'timeout') return { why: 'timeout' }
  return { why } // onTick 早退串（session-gone/responder-gone/...）原样透传
}

// 父会话是否仍在线（PID 注册表存活）；注册表疑似失效时保守视为在线，不误杀活会话的 watcher。
// 同步快路径（activeSessions 扫本机注册表）——orphan-guard 的本机即时判定。
function sessionOnline(sid) {
  if (activeSessions().some((s) => s.sessionId === sid)) return true
  return registryLooksStale()
}

// ambient idle 唤醒（unread）：构建在 runCondition 上。低频 orphan-guard tick（默认 60s）使父会话离线后
// 自终止回收孤儿——idle 仍近零开销（每分钟一次轻量注册表查 + 顺带兜 fs.watch 漏边沿）。
// §6b：ambient watcher 的 onTick 顺带刷本会话心跳（state=waiting），使纯靠 ambient 的空闲会话在 beat-based liveness 下保持新鲜。
// waitDeps（hook 模式 idle-rewake 传入 {lockFree,hasReply,hasFromAfter}）：复合谓词额外纳入 .waits 的 reply/lock-free 唤醒，
// 并把 locksDir 加入监听（lock 释放即触发复查）。agent 路径（watcher-run）不传 → null → 退化为纯 ambient 未读，byte-identical。
export function runWatcher(sid, alias, { timeoutMs = 0, orphanCheckMs = ORPHAN_CHECK_MS, waitDeps = null } = {}) {
  let strikes = 0
  const watchDirs = [inboxNew(alias), broadcastDir()]
  if (waitDeps) watchDirs.push(locksDir())
  return runCondition(sid, {
    watchDirs,
    predicate: async () => (await hasUnread(sid, alias)) || (waitDeps ? await waitsWouldWake(sid, alias, waitDeps) : false),
    timeoutMs, tickMs: orphanCheckMs,
    onTick: async () => {
      await beat(sid, 'waiting')                       // §6b ambient 心跳：每拍刷新本会话存活
      strikes = sessionOnline(sid) ? 0 : strikes + 1   // orphan-guard：连续 2 拍离线 → 自终止
      return strikes >= 2 ? 'session-gone' : null
    },
    whyPreexisting: 'preexisting', whyMet: 'fs.watch',
  })
}
