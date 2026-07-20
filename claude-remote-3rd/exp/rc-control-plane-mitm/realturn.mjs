#!/usr/bin/env bun
// realturn.mjs — REAL billed turn through the fully-impersonated dummy-auth control plane, on the HOST
// net (user's socat forwards 127.0.0.1:443 → :8443). Everything lands on ONE recorder because a real
// `claude remote-control` dials the CONTROL/session base (api.anthropic.com → here) for BOTH the control
// plane AND the v2 code-sessions data plane (empirically: it ignores the work secret's api_base_url for
// worker/register). So we serve both here, and inject the turn via ccr-ingress's protocol primitives
// (createPush/userTurn — byte format pinned by ccr-ingress test-selfcheck). Inference (/v1/messages)
// targets api.anthropic.com too (NO ANTHROPIC_BASE_URL — that fails the firstParty gate), and we relay
// it to the box's real caddy at localhost:4141, authed by the REAL token smuggled in claudeAiOauth.accessToken.
import { writeFileSync, readFileSync, rmSync, mkdirSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { handleRcBridge } from '../../rc-bridge/api/server.mjs'
import { createEngine } from '../../rc-bridge/engine/index.mjs'
import { createPush, userTurn } from '../../ccr-ingress/src/protocol.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const WORK = process.env.RT_WORK || HERE                 // writable base (container mounts the repo read-only → set RT_WORK=/tmp/rt)
const REC_PORT = Number(process.env.REC_PORT || 8443)    // host+socat: 8443; container: 443 (root in its own netns)
const BASE = 'https://api.anthropic.com'                 // control + data plane both here (worker dials this)
const API_CERT = join(HERE, 'certs') + '/'
const PROMPT = process.argv[2] || 'Reply with exactly the token: REAL-TURN-OK'
const REAL_TOKEN = process.env.ANTHROPIC_AUTH_TOKEN || 'dummy'
const MODEL = process.env.RT_MODEL || process.env.ANTHROPIC_MODEL || 'opus[1m]'
const CADDY = process.env.RT_CADDY || 'http://localhost:4141'  // container: http://host.docker.internal:4141

const ISO = join(WORK, 'realturn-config'); rmSync(ISO, { recursive: true, force: true }); mkdirSync(ISO, { recursive: true })
writeFileSync(join(ISO, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: REAL_TOKEN, refreshToken: 'dummy', expiresAt: 4102444800000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max' } }))
writeFileSync(join(ISO, '.claude.json'), JSON.stringify({ oauthAccount: { organizationUuid: '00000000-0000-4000-8000-000000000001', accountUuid: '00000000-0000-4000-8000-000000000002', organizationRole: 'admin', emailAddress: 'poc@example.com' }, projects: { [HERE]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, projectOnboardingSeenCount: 1 } }, hasCompletedOnboarding: true }))

const wire = join(WORK, 'wire.jsonl'); writeFileSync(wire, '')
const log = (o) => appendFileSync(wire, JSON.stringify(o) + '\n')
const engine = createEngine(join(WORK, 'engine-state-rt'))
const rctx = { engine, BASE, DATAPLANE_WSS: BASE.replace('https', 'wss') }

const sseClients = new Set()
const push = createPush({ sseClients, appendWire: (o) => log({ dir: 'sse-push', ...o }) })
let assistantText = ''; let resolveResult; const result = new Promise((r) => (resolveResult = r)); let openSse; const ready = new Promise((r) => (openSse = r))

const server = Bun.serve({
  port: REC_PORT, hostname: '127.0.0.1', idleTimeout: 0,
  tls: { cert: Bun.file(join(API_CERT, 'cert.pem')), key: Bun.file(join(API_CERT, 'key.pem')) },
  async fetch(req) {
    const url = new URL(req.url); const p = url.pathname
    // SSE inbound (data plane) — hold the controller for push. Read no body.
    if (req.method === 'GET' && p.endsWith('/worker/events/stream')) {
      log({ m: 'GET', p, dir: 'sse-open' })
      const stream = new ReadableStream({
        start(c) { sseClients.add(c); c.enqueue(new TextEncoder().encode(': connected\n\n')); openSse() },
        cancel() { },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' } })
    }
    let body = ''; if (req.method !== 'GET' && req.method !== 'HEAD') { try { body = await req.text() } catch {} }
    log({ m: req.method, p })

    // Inference relay → real caddy (worker bears the REAL token from claudeAiOauth.accessToken).
    if (p.startsWith('/v1/messages') || p.startsWith('/v1/complete')) {
      const h = new Headers(req.headers); h.delete('host'); h.delete('content-length')
      log({ dir: 'infer-relay', p })
      return fetch(CADDY + p + url.search, { method: req.method, headers: h, body: body || undefined })
    }
    // Data plane (v2 code-sessions).
    if (p.endsWith('/worker/register')) return Response.json({ worker_epoch: 1 })
    if (p.endsWith('/worker/events')) {           // worker OUTBOUND events → capture assistant + result
      try { const j = JSON.parse(body); for (const e of j?.events ?? []) { const pl = e.payload ?? {}; if (pl.type === 'assistant') for (const b of pl.message?.content ?? []) if (b.type === 'text') assistantText += b.text; if (pl.type === 'result') resolveResult(pl) } } catch {}
      return Response.json({})
    }
    if (p.endsWith('/worker/internal-events') || p.endsWith('/worker/events/delivery') || p.endsWith('/worker/heartbeat')) return Response.json({})
    if (p.endsWith('/worker')) return Response.json({ worker_status: 'idle', worker_epoch: 1, external_metadata: {} })
    // GrowthBook gate.
    if (p.startsWith('/api/eval/sdk-')) return Response.json({ status: 200, features: { tengu_ccr_bridge: { defaultValue: true }, tengu_bridge_attestation_enforce: { defaultValue: false } }, dateUpdated: '2026-01-01T00:00:00.000Z' })
    // Control plane (real rc-bridge engine).
    const rr = new Request(req.url, { method: req.method, headers: req.headers, body: (req.method === 'GET' || req.method === 'HEAD') ? undefined : body })
    const owned = await handleRcBridge(rr, rctx); if (owned) return owned
    return Response.json({})
  },
})
console.log(`[rt] control+data plane (TLS) on :${REC_PORT} (via socat 443); inference → ${CADDY}`)

await engine.enqueueWork({ id: 'work_rt', sessionId: 'sess_rt' })

const env = { ...process.env, CLAUDE_CONFIG_DIR: ISO, NODE_EXTRA_CA_CERTS: join(API_CERT, 'cert.pem'), ANTHROPIC_MODEL: MODEL }
delete env.ANTHROPIC_API_KEY; delete env.ANTHROPIC_AUTH_TOKEN; delete env.ANTHROPIC_BASE_URL; delete env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC; delete env.CLAUDE_CODE_OAUTH_TOKEN; delete env.DISABLE_TELEMETRY; delete env.DISABLE_GROWTHBOOK
console.log(`[rt] spawning real claude remote-control (model=${MODEL}, inference→api.anthropic.com→relay→caddy)`)
const child = spawn('claude', ['remote-control'], { cwd: HERE, env, stdio: ['pipe', 'pipe', 'pipe'] })
child.stdin.write('y\n')
child.stdout.on('data', (d) => process.stdout.write('[rc] ' + d))
child.stderr.on('data', (d) => process.stderr.write('[rc-err] ' + d))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  await Promise.race([ready, sleep(60000).then(() => Promise.reject(new Error('worker no sse-open in 60s')))])
  console.log('[rt] worker connected (sse-open); pushing user turn')
  push(userTurn(PROMPT))
  const res = await Promise.race([result, sleep(150000).then(() => Promise.reject(new Error('no result in 150s')))])
  console.log(`\n[rt] assistant: ${JSON.stringify(assistantText.slice(0, 300))}`)
  console.log(`[rt] result: ${JSON.stringify({ subtype: res.subtype, is_error: res.is_error, num_turns: res.num_turns, cost_usd: res.total_cost_usd })}`)
  console.log(/REAL-TURN-OK/.test(assistantText) ? '\nREAL-TURN: ✅ PASS — real billed turn through the impersonated dummy-auth stack' : '\nREAL-TURN: ✗ (no token match — see assistant text)')
} catch (e) {
  console.error('\n[rt] FAILED:', e.message)
} finally {
  try { child.kill('SIGTERM') } catch {}; try { server.stop(true) } catch {}
  await sleep(300); process.exit(0)
}
