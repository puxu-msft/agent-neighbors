import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { channelHealthy } from '../mcp/channel-server.impl.mjs'

// 必做集成测试（对抗复审 B3）：channelHealthy 走**真 SDK Server + 真 StdioServerTransport + 真 PassThrough 背压**，
// 验单测 mock 抓不到的两件事：
//   ① PING_OK（真 zod schema）确实走通真 SDK 的 safeParse(resultSchema,…) 校验路径（手搓 shim 会在此暴露）；
//   ② 背压下 ping 在 timeoutMs 准时 reject（SDK timer 在 transport.send 之前 armed）→ channelHealthy=false。
// 纯传输、不碰 Redis。复刻 exp/channel-liveness/poc-ping-backpressure-coupling.mjs 的手法。

// 一对管道 + 假 CC（解析 server→CC 流，对「请求」回 {}；读/不读可控）。
function wire() {
  const toCC = new PassThrough({ highWaterMark: 256 }) // server stdout → CC（小缓冲，易满 → 易造背压）
  const fromCC = new PassThrough() // CC → server stdin
  toCC.setMaxListeners(0) // 灌包时多个 drain 监听，关掉告警
  const server = new Server({ name: 's', version: '0' }, { capabilities: {} })
  const transport = new StdioServerTransport(fromCC, toCC)
  let buf = ''
  const toServer = (o) => fromCC.write(JSON.stringify(o) + '\n')
  const onData = (c) => {
    buf += c.toString()
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i); buf = buf.slice(i + 1)
      if (!l.trim()) continue
      let m; try { m = JSON.parse(l) } catch { continue }
      if (m.id !== undefined && m.method) toServer({ jsonrpc: '2.0', id: m.id, result: {} }) // 回应 ping 等请求
    }
  }
  const startRead = () => { toCC.on('data', onData); toCC.resume() }
  const stopRead = () => { toCC.off('data', onData); toCC.pause() }
  const cleanup = async () => { try { await server.close() } catch { /* 已关 */ } toCC.destroy(); fromCC.destroy() }
  return { toCC, fromCC, server, transport, toServer, startRead, stopRead, cleanup }
}

async function handshake(w) {
  await w.server.connect(w.transport)
  w.toServer({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'cc', version: '0' } } })
  await new Promise((r) => setTimeout(r, 60))
  w.toServer({ jsonrpc: '2.0', method: 'notifications/initialized' })
  await new Promise((r) => setTimeout(r, 60))
}

test('channelHealthy：CC 在读 → ping 通 → true（真 SDK Server + 真 PING_OK schema 校验路径）', async () => {
  const w = wire()
  w.startRead()
  await handshake(w)
  const t0 = Date.now()
  const ok = await channelHealthy({ server: w.server }, 1000)
  const dt = Date.now() - t0
  assert.equal(ok, true, 'CC 在读、ping 应答 {} 经真 safeParse 校验通过 → true')
  assert.ok(dt < 500, `健康时应快速返回，实测 ${dt}ms`)
  await w.cleanup()
})

test('channelHealthy：CC 停读 + channel 背压 → ping 在 timeout 准时 reject → false', async () => {
  const w = wire()
  w.startRead()
  await handshake(w)
  // CC 停读 + 灌满 server→CC 缓冲 → 背压建立（ping 的 send 将 park 在 await drain）
  w.stopRead()
  for (let i = 0; i < 50; i++) w.server.notification({ method: 'notifications/x', params: { c: 'y'.repeat(120) } }).catch(() => {})
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(w.toCC.writableNeedDrain || w.toCC.writableLength > 0, '背压应已建立（缓冲满）')
  const t0 = Date.now()
  const ok = await channelHealthy({ server: w.server }, 300) // 背压下 ping 应在 ~300ms reject
  const dt = Date.now() - t0
  assert.equal(ok, false, '背压下 ping 超时（timer 在 send 前 armed）→ false')
  assert.ok(dt >= 250 && dt < 1500, `应在 ~timeout(300ms) 内 false，实测 ${dt}ms（证 timer 独立于 send 的 drain 阻塞）`)
  await w.cleanup()
})
