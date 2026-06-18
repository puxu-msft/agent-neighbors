#!/usr/bin/env node
// 最小手搓 JSON-RPC/stdio MCP server,只为演示「服务端可以把一个 tools/call 挂起任意久」。
// 工具 sleep(ms):ms>=0 → 阻塞 ms 毫秒后正常返回;ms<0 → 永不返回(模拟「强制等待、绝不 settle」)。
// 阻塞期间每秒往 stderr 打心跳,证明进程活着、就是没回 response。
// 零依赖:不引 @modelcontextprotocol/sdk,自己处理 initialize / tools/list / tools/call。
import { createInterface } from 'node:readline'

const log = (...a) => process.stderr.write('[server] ' + a.join(' ') + '\n')
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')

const rl = createInterface({ input: process.stdin })
rl.on('line', async (line) => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  const { id, method, params } = msg

  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'blocking-demo', version: '0.0.1' } } })
    return
  }
  if (method === 'notifications/initialized') return // 通知无 id,不回
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: [{
      name: 'sleep',
      description: '阻塞 ms 毫秒后返回;ms<0 永不返回',
      inputSchema: { type: 'object', properties: { ms: { type: 'number' } }, required: ['ms'] } }] } })
    return
  }
  if (method === 'tools/call') {
    const ms = params?.arguments?.ms ?? 0
    log(`tools/call sleep ms=${ms} — 开始挂起,绝不提前返回`)
    const started = Date.now()
    const beat = setInterval(() => log(`still blocking (${Math.floor((Date.now() - started) / 1000)}s) — response 仍未发出`), 1000)
    if (ms < 0) return // 永不清除心跳、永不 send → 这个 call 在服务端永远 pending
    await new Promise((r) => setTimeout(r, ms))
    clearInterval(beat)
    log(`ms 到,发出 response(挂起了 ${ms}ms)`)
    send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `slept ${ms}ms` }] } })
    return
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } })
})
log('ready')
