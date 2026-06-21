// 广播限频（纯函数，注入 now 便于测试）。
// 返回该 from 还需等待的秒数（向上取整）；0 = 可立即发。
// minIntervalSec<=0 视为不限（恒 0）。仅统计该 from 自己的**真广播**（to==='broadcast'）的最近一条。
// B2：广播=项目室 __project__ 流，其中也含 presence 背景消息（to==='#__project__'，from=操作者）——
// 限频只看真广播、跳过 presence，否则会话自己的「加入项目室」presence 会被当成一次广播、令首条真广播误判过频。
export function broadcastWaitSeconds(messages, from, nowMs, minIntervalSec) {
  if (!(minIntervalSec > 0)) return 0
  let last = 0
  for (const m of messages) {
    if (m.from !== from || m.to !== 'broadcast') continue // 跳过他人 + 跳过非广播（presence 等 to!=='broadcast'）
    const t = Date.parse(m.ts)
    if (!Number.isNaN(t) && t > last) last = t
  }
  if (last === 0) return 0
  const elapsed = (nowMs - last) / 1000
  return elapsed >= minIntervalSec ? 0 : Math.ceil(minIntervalSec - elapsed)
}
