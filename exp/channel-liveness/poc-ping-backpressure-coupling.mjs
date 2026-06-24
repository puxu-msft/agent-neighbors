// poc-ping-backpressure-coupling.mjs —— 证「ping ⟺ channel 通不通」：背压时 ping 是否也不通。
// 跑：node exp/channel-liveness/poc-ping-backpressure-coupling.mjs
// 结论（实测）：CC 停读+灌 channel → writableNeedDrain=true → 同时 server.ping() 也 -32001 超时
//             （ping 请求与 channel 推送走同一条 server-stdout→CC-stdin 管道、同时堵）；CC 恢复读 → 两者同时复通。
import { Server } from '../../plugins/intercom/node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js'
import { StdioServerTransport } from '../../plugins/intercom/node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js'
import { EmptyResultSchema } from '../../plugins/intercom/node_modules/@modelcontextprotocol/sdk/dist/esm/types.js'
import { PassThrough } from 'node:stream'

const toCC = new PassThrough({ highWaterMark: 256 }) // server stdout → CC（小缓冲，易满）
const fromCC = new PassThrough()                     // CC → server stdin
toCC.setMaxListeners(0)                              // 灌包时多个 drain 监听，关掉告警
const server = new Server({ name: 's', version: '0' }, { capabilities: {} })
await server.connect(new StdioServerTransport(fromCC, toCC))

// 假 CC：解析 server→CC 流，对「请求」(有 id+method) 回 {}；读/不读可控
let buf = ''
const toServer = (o) => fromCC.write(JSON.stringify(o) + '\n')
const onData = (c) => { buf += c.toString(); let i
  while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1)
    if (!l.trim()) continue; let m; try { m = JSON.parse(l) } catch { continue }
    if (m.id !== undefined && m.method) toServer({ jsonrpc: '2.0', id: m.id, result: {} }) } }
const startRead = () => { toCC.on('data', onData); toCC.resume() }
const stopRead = () => { toCC.off('data', onData); toCC.pause() }
startRead()

// 握手
toServer({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'cc', version: '0' } } })
await new Promise(r => setTimeout(r, 60)); toServer({ jsonrpc: '2.0', method: 'notifications/initialized' }); await new Promise(r => setTimeout(r, 60))

// (1) CC 在读：ping 通、channel 不背压
let t = Date.now(); await server.ping(); console.log(`(1) CC 在读：ping RTT ${Date.now() - t}ms, channel writableNeedDrain=${toCC.writableNeedDrain}`)
// (2) CC 停读 + 灌 channel → 背压
stopRead()
for (let i = 0; i < 20; i++) server.notification({ method: 'notifications/x', params: { c: 'y'.repeat(120) } }).catch(() => {})
await new Promise(r => setTimeout(r, 30))
console.log(`(2) CC 停读+灌 channel：writableNeedDrain=${toCC.writableNeedDrain}, writableLength=${toCC.writableLength}（背压建立）`)
// (3) 背压下 ping —— channel 推不动时 ping 通不通？
t = Date.now(); let to = false
try { await server.request({ method: 'ping' }, EmptyResultSchema, { timeout: 400 }) }
catch (e) { to = true; console.log(`(3) 背压下 ping：${Date.now() - t}ms [${e.code}] → ${e.code === -32001 ? '**也超时** → ping 与 channel 同时不通，耦合证实' : ''}`) }
if (!to) console.log('(3) 背压下 ping 竟成功（反例！耦合不成立）')
// (4) 恢复读 → channel 排空 + ping 复通
startRead(); await new Promise(r => setTimeout(r, 80))
t = Date.now(); await server.ping(); console.log(`(4) CC 恢复读：ping RTT ${Date.now() - t}ms → channel 通了 ping 也通`)
process.exit(0)
