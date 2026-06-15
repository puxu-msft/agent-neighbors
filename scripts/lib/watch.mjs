// idle-watcher 核心：阻塞监听本会话未读，有未读即结束 → background task 完成 → harness 注入 task-notification 唤醒会话。
// runWatcher 返回 {why} 而非 process.exit，便于测试；进程控制（pidfile/信号/输出）在 watcher-run.mjs。
import { watch as fsWatch, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { broadcastDir, inboxNew, watchDir, watchPidFile, nudgeFile } from './paths.mjs'
import { hasUnread } from './deliver.mjs'

// pidfile 单例验活：pid 存活→true。死/缺/坏 sid 一律 false（kill(pid,0) 抛 ESRCH）。
export function watcherLive(sid) {
  try {
    const pid = parseInt(readFileSync(watchPidFile(sid), 'utf8'), 10)
    if (!Number.isFinite(pid) || pid <= 0) return false
    process.kill(pid, 0)
    return true
  } catch { return false }
}
export function writeWatchPid(sid, pid = process.pid) {
  mkdirSync(watchDir(), { recursive: true })
  writeFileSync(watchPidFile(sid), String(pid))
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

// 监听 inbox/new + broadcast，有未读即 resolve({why})。why ∈ preexisting | fs.watch | timeout。
export function runWatcher(sid, alias, { timeoutMs = 0 } = {}) {
  return new Promise((resolve) => {
    let done = false
    const watchers = []
    let timer = null
    const finish = (why) => {
      if (done) return
      done = true
      for (const w of watchers) { try { w.close() } catch { /* noop */ } }
      if (timer) clearTimeout(timer)
      resolve({ why })
    }
    if (hasUnread(sid, alias)) return finish('preexisting')
    const onChange = () => { if (!done && hasUnread(sid, alias)) finish('fs.watch') }
    for (const dir of [inboxNew(alias), broadcastDir()]) {
      try { mkdirSync(dir, { recursive: true }) } catch { /* noop */ }
      try { watchers.push(fsWatch(dir, onChange)) } catch { /* 平台不支持则退化为 timeout 兜底 */ }
    }
    onChange() // 关闭「首次检查 → arm」之间的 TOCTOU 窗口
    if (timeoutMs > 0) timer = setTimeout(() => finish('timeout'), timeoutMs)
  })
}
