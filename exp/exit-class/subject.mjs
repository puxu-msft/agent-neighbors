// exit-class 决定性实验·被测主体：真实形态 watcher 克隆。
// 与真 watcher 同构：经 volta `node` 武装（harness 跟踪）、写**真实会话 pidfile**（于是 on-session-end
// 会在 SessionEnd 按 pid SIGTERM 本进程，复刻真 watcher 同时承受的两条信号：on-session-end 定向 SIGTERM
// + harness 拆除停止任务）。唯一增量：SIGTERM/INT/HUP 处理器**先把"caught <sig> exit 0 @ts"落盘、再 exit(0)**，
// 使一次真实拆除里能分开测两个量——harness 标签（通知）× 叶子退出实情（本日志）。
import { writeFileSync, appendFileSync, rmSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { watchPidFile, watchDir } from '../../scripts/lib/paths.mjs'

const sid = process.argv[2]
const logFile = process.argv[3]
if (!sid || !logFile) { console.error('usage: subject.mjs <sid> <logFile>'); process.exit(2) }

const log = (m) => { try { mkdirSync(dirname(logFile), { recursive: true }); appendFileSync(logFile, `${m} @${new Date().toISOString()}\n`) } catch { /* noop */ } }

// 冒充该会话的 watcher：写真实会话 pidfile → on-session-end 在 SessionEnd 会按此 pid SIGTERM 本进程。
const pf = watchPidFile(sid)
try { mkdirSync(watchDir(), { recursive: true }); writeFileSync(pf, String(process.pid)) } catch (e) { log(`pidfile-write-fail ${e.message}`) }

log(`start pid=${process.pid} ppid=${process.ppid} pidfile=${pf}`)
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => { log(`caught=${sig} exit=0`); try { rmSync(pf) } catch { /* noop */ } process.exit(0) })
}
setInterval(() => {}, 1e9) // 阻塞存活，确保拆除时仍是"活着的已跟踪任务"
