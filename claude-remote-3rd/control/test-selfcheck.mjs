// test-selfcheck.mjs — 3-tier byte-contract guard for the `control` member. No real binary, no billing.
//
// Tier 1 (pure):        work-secret / spawn-fields builders + the SSE inbound envelope encoder.
// Tier 2 (contract):    the bridge worker spawn contract, consumed from the ingress member (single source).
// Tier 3 (live):        spawn bin/server.mjs and run the full mock-worker loop (register → poll → SSE in →
//                       /_say → worker outbound events → /_state) byte-for-byte.
//
//   ⚠️  Self-consistency only. It does NOT prove a real `claude` connects — that is the in-process joint
//   E2E (scenarios/e2e-joint.mjs, real worker via the ingress member). Self-consistent ≠ real-wire-verified.
//
// Run:  node test-selfcheck.mjs     (exit 0 = pass, 1 = fail)

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { workSecretFor, spawnFieldsFor } from './src/work.mjs'
import { pushClientEvent } from './src/data-plane.mjs'
import { session } from './src/state.mjs'
import { spawnArgsFor, spawnEnvFor } from '../ingress/src/spawn.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const PORT = 8799
const BASE = `http://127.0.0.1:${PORT}`

const checks = []
const check = (name, cond) => {
  checks.push({ name, ok: !!cond })
  console.log(`  ${cond ? '✓' : '✗'} ${name}`)
}
const jpost = (p, body) => fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }).then((r) => r.json())
const jput = (p, body) => fetch(BASE + p, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }).then((r) => r.json())
const jget = (p) => fetch(BASE + p).then((r) => r.json())
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── Tier 1: pure builders + SSE envelope (no process) ──
function tier1() {
  console.log('Tier 1 — pure work-secret / spawn-fields / SSE envelope:')
  const sec = JSON.parse(Buffer.from(workSecretFor({ sessionIngressToken: 'tok', apiBaseUrl: 'http://x' }), 'base64url').toString('utf8'))
  check('work secret: version 1 + token + api_base_url + use_code_sessions', sec.version === 1 && sec.session_ingress_token === 'tok' && sec.api_base_url === 'http://x' && sec.use_code_sessions === true)
  const sf = spawnFieldsFor({ sessionId: 's1', sdkUrl: 'wss://h/x', sessionIngressToken: 'tok', epoch: 1 })
  check('spawn fields: {sessionId,sdkUrl,session_ingress_token,workerEpoch,useCcrV2}', sf.sessionId === 's1' && sf.sdkUrl === 'wss://h/x' && sf.session_ingress_token === 'tok' && sf.workerEpoch === 1 && sf.useCcrV2 === true)
  const captured = []
  session('sess_t1').subscribers.add({ write: (w) => captured.push(w) })
  const seq = pushClientEvent('sess_t1', { type: 'user', message: { role: 'user', content: 'hi' } })
  const wire = captured[0] ?? ''
  check('SSE frame: id + event:client_event + data:', wire.startsWith(`id: ${seq}\nevent: client_event\ndata: `))
  const frame = JSON.parse(wire.slice(wire.indexOf('data: ') + 6))
  check('inbound envelope: sequence_num/event_id/event_type/source', frame.sequence_num === seq && !!frame.event_id && frame.event_type === 'user' && frame.source === 'server')
}

// ── Tier 2: spawn contract consumed from the ingress member ──
function tier2() {
  console.log('Tier 2 — spawn contract (consumed from ../ingress/src/spawn.mjs):')
  const args = spawnArgsFor({ sessionId: 'sess_x', sdkUrl: 'wss://claude-staging.fedstart.com:8788/v2/session_ingress/ws/sess_x' })
  const a = args.join(' ')
  check('argv: --print --sdk-url <wss approved-host> --session-id sess_x', a.startsWith('--print --sdk-url wss://claude-staging.fedstart.com:8788/v2/session_ingress/ws/sess_x --session-id sess_x'))
  check('argv: stream-json in/out + --replay-user-messages', a.includes('--input-format stream-json') && a.includes('--output-format stream-json') && a.includes('--replay-user-messages'))
  const env = spawnEnvFor({ caPath: '/ca.pem', token: 'tok_x', epoch: 1, ingressBaseUrl: 'https://claude-staging.fedstart.com:8788' })
  check('env core: KIND=bridge, CCR_V2=1, EPOCH, ACCESS_TOKEN', env.CLAUDE_CODE_ENVIRONMENT_KIND === 'bridge' && env.CLAUDE_CODE_USE_CCR_V2 === '1' && env.CLAUDE_CODE_WORKER_EPOCH === '1' && env.CLAUDE_CODE_SESSION_ACCESS_TOKEN === 'tok_x')
  check('env: NODE_EXTRA_CA_CERTS threaded', env.NODE_EXTRA_CA_CERTS === '/ca.pem')
}

// ── Tier 3: live mock-worker loop against bin/server.mjs ──
async function tier3() {
  console.log('Tier 3 — live mock-worker loop (bin/server.mjs):')
  const srv = spawn('node', [join(here, 'bin/server.mjs')], { env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'ignore', 'inherit'] })
  try {
    for (let i = 0; i < 50; i++) {
      try { await jget('/_state'); break } catch { await sleep(100) }
    }
    const SID = 'sess_selftest'
    const env = await jpost('/v1/environments/bridge', { machine_name: 'selftest', directory: '/tmp', max_sessions: 1, metadata: { worker_type: 'claude_code' } })
    check('register returns environment_id + environment_secret', env.environment_id && env.environment_secret)

    await jpost('/_queue-work', { session: SID })
    const work = await jget(`/v1/environments/${env.environment_id}/work/poll`)
    check('work/poll dispatches a session work item', work?.data?.type === 'session' && work.data.id === SID)
    const secret = JSON.parse(Buffer.from(work.secret, 'base64url').toString('utf8'))
    check('work secret is version 1 with a session_ingress_token', secret.version === 1 && typeof secret.session_ingress_token === 'string')
    check('work secret api_base_url points back at this server', secret.api_base_url === BASE)
    const apiBase = secret.api_base_url

    const reg = await jpost(`/v1/code/sessions/${SID}/worker/register`, { session_id: SID })
    check('worker/register returns a worker_epoch', typeof reg.worker_epoch === 'number')

    const received = []
    const ac = new AbortController()
    const ssePromise = (async () => {
      const resp = await fetch(`${apiBase}/v1/code/sessions/${SID}/worker/events/stream`, { headers: { Accept: 'text/event-stream' }, signal: ac.signal })
      const reader = resp.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          let i
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const fr = buf.slice(0, i)
            buf = buf.slice(i + 2)
            const dataLine = fr.split('\n').find((l) => l.startsWith('data: '))
            if (dataLine) received.push(JSON.parse(dataLine.slice(6)))
          }
        }
      } catch {
        /* aborted */
      }
    })()
    await sleep(200)

    const say = await jpost('/_say', { session: SID, text: 'hello from selftest' })
    check('_say enqueues a client_event and returns a seq', say.ok && typeof say.seq === 'number')
    await sleep(200)

    const userFrame = received.find((f) => f.payload?.type === 'user')
    check('worker received the user client_event over SSE', !!userFrame)
    check('inbound envelope has sequence_num + event_id + source', userFrame && userFrame.sequence_num >= 1 && userFrame.event_id && userFrame.source === 'server')
    check('inbound user payload carries the message content', userFrame?.payload?.message?.content === 'hello from selftest')

    await jput(`/v1/code/sessions/${SID}/worker`, { worker_epoch: reg.worker_epoch, worker_status: 'running' })
    await jpost(`/v1/code/sessions/${SID}/worker/events`, {
      worker_epoch: reg.worker_epoch,
      events: [
        { payload: { type: 'assistant', session_id: SID, message: { id: 'msg_1', role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'hi back' }] }, uuid: 'u1' } },
        { payload: { type: 'result', subtype: 'success', session_id: SID, num_turns: 1, is_error: false, total_cost_usd: 0.01, result: 'ok', uuid: 'u2' } },
      ],
    })
    await jput(`/v1/code/sessions/${SID}/worker`, { worker_epoch: reg.worker_epoch, worker_status: 'idle' })
    await sleep(100)

    const state = await jget('/_state')
    const ss = state.sessions.find((s) => s.id === SID)
    check('server recorded 2 outbound worker events', ss && ss.outbound === 2)
    check('server tracked worker_status transition to idle', ss && ss.status === 'idle')

    ac.abort()
    await ssePromise.catch(() => {})
  } finally {
    srv.kill('SIGTERM')
  }
}

async function main() {
  tier1()
  tier2()
  await tier3()
}

main()
  .catch((e) => {
    console.error('FATAL', e)
    check('test ran without throwing', false)
  })
  .finally(() => {
    const failed = checks.filter((c) => !c.ok)
    console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
    if (failed.length) {
      console.log('FAILED:', failed.map((c) => c.name).join('; '))
      process.exit(1)
    }
    console.log('SELF-CONSISTENCY: PASS (3 tiers — pure builders, ingress spawn contract, live mock-worker loop)')
    console.log('NOTE: not a real-binary test — see scenarios/e2e-joint.mjs + reports/05-redirect-feasibility.md')
    process.exit(0)
  })
