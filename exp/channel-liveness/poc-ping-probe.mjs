// poc-ping-probe.mjs —— server.ping() 能给我们什么信息（全面）。
// 跑：node exp/channel-liveness/poc-ping-probe.mjs
// 结论：二值可达 + RTT + 两种可区分失效（-32001 超时=连着不应答 / Not connected=断连）；应答恒 {}（无 CC 状态）；
//       并发安全、超时后迟到应答被丢弃不崩；通知（单向）探测不出状态。
import { Server } from '../../plugins/intercom/node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js'
import { Client } from '../../plugins/intercom/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js'
import { InMemoryTransport } from '../../plugins/intercom/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js'
import { EmptyResultSchema } from '../../plugins/intercom/node_modules/@modelcontextprotocol/sdk/dist/esm/types.js'

const setup = async () => {
  const [st, ct] = InMemoryTransport.createLinkedPair()
  const server = new Server({ name: 's', version: '0' }, { capabilities: {} })
  const client = new Client({ name: 'cc', version: '0' }, { capabilities: {} })
  await Promise.all([server.connect(st), client.connect(ct)])
  return { st, ct, server, client }
}
const err = (e) => `[${e.code ?? e.name}] ${(e.message || '').slice(0, 50)}`

// A 正常 RTT
{ const { server, client } = await setup(); const r = []; for (let i = 0; i < 5; i++) { const t = Date.now(); await server.ping(); r.push(Date.now() - t) }
  console.log('A 正常 RTT(ms):', r.join(',')); await client.close() }
// B 慢应答：RTT 反映延迟；timeout<延迟 → 失败
{ const { ct, server, client } = await setup(); const o = ct.send.bind(ct); ct.send = async m => { await new Promise(r => setTimeout(r, 200)); return o(m) }
  let t = Date.now(); await server.request({ method: 'ping' }, EmptyResultSchema, { timeout: 1000 }); console.log('B 慢应答(200ms) 测得 RTT(ms):', Date.now() - t)
  t = Date.now(); try { await server.request({ method: 'ping' }, EmptyResultSchema, { timeout: 80 }) } catch (e) { console.log(`B timeout(80)<延迟(200): ${Date.now() - t}ms 失败 ${err(e)}`) }; await client.close() }
// C 丢应答 → 超时
{ const { ct, server } = await setup(); ct.send = async () => {}; let t = Date.now()
  try { await server.request({ method: 'ping' }, EmptyResultSchema, { timeout: 250 }) } catch (e) { console.log(`C 丢应答: ${Date.now() - t}ms ${err(e)}`) } }
// D 断连 → 错误（区别于超时：立即 + Not connected）
{ const { server, client } = await setup(); await client.close(); let t = Date.now()
  try { await server.request({ method: 'ping' }, EmptyResultSchema, { timeout: 250 }) } catch (e) { console.log(`D 断连: ${Date.now() - t}ms ${err(e)}`) } }
// E 并发 ping
{ const { server, client } = await setup(); const t = Date.now(); const rs = await Promise.all([0, 0, 0, 0, 0].map(() => server.ping()))
  console.log(`E 5 并发 ping 全成功 ${Date.now() - t}ms, 单个结果=${JSON.stringify(rs[0])}`); await client.close() }
// F 应答负载（有无 CC 状态）
{ const { server, client } = await setup(); const r = await server.request({ method: 'ping' }, EmptyResultSchema)
  console.log('F ping 应答负载 =', JSON.stringify(r), '→ 空，只给「通/不通」+RTT'); await client.close() }
// G 超时后迟到应答（会不会崩）
{ const { ct, server, client } = await setup(); const o = ct.send.bind(ct); ct.send = async m => { setTimeout(() => o(m), 300) }
  let to = false; try { await server.request({ method: 'ping' }, EmptyResultSchema, { timeout: 80 }) } catch { to = true }
  await new Promise(r => setTimeout(r, 400)); console.log(`G 超时后迟到应答: 已超时=${to}, 进程未崩（SDK 丢弃未知 id）`); await client.close() }
process.exit(0)
