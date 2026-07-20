#!/usr/bin/env bun
// server.mjs — the PERSISTENT control-plane MITM server (daemon form of realturn.mjs). Serves, forever,
// on ONE port: RC control plane (real rc-bridge engine via handleRcBridge) + operator API + the v2
// code-sessions DATA plane (worker/register, inbound SSE with a shared push, outbound event capture) +
// the RC eligibility gate's server checks + an inference relay to the real model channel. A real
// `claude remote-control` (launched with the forged config — see launch-claude.sh) attaches to it.
//
// Deploy: host mode → REC_PORT=8443 behind the socat 443 forwarder (rc-mitm-443.service);
//         container mode → REC_PORT=443 inside the container (run-container.sh).
//
// Drive it (operator):
//   curl --cacert certs/cert.pem -X POST https://api.anthropic.com/_queue-work -d '{"session":"s1"}'
//   curl --cacert certs/cert.pem -X POST https://api.anthropic.com/_inject -d '{"session":"s1","text":"hello"}'
import { writeFileSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handleRcBridge } from '../../rc-bridge/api/server.mjs'
import { createEngine } from '../../rc-bridge/engine/index.mjs'
import { createPush, userTurn } from '../../ccr-ingress/src/protocol.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const WORK = process.env.RT_WORK || HERE
const REC_PORT = Number(process.env.REC_PORT || 8443)
const BASE = 'https://api.anthropic.com'
const API_CERT = join(HERE, 'certs') + '/'
const CADDY = process.env.RT_CADDY || 'http://localhost:4141'   // container: http://host.docker.internal:4141

const wire = join(WORK, 'wire.jsonl'); try { writeFileSync(wire, '') } catch {}
const log = (o) => { try { appendFileSync(wire, JSON.stringify(o) + '\n') } catch {} }
const engine = createEngine(join(WORK, 'engine-state'))
const rctx = { engine, BASE, DATAPLANE_WSS: BASE.replace('https', 'wss') }
const sseClients = new Set()
const push = createPush({ sseClients, appendWire: (o) => log({ dir: 'sse-push', ...o }) })

const server = Bun.serve({
  port: REC_PORT, hostname: '0.0.0.0', idleTimeout: 0,
  tls: { cert: Bun.file(join(API_CERT, 'cert.pem')), key: Bun.file(join(API_CERT, 'key.pem')) },
  async fetch(req) {
    const url = new URL(req.url); const p = url.pathname
    if (req.method === 'GET' && p.endsWith('/worker/events/stream')) {
      log({ m: 'GET', p, dir: 'sse-open' })
      const stream = new ReadableStream({ start(c) { sseClients.add(c); c.enqueue(new TextEncoder().encode(': connected\n\n')) }, cancel() {} })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' } })
    }
    let body = ''; if (req.method !== 'GET' && req.method !== 'HEAD') { try { body = await req.text() } catch {} }
    log({ m: req.method, p })
    // operator: inject a user turn into the live worker SSE (drive without a claude.ai/code client).
    if (p === '/_inject' && req.method === 'POST') { let t = ''; try { t = JSON.parse(body).text } catch {}; const n = push(userTurn(String(t || 'hello'))); return Response.json({ pushed_to: n }) }
    // inference relay → real model channel (worker bears the real token via claudeAiOauth.accessToken).
    if (p.startsWith('/v1/messages') || p.startsWith('/v1/complete')) {
      const h = new Headers(req.headers); h.delete('host'); h.delete('content-length'); log({ dir: 'infer-relay', p })
      return fetch(CADDY + p + url.search, { method: req.method, headers: h, body: body || undefined })
    }
    // data plane
    if (p.endsWith('/worker/register')) return Response.json({ worker_epoch: 1 })
    if (p.endsWith('/worker/events')) { try { const j = JSON.parse(body); for (const e of j?.events ?? []) { const pl = e.payload ?? {}; if (pl.type === 'result') log({ dir: 'result', subtype: pl.subtype, cost: pl.total_cost_usd }) } } catch {}; return Response.json({}) }
    if (p.endsWith('/worker/internal-events') || p.endsWith('/worker/events/delivery') || p.endsWith('/worker/heartbeat')) return Response.json({})
    if (p.endsWith('/worker')) return Response.json({ worker_status: 'idle', worker_epoch: 1, external_metadata: {} })
    // gate
    if (p.startsWith('/api/eval/sdk-')) return Response.json({ status: 200, features: { tengu_ccr_bridge: { defaultValue: true }, tengu_bridge_attestation_enforce: { defaultValue: false } }, dateUpdated: '2026-01-01T00:00:00.000Z' })
    // control plane + operator (real rc-bridge engine)
    const rr = new Request(req.url, { method: req.method, headers: req.headers, body: (req.method === 'GET' || req.method === 'HEAD') ? undefined : body })
    const owned = await handleRcBridge(rr, rctx); if (owned) return owned
    return Response.json({})
  },
})
console.log(`[server] control+data plane (TLS) on :${REC_PORT}; inference → ${CADDY}; wire → ${wire}`)
process.on('SIGTERM', () => { server.stop(true); process.exit(0) })
process.on('SIGINT', () => { server.stop(true); process.exit(0) })
