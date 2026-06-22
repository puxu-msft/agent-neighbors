// common/lib/storage/redis/watch.mjs
// WatchPort 的 Redis 适配器（spec §4.4：keyspace 通知 + 轮询兜底 + SUBSCRIBE 复查）。
//
// 设计要点：
//   - 轮询兜底（POLL BACKBONE，恒开）：单凭它即满足 watch 契约。与 FS 适配器同构的 tick 逻辑——
//     预检谓词（真→'preexisting'）；setInterval(max(100,tickMs)) 跑 onTick（真值串→早退）再复查
//     谓词（真→'change'）；setTimeout(timeoutMs>0)→'timeout'；abort→'aborted'。done 守卫单次 resolve。
//   - keyspace 优化（KEYSPACE OPTIMIZATION，尽力而为）：若给了 targets（Redis 键名），用一条
//     独立 pub/sub 连接（client.duplicate()——pub/sub 须专用连接）订阅 keyspace 通知
//     （__keyspace@<db>__:<key>，db 由 URL 解析），先 best-effort CONFIG SET notify-keyspace-events 'KEA'。
//     收到通知→复查谓词→真则 'change'。SUBSCRIBE 后立即复查一次，闭合「变更落在预检与订阅之间」的窗口。
//     轮询 tick 始终保持运行（兜住漏掉/边沿丢失的通知与断连）。
//   - resolve-once + 完整清理：单一 finish(why) 由 done 守卫；清 interval/timeout、移除 abort 监听、
//     退订并 quit 复制出的 pub/sub 连接。通知与 tick 并发触发也不会双 resolve（都走 finish，done 胜出）。
//   - why 映射同 FS：preexisting / change / timeout / aborted / onTick 返回串。
//
// targets 语义（Redis）：要订阅的键名（wirer 传 Redis 键）。空 targets → 纯轮询（仍正确）。
// 谓词不透明（真正的「是否变了」判定，由调用方/契约提供）。
import { getRedisClient, keyspaceChannelPrefix } from './conn.mjs'

export function createRedisWatchPort() {
  return {
    waitForChange({ targets = [], predicate = () => false, onTick = () => null, tickMs = 1000, timeoutMs = 0, signal } = {}) {
      return new Promise((resolve) => {
        let done = false
        let tickTimer = null
        let toTimer = null
        let sub = null // 复制出的 pub/sub 连接（best-effort；失败则纯轮询）
        const onAbort = () => finish('aborted')

        const finish = (why) => {
          if (done) return
          done = true
          if (tickTimer) clearInterval(tickTimer)
          if (toTimer) clearTimeout(toTimer)
          if (signal) signal.removeEventListener?.('abort', onAbort)
          // 退订并断开 pub/sub 连接（不阻塞 resolve；清理失败忽略，避免泄漏连接）。
          if (sub) {
            const s = sub
            sub = null
            ;(async () => {
              try { await s.unsubscribe() } catch { /* noop */ }
              try { await s.pUnsubscribe() } catch { /* noop */ }
              try { await s.quit() } catch { /* noop */ }
            })()
          }
          resolve({ why })
        }

        // 谓词可为 async：一律 await（await 非 Promise 亦安全）。谓词异常忽略，继续等。
        const check = async () => { try { if (!done && await predicate()) finish('change') } catch { /* noop */ } }

        const arm = async () => {
          // 预检：真→preexisting（无需建任何连接/订阅）。
          try { if (await predicate()) return finish('preexisting') } catch { /* noop */ }
          if (done) return
          if (signal) { if (signal.aborted) return finish('aborted'); signal.addEventListener?.('abort', onAbort) }

          // —— keyspace 优化（尽力而为）：仅在有 targets 时尝试 —— //
          if (targets.length) {
            try {
              const base = await getRedisClient()
              // best-effort：开启 keyspace 事件通知（'KEA'＝全类全事件）；失败则纯靠轮询。
              try { await base.configSet('notify-keyspace-events', 'KEA') } catch { /* 靠轮询 */ }
              // pub/sub 须专用连接：复制并独立连接。
              sub = base.duplicate()
              sub.on('error', () => {}) // 防未捕获 error 事件
              await sub.connect()
              // 收到任一目标键的通知 → 复查谓词。
              const onNotif = () => { check() }
              for (const key of targets) {
                // __keyspace@<db>__:<key> ＝ 该键上发生事件的通道（db 由 URL 解析，见 keyspaceChannelPrefix）。
                await sub.subscribe(`${keyspaceChannelPrefix()}${key}`, onNotif)
              }
              if (done) return
              // SUBSCRIBE 后立即复查一次：闭合预检与订阅之间的变更窗口。
              await check()
              if (done) return
            } catch {
              // 订阅链路任何失败 → 丢弃 pub/sub，纯靠轮询兜底（仍满足契约）。
              if (sub) { try { await sub.quit() } catch { /* noop */ } sub = null }
            }
          }

          // —— 轮询兜底（恒开）：契约的正确性保证 —— //
          tickTimer = setInterval(async () => {
            if (done) return
            let early = null
            try { early = await onTick() } catch { /* noop */ }
            if (early) return finish(early)
            await check()
          }, Math.max(100, tickMs))
          if (timeoutMs > 0) toTimer = setTimeout(() => finish('timeout'), timeoutMs)
        }
        arm()
      })
    },
  }
}
