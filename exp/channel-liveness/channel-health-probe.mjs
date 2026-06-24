// channel-health-probe.mjs —— 真会话探针：会话自己的 MCP server 周期 ping 自己的 CC + 记日志。
// 目的：回答受控 POC 无法回答的那条——真实 CC 在 idle（turn 之间 / 停在 Stop）时，到底应不应答 server 的 ping？
//   ping 通(低 RTT) → idle CC 仍在读/应答 → channel 对 idle 会话可达（teal-ibis 卡住是 alias 门、非背压；ping-beat 不会误判活会话离线）。
//   ping 超时(-32001) → idle CC 不读 → 背压成立（ping-beat 能如实标离线）。
//
// 用法（临时、env 门控、只读日志、不动投递）——在 mcp/intercom-server.impl.mjs 的 runStdio 末尾 armChannelPump 之后加：
//   if (process.env.INTERCOM_CHANNEL_PROBE === '1') {
//     import('<repo>/exp/channel-liveness/channel-health-probe.mjs')
//       .then((m) => m.startChannelProbe(server, sessionId())).catch(() => {})
//   }
// 然后用 `INTERCOM_CHANNEL_PROBE=1` resume 一个会话、坐着 idle 几分钟，看日志（默认 /tmp/intercom-channel-probe-<sid>.log）：
//   idle 期 ping 是 ok 还是 timeout、writableNeedDrain 真不真。
//
// 注：server 是 buildServer() 的 McpServer；底层 Server 在 server.server（与 pushOne 用 server.server.notification 一致）。

import { appendFileSync } from 'node:fs'

const EMPTY = { safeParse: (data) => ({ success: true, data }) } // Zod-兼容宽松 schema：SDK 用 .safeParse 校验应答；ping 应答恒 {}

export function startChannelProbe(server, sid, { intervalMs = 3000, timeoutMs = 1500, logPath } = {}) {
  const low = server?.server ?? server // 底层 Server（有 request/ping）
  const path = logPath || process.env.INTERCOM_CHANNEL_PROBE_LOG || `/tmp/intercom-channel-probe-${sid}.log`
  const line = (o) => { try { appendFileSync(path, JSON.stringify(o) + '\n') } catch { /* 探针不得影响会话 */ } }
  line({ ev: 'probe-start', sid, intervalMs, timeoutMs, ts: new Date().toISOString() })

  const tick = async () => {
    const out = process.stdout
    const snap = { ts: new Date().toISOString(), needDrain: !!out.writableNeedDrain, bufLen: out.writableLength ?? null }
    const t0 = Date.now()
    try {
      await low.request({ method: 'ping' }, EMPTY, { timeout: timeoutMs })
      line({ ...snap, ping: 'ok', rttMs: Date.now() - t0 })
    } catch (e) {
      line({ ...snap, ping: 'fail', code: e?.code ?? e?.name ?? 'err', afterMs: Date.now() - t0, msg: (e?.message || '').slice(0, 60) })
    }
  }
  tick().catch(() => {})
  const h = setInterval(() => { tick().catch(() => {}) }, intervalMs)
  h.unref?.()
  return () => clearInterval(h)
}
