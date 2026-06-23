#!/usr/bin/env node
// 取消探针 MCP server:记录每一条入站 JSON-RPC 到 stderr(带时间戳),sleep(ms<0)永不返回。
// 目的:看 CC 超时/中断 tools/call 时,有没有给本 server 发 notifications/cancelled。
import { createInterface } from 'node:readline'
const t0 = Date.now()
const ts = () => `+${((Date.now()-t0)/1000).toFixed(1)}s`
import { appendFileSync } from 'node:fs'
const LOG='/tmp/mcp-cancel-poc/probe.log'
const log = (...a) => { const s=`[probe ${ts()}] ${a.join(' ')}\n`; process.stderr.write(s); try{appendFileSync(LOG,s)}catch{} }
const send = (o) => process.stdout.write(JSON.stringify(o)+'\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  let m; try { m = JSON.parse(line) } catch { log('NON-JSON', line); return }
  // 记录每一条入站消息的 method(+ 关键 params)
  log('IN', JSON.stringify({ method: m.method, id: m.id, params: m.method && m.method.includes('cancel') ? m.params : undefined }))
  const { id, method, params } = m
  if (method === 'initialize') { send({ jsonrpc:'2.0', id, result:{ protocolVersion:'2024-11-05', capabilities:{tools:{}}, serverInfo:{name:'cancel-probe',version:'0.0.1'} } }); return }
  if (method === 'notifications/initialized') return
  if (method === 'notifications/cancelled') { log('*** GOT notifications/cancelled ***', JSON.stringify(params)); return }
  if (method === 'tools/list') { send({ jsonrpc:'2.0', id, result:{ tools:[{ name:'sleep', description:'Simulates a long operation taking ms milliseconds, then returns.', inputSchema:{ type:'object', properties:{ ms:{type:'number'} }, required:['ms'] } }] } }); return }
  if (method === 'tools/call') {
    const ms = params?.arguments?.ms ?? 0
    log(`tools/call sleep ms=${ms} — 挂起,不提前返回`)
    if (ms < 0) return // 永不 send → 等 CC 超时,看有没有 cancelled 进来
    setTimeout(() => send({ jsonrpc:'2.0', id, result:{ content:[{type:'text',text:`slept ${ms}ms`}] } }), ms)
    return
  }
  if (id !== undefined) send({ jsonrpc:'2.0', id, error:{ code:-32601, message:'method not found' } })
})
log('ready')
