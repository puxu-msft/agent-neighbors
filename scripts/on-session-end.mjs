// SessionEnd：会话结束时优雅终止本会话武装的 watcher（SIGTERM→exit 0 → harness 记 completed 而非 killed）。
// A 方案降噪，非真零——harness 仍会为已跟踪任务渲染终态卡片，但措辞从 killed/stopped 降为 completed。
import { watchPidFile } from './lib/paths.mjs'
import { readStdin } from './lib/stdin.mjs'
import { readFileSync, rmSync, readdirSync } from 'node:fs'

const input = JSON.parse((await readStdin()) || '{}')
const sid = input.session_id
if (!sid) process.exit(0)

// 1) ambient watcher：经 pidfile 优雅 SIGTERM + 清理
try {
  const pid = parseInt(readFileSync(watchPidFile(sid), 'utf8'), 10)
  if (Number.isInteger(pid) && pid > 0) { try { process.kill(pid, 'SIGTERM') } catch { /* 已不在 */ } }
  rmSync(watchPidFile(sid), { force: true })
} catch { /* 无 pidfile */ }

// 2) best-effort：扫 /proc 找本 sid 的所有 watcher-run（含未写 pidfile 的 transient），优雅 SIGTERM
try {
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    let cmd
    try { cmd = readFileSync(`/proc/${name}/cmdline`, 'utf8') } catch { continue }
    if (cmd.includes('watcher-run.mjs') && cmd.includes(sid)) {
      try { process.kill(Number(name), 'SIGTERM') } catch { /* noop */ }
    }
  }
} catch { /* /proc 不可用（非 Linux）→ 跳过 */ }
process.exit(0)
