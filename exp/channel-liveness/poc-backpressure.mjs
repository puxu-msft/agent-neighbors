// poc-backpressure.mjs —— CC 不读 stdout 时 SDK send() 是否挂死 + 怎么检测背压。
// 跑：node exp/channel-liveness/poc-backpressure.mjs
// 结论：缓冲满后 send() 等 'drain'，CC 不读则永不 resolve（泵随之卡死）；writableNeedDrain 可检测；drain 后即解（是挂起非崩溃）。
import { StdioServerTransport } from '../../plugins/intercom/node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js'
import { PassThrough } from 'node:stream'

const stdin = new PassThrough()
const stdout = new PassThrough({ highWaterMark: 512 }) // 小缓冲，几条就满
const t = new StdioServerTransport(stdin, stdout)
await t.start()
const mk = (i) => ({ jsonrpc: '2.0', method: 'notifications/claude/channel', params: { content: 'x'.repeat(300), meta: { from: 'poc', id: String(i) } } })

// ① 不读 stdout（=idle CC 不 drain），逐条 send，找第一条不 resolve 的（=挂死）
let hungAt = -1
for (let i = 0; i < 2000; i++) {
  let resolved = false
  t.send(mk(i)).then(() => { resolved = true })
  await new Promise(r => setTimeout(r, 5))
  if (!resolved) { hungAt = i; break }
}
console.log(`① send() 第一次挂死在第 ${hungAt} 条 ${hungAt >= 0 ? '→ 背压死锁确认' : '→ 未复现'}`)
console.log(`② 检测：writableNeedDrain=${stdout.writableNeedDrain}  writableLength=${stdout.writableLength}  (>0/true = 背压)`)

// ③ “CC 开始读”（drain）→ 挂起的 send 解开（证明是挂起、非崩溃）
let afterDrain = false
const probe = t.send(mk(9999)).then(() => { afterDrain = true })
stdout.resume()
await Promise.race([probe, new Promise(r => setTimeout(r, 500))])
console.log(`③ drain 后 send() 解开? ${afterDrain}  现 writableNeedDrain=${stdout.writableNeedDrain}`)
process.exit(0)
