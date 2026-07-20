#!/usr/bin/env bun
// recorder.mjs — TLS MITM of api.anthropic.com for the control-plane PoC.
//
// Two layers:
//   1. WIRE LOG — every request (method/path/headers/body) → wire.jsonl (protocol observatory).
//   2. ROUTING  — RC control-plane + operator routes are served by the REAL rc-bridge engine
//      (handleRcBridge, mounting api/control-plane.mjs + operator.mjs + engine). Everything else
//      (the eligibility gate's GrowthBook eval, telemetry, and the worker DATA plane) is stubbed/logged
//      here so we can drive a real `claude remote-control` end to end and see exactly what it dials.
//
// Run (inside the isolated netns as root):  bun recorder.mjs
import { appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handleRcBridge } from '../../rc-bridge/api/server.mjs'
import { createEngine } from '../../rc-bridge/engine/index.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.REC_PORT || 443)
const CERT = process.env.REC_CERT || join(HERE, 'certs', 'cert.pem')
const KEY = process.env.REC_KEY || join(HERE, 'certs', 'key.pem')
const WIRE = process.env.REC_WIRE || join(HERE, 'wire.jsonl')
// api_base_url baked into the work secret + the sdk-url host → both steered back at this MITM.
const BASE = process.env.REC_BASE || 'https://api.anthropic.com'
const DATAPLANE_WSS = process.env.REC_DATAPLANE_WSS || 'wss://api.anthropic.com'

// One rc-bridge engine for the whole run (persisted state under a temp dir).
const engine = createEngine(process.env.RC_DATA_DIR || join(HERE, 'engine-state'))
const rctx = { engine, BASE, DATAPLANE_WSS }

let n = 0
const server = Bun.serve({
  port: PORT,
  hostname: '0.0.0.0',
  tls: { cert: Bun.file(CERT), key: Bun.file(KEY) },
  async fetch(req) {
    const url = new URL(req.url)
    let body = ''
    try { body = await req.text() } catch {}
    const rec = {
      seq: ++n, method: req.method, path: url.pathname + url.search,
      host: req.headers.get('host'), beta: req.headers.get('anthropic-beta'),
      auth: req.headers.get('authorization') ? '<bearer set>' : null,
      ua: req.headers.get('user-agent'), bodyLen: body.length, body: body.slice(0, 2000),
    }
    appendFileSync(WIRE, JSON.stringify(rec) + '\n')
    console.log(`[rec #${rec.seq}] ${rec.method} ${rec.path}  (bodyLen=${rec.bodyLen})`)

    // 1) Let the REAL rc-bridge engine own the control-plane + operator routes.
    const reconstructed = new Request(req.url, {
      method: req.method, headers: req.headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
    })
    const owned = await handleRcBridge(reconstructed, rctx)
    if (owned) { console.log(`[rec #${rec.seq}]   ↳ rc-bridge engine handled (${owned.status})`); return owned }

    // 2) Gate/telemetry/data-plane fall-through.
    return respond(url, rec)
  },
})

// Non-rc-bridge surface: the eligibility gate's server checks + telemetry sink + data-plane observe.
function respond(url, rec) {
  const p = url.pathname
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } })

  // GrowthBook remote feature evaluation — RC gate requires tengu_ccr_bridge ON.
  if (p.startsWith('/api/eval/sdk-')) {
    return json({ status: 200, features: { tengu_ccr_bridge: { defaultValue: true }, tengu_bridge_attestation_enforce: { defaultValue: false } }, dateUpdated: '2026-01-01T00:00:00.000Z' })
  }

  // DATA plane (v2 code-sessions) — the surface a real rc worker dials via the work secret's api_base_url.
  // ccr-ingress serves these by suffix (transport.mjs); we replicate the minimal CONNECT handshake so the
  // real worker registers + opens its inbound SSE channel and idles ($0 — no turn injected, no inference).
  if (p.endsWith('/worker/register')) return json({ worker_epoch: 1 })
  if (p.endsWith('/worker/events/stream')) {
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(': connected\n\n')) } })
    return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' } })
  }
  if (p.endsWith('/worker') && rec.method === 'GET') return json({ worker_status: 'idle', worker_epoch: 1, external_metadata: {} })
  if (p.endsWith('/worker/events') || p.endsWith('/worker/internal-events') || p.endsWith('/worker/events/delivery') || p.endsWith('/worker/heartbeat') || (p.endsWith('/worker') && rec.method === 'PUT')) return json({})

  return json({})
}

console.log(`recorder listening on https://0.0.0.0:${PORT}  (SAN=api.anthropic.com; BASE=${BASE}; wire → ${WIRE})`)
process.on('SIGTERM', () => { server.stop(true); process.exit(0) })
process.on('SIGINT', () => { server.stop(true); process.exit(0) })
