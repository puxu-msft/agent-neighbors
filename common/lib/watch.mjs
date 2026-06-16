// idle-watcher 核心：阻塞监听本会话未读，有未读即结束 → background task 完成 → harness 注入 task-notification 唤醒会话。
// runWatcher 返回 {why} 而非 process.exit，便于测试；进程控制（pidfile/信号/输出）在 watcher-run.mjs。
import { watch as fsWatch, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { broadcastDir, inboxNew, watchDir, watchPidFile, nudgeFile } from './paths.mjs'
import { hasUnread } from './deliver.mjs'
import { activeSessions, registryLooksStale } from './sessions.mjs'

// 父会话离线后 idle watcher 的自终止巡检间隔（连续 2 拍判离线方退出，防注册表瞬时抖动误杀活会话）。
const ORPHAN_CHECK_MS = 60000

// pidfile 单例验活：pid 存活→true。死/缺/坏 sid 一律 false（kill(pid,0) 抛 ESRCH）。
export function watcherLive(sid) {
  try {
    const pid = parseInt(readFileSync(watchPidFile(sid), 'utf8'), 10)
    if (!Number.isFinite(pid) || pid <= 0) return false
    process.kill(pid, 0)
    return true
  } catch { return false }
}
// 原子认领单例 pidfile（O_EXCL）：空→true 并写入本 pid；被存活持有者占用→false（认输，跳过重复武装）；
// 持有者已死/坏→夺取（unlink 后再 wx，O_EXCL 仍仲裁并发夺取，至多一人成功）。
// 闭合「watcherLive 检查 → 写入」的 check-then-act 竞态（曾致同会话重复 ambient watcher）。
export function claimWatchPid(sid, pid = process.pid) {
  mkdirSync(watchDir(), { recursive: true })
  try {
    writeFileSync(watchPidFile(sid), String(pid), { flag: 'wx' })
    return true
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
    if (watcherLive(sid)) return false
    try { rmSync(watchPidFile(sid)) } catch { /* 并发夺取者已删 */ }
    try { writeFileSync(watchPidFile(sid), String(pid), { flag: 'wx' }); return true } catch { return false }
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

// 通用条件 watcher 核（业务无关）：监听 watchDirs，predicate 真即结束；可选周期 tick 驱动早退/打拍。
// why：预先满足→whyPreexisting；事件/tick 复查满足→whyMet；超时→timeout；onTick 返回非空→该值（早退）。
export function runCondition(sid, {
  watchDirs = [], predicate, timeoutMs = 0, tickMs = 0, onTick,
  whyPreexisting = 'preexisting', whyMet = 'met',
} = {}) {
  return new Promise((resolve) => {
    let done = false
    const watchers = []
    let timer = null, ticker = null
    const finish = (why) => {
      if (done) return
      done = true
      for (const w of watchers) { try { w.close() } catch { /* noop */ } }
      if (timer) clearTimeout(timer)
      if (ticker) clearInterval(ticker)
      resolve({ why })
    }
    const arm = async () => {
      if (await predicate()) return finish(whyPreexisting)
      const onChange = async () => { if (!done && await predicate()) finish(whyMet) }
      for (const dir of watchDirs) {
        try { mkdirSync(dir, { recursive: true }) } catch { /* noop */ }
        try { watchers.push(fsWatch(dir, onChange)) } catch { /* 平台不支持则退化为 tick/timeout 兜底 */ }
      }
      onChange() // arm 后复查，闭合「首次检查 → arm」TOCTOU 窗口
      if (tickMs > 0 && onTick) {
        ticker = setInterval(async () => {
          if (done) return
          const why = await onTick()      // 早退判定（responder-gone/holder-gone）+ 打拍副作用
          if (why) return finish(why)
          onChange()                // tick 也复查 predicate，兜 inotify 边沿合并 / 非单调谓词
        }, tickMs)
      }
      if (timeoutMs > 0) timer = setTimeout(() => finish('timeout'), timeoutMs)
    }
    arm()
  })
}

// 父会话是否仍在线（PID 注册表存活）；注册表疑似失效时保守视为在线，不误杀活会话的 watcher。
function sessionOnline(sid) {
  if (activeSessions().some((s) => s.sessionId === sid)) return true
  return registryLooksStale()
}

// ambient idle 唤醒（unread）：构建在 runCondition 上。低频 orphan-guard tick（默认 60s）使父会话离线后
// 自终止回收孤儿——idle 仍近零开销（每分钟一次轻量注册表查 + 顺带兜 fs.watch 漏边沿）。
export function runWatcher(sid, alias, { timeoutMs = 0, orphanCheckMs = ORPHAN_CHECK_MS } = {}) {
  let strikes = 0
  return runCondition(sid, {
    watchDirs: [inboxNew(alias), broadcastDir()],
    predicate: () => hasUnread(sid, alias),
    timeoutMs, tickMs: orphanCheckMs,
    onTick: () => { strikes = sessionOnline(sid) ? 0 : strikes + 1; return strikes >= 2 ? 'session-gone' : null },
    whyPreexisting: 'preexisting', whyMet: 'fs.watch',
  })
}
