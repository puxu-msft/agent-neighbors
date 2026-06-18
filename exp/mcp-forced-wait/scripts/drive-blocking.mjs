#!/usr/bin/env node
// 驱动 blocking-mcp-server,精确复刻 CC 对 tools/call 的策略:
//   h = await Promise.race([ H.callTool(...), 超时Promise ])   ← CC 二进制 ek5 旁的真实结构
// 证明:(1) 服务端能把 call 挂起任意久;(2) 唯一的「跳过」就是客户端这条超时边 reject,
//       且它返回的是一条**显式错误结果**(不是静默跳过);(3) 在超时预算内,客户端被真正强制等待。
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const SERVER = join(dirname(fileURLToPath(import.meta.url)), 'blocking-mcp-server.mjs')
const child = spawn('node', [SERVER], { stdio: ['pipe', 'pipe', 'inherit'] })
const rl = createInterface({ input: child.stdout })
const pending = new Map()
rl.on('line', (line) => {
  if (!line.trim()) return
  let msg; try { msg = JSON.parse(line) } catch { return }
  const p = pending.get(msg.id); if (p) { pending.delete(msg.id); p(msg) }
})
let nextId = 1
const rpc = (method, params) => new Promise((resolve) => {
  const id = nextId++
  pending.set(id, resolve)
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
})

// CC 风格:tools/call 与一条「W 毫秒后 reject」的边赛跑。W 即 CC 的 ek5(默认 1e8ms,上限 2147483647ms)。
function callToolRaced(name, args, timeoutMs) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`MCP tool "${name}" timed out after ${Math.floor(timeoutMs / 1000)}s`)), timeoutMs)
  })
  const call = rpc('tools/call', { name, arguments: args }).then((m) => { clearTimeout(timer); return m })
  return Promise.race([call, timeout])
}

async function scenario(label, ms, timeoutMs) {
  const t0 = Date.now()
  let outcome
  try {
    const r = await callToolRaced('sleep', { ms }, timeoutMs)
    outcome = `RESPONSE 胜出 → ${JSON.stringify(r.result)}`
  } catch (e) {
    outcome = `TIMEOUT 边胜出 → 抛出: "${e.message}"(服务端那个 call 此刻仍 pending)`
  }
  const dt = Date.now() - t0
  console.log(`\n[${label}] sleep(ms=${ms}) vs 客户端超时=${timeoutMs}ms`)
  console.log(`  结果(${dt}ms 后): ${outcome}`)
}

async function main() {
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'driver', version: '0' } })
  const tools = await rpc('tools/list', {})
  console.log('tools/list →', tools.result.tools.map((t) => t.name).join(', '))

  // A: 预算内 → 客户端被真正强制等待,直到服务端返回。这就是「强制等待」成立的情形。
  await scenario('A 预算内·强制等待成立', 1500, 10000)
  // B: 服务端比预算慢 → 超时边 reject。这是唯一的「跳过」,且是显式错误,不是静默忽略。
  await scenario('B 超预算·超时跳过', 5000, 2000)
  // C: 服务端永不返回(ms<0)→ 服务端 call 永远 pending,唯一止血点还是客户端超时策略。
  await scenario('C 服务端永不返回·客户端超时兜底', -1, 1500)

  console.log('\n小结:服务端可无限挂起;能否「永不超时」完全由客户端策略(CC=ek5)决定,而 ek5 有硬上限。')
  child.kill('SIGKILL')
  process.exit(0)
}
main()
