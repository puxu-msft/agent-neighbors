// common/lib/storage/fs/watch.mjs
import { watch as fsWatch, mkdirSync } from 'node:fs'

// 承载 runCondition 全语义：预检 + arm 后复查（闭合 TOCTOU）+ tick（复查谓词 + onTick 早退）+ 超时。
export function createFsWatchPort() {
  return {
    waitForChange({ targets = [], predicate = () => false, onTick = () => null, tickMs = 1000, timeoutMs = 0, signal } = {}) {
      return new Promise((resolve) => {
        let done = false
        const watchers = []
        let tickTimer = null
        let toTimer = null
        const onAbort = () => finish('aborted')
        const finish = (why) => {
          if (done) return
          done = true
          for (const w of watchers) { try { w.close() } catch { /* noop */ } }
          if (tickTimer) clearInterval(tickTimer)
          if (toTimer) clearTimeout(toTimer)
          if (signal) signal.removeEventListener?.('abort', onAbort)
          resolve({ why })
        }
        const check = () => { try { if (predicate()) finish('change') } catch { /* 谓词异常忽略，继续等 */ } }
        try { if (predicate()) return finish('preexisting') } catch { /* noop */ }
        if (signal) { if (signal.aborted) return finish('aborted'); signal.addEventListener?.('abort', onAbort) }
        for (const dir of targets) {
          try { mkdirSync(dir, { recursive: true }); watchers.push(fsWatch(dir, check)) } catch { /* 监听不可用 → 靠 tick 兜底 */ }
        }
        check() // arm 后复查
        if (done) return
        tickTimer = setInterval(() => {
          let early = null
          try { early = onTick() } catch { /* noop */ }
          if (early) return finish(early)
          check() // 兜 inotify 边沿合并 / 非单调谓词
        }, Math.max(100, tickMs))
        if (timeoutMs > 0) toTimer = setTimeout(() => finish('timeout'), timeoutMs)
      })
    },
  }
}
