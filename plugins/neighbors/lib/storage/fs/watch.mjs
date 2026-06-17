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
        // predicate/onTick 可为 async：一律 await（await 非 Promise 亦安全），与 runCondition 旧契约一致。
        const check = async () => { try { if (!done && await predicate()) finish('change') } catch { /* 谓词异常忽略，继续等 */ } }
        // 武装序列含 await（async predicate）；裹进 async IIFE 而非把 executor 设 async，避免吞掉拒绝。
        const arm = async () => {
          try { if (await predicate()) return finish('preexisting') } catch { /* noop */ }
          if (done) return
          if (signal) { if (signal.aborted) return finish('aborted'); signal.addEventListener?.('abort', onAbort) }
          for (const dir of targets) {
            try { mkdirSync(dir, { recursive: true }); watchers.push(fsWatch(dir, check)) } catch { /* 监听不可用 → 靠 tick 兜底 */ }
          }
          await check() // arm 后复查
          if (done) return
          tickTimer = setInterval(async () => {
            if (done) return
            let early = null
            try { early = await onTick() } catch { /* noop */ }
            if (early) return finish(early)
            await check() // 兜 inotify 边沿合并 / 非单调谓词
          }, Math.max(100, tickMs))
          if (timeoutMs > 0) toTimer = setTimeout(() => finish('timeout'), timeoutMs)
        }
        arm()
      })
    },
  }
}
