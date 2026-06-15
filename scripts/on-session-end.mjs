// SessionEnd：会话结束时优雅终止本会话 ambient watcher（SIGTERM→exit 0），把终态从 killed 降为 completed。
// A 方案：降噪非真零——harness 仍为已跟踪任务渲染终态卡片（真零需"退出时无常驻任务"）。
// 只按 pidfile 精确 SIGTERM 记录在案的 ambient watcher pid——**不做 /proc 宽匹配扫描**（曾误杀任何
// cmdline 含 "watcher-run.mjs"+sid 的进程，如一条 grep）。transient watcher 由 watcher-run 的全模式
// 信号处理在 harness teardown SIGTERM 时自行优雅退出。
import { watchPidFile } from './lib/paths.mjs'
import { readStdin } from './lib/stdin.mjs'
import { readFileSync, rmSync } from 'node:fs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)

try {
  const pid = parseInt(readFileSync(watchPidFile(sid), 'utf8'), 10)
  if (Number.isInteger(pid) && pid > 0) { try { process.kill(pid, 'SIGTERM') } catch { /* 已不在 */ } }
} catch { /* 无 pidfile */ }
try { rmSync(watchPidFile(sid), { force: true }) } catch { /* noop */ }
process.exit(0)
