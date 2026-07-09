// lib/selfprobe.mjs —— channel 自检探针的 Redis 标记读写（单一职责）。
// 钩子侧 requestSelfProbe(sid) 写标记（SET ts, EX ttl）；server 侧 readSelfProbe(sid) 读回 ts|null。
// 标记键 namespace-aware（redisPrefix），是探针的跨进程触发通道——不经消息流/游标/self-skip，
// 与投递正确性路径零交互（见 docs/specs/2026-07-09-channel-self-probe-design.md §5）。
// 每会话 per-sid 单写者（一会话一机器），ts 用钩子本地 Date.now() 即可——server 只在 ts 值之间比较、
// 不与自身时钟比，故无跨机/跨钟问题。
import { getRedisClient, redisPrefix } from './storage/redis/conn.mjs'

// 标记 TTL（秒）：只需活到 server arm-read/轮询读到即可；1h 宽裕且自过期，无需挂 death-GC。
const SELF_PROBE_TTL_S = 3600

// 标记键（namespace-aware）。
export function selfProbeKey(sid) {
  return `${redisPrefix()}selfprobe:${sid}`
}

// 钩子侧：请求一次自检（写 ts + TTL）。每次 SessionStart 覆写为更大 ts → 触发 server 重探。
// ts 可显式传入（测试用确定值）；默认取本地 Date.now()。best-effort：调用方在 try/catch 内调。
export async function requestSelfProbe(sid, ts = Date.now()) {
  if (!sid) return
  const c = await getRedisClient()
  await c.set(selfProbeKey(sid), String(ts), { EX: SELF_PROBE_TTL_S })
}

// server 侧：读当前标记 ts（number）；无标记/非法 → null。
export async function readSelfProbe(sid) {
  if (!sid) return null
  const c = await getRedisClient()
  const v = await c.get(selfProbeKey(sid))
  if (v == null) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
