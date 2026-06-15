// 广播限频（纯函数，注入 now 便于测试）。
// 返回该 from 还需等待的秒数（向上取整）；0 = 可立即发。
// minIntervalSec<=0 视为不限（恒 0）。仅统计该 from 自己的历史广播，取最近一条。
export function broadcastWaitSeconds(messages, from, nowMs, minIntervalSec) {
  if (!(minIntervalSec > 0)) return 0
  let last = 0
  for (const m of messages) {
    if (m.from !== from) continue
    const t = Date.parse(m.ts)
    if (!Number.isNaN(t) && t > last) last = t
  }
  if (last === 0) return 0
  const elapsed = (nowMs - last) / 1000
  return elapsed >= minIntervalSec ? 0 : Math.ceil(minIntervalSec - elapsed)
}
