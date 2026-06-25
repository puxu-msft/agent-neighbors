// test-selfcheck.mjs — self-consistency test for bridge-server.mjs.
//
// Spawns the server and plays BOTH roles around it: the operator (queues work, injects a user turn)
// and a MOCK worker (registers, opens the inbound SSE stream, emits assistant/result events).
// Exercises the full loop: register env → poll work → decode work secret → worker register →
// SSE inbound → operator /_say → worker receives → worker POSTs outbound events.
//
//   ⚠️  This proves the SERVER is an internally-consistent implementation of the documented protocol.
//   It does NOT prove a real `claude` binary will connect — the independent oracle is a redirected
//   stock binary (see ../reports/05-redirect-feasibility.md). Self-consistent ≠ verified against the
//   real wire peer.
//
// Run:  node test-selfcheck.mjs     (exit 0 = pass, 1 = fail)

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const PORT = 8799
const BASE = `http://127.0.0.1:${PORT}`
const here = dirname(fileURLToPath(import.meta.url))

const checks = []
const check = (name, cond) => {
  checks.push({ name, ok: !!cond })
  console.log(`  ${cond ? '✓' : '✗'} ${name}`)
}
const jpost = (p, body) => fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }).then((r) => r.json())
const jput = (p, body) => fetch(BASE + p, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }).then((r) => r.json())
const jget = (p) => fetch(BASE + p).then((r) => r.json())
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const srv = spawn('node', [join(here, 'bridge-server.mjs')], { env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'ignore', 'inherit'] })

async function waitReady() {
  for (let i = 0; i < 50; i++) {
    try {
      await jget('/_state')
      return
    } catch {
      await sleep(100)
    }
  }
  throw new Error('server did not start')
}

async function main() {
  await waitReady()
  const SID = 'sess_selftest'

  // 1. control plane: register environment
  const env = await jpost('/v1/environments/bridge', { machine_name: 'selftest', directory: '/tmp', max_sessions: 1, metadata: { worker_type: 'claude_code' } })
  check('register returns environment_id + environment_secret', env.environment_id && env.environment_secret)

  // 2-3. queue work, then poll it; decode the work secret and confirm it steers the data plane to us
  await jpost('/_queue-work', { session: SID })
  const work = await jget(`/v1/environments/${env.environment_id}/work/poll`)
  check('work/poll dispatches a session work item', work?.data?.type === 'session' && work.data.id === SID)
  const secret = JSON.parse(Buffer.from(work.secret, 'base64url').toString('utf8'))
  check('work secret is version 1 with a session_ingress_token', secret.version === 1 && typeof secret.session_ingress_token === 'string')
  check('work secret api_base_url points back at this server', secret.api_base_url === BASE)
  const apiBase = secret.api_base_url

  // 4. data plane: worker register
  const reg = await jpost(`/v1/code/sessions/${SID}/worker/register`, { session_id: SID })
  check('worker/register returns a worker_epoch', typeof reg.worker_epoch === 'number')

  // 5. open the inbound SSE stream as the worker; collect frames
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
          const frame = buf.slice(0, i)
          buf = buf.slice(i + 2)
          const dataLine = frame.split('\n').find((l) => l.startsWith('data: '))
          if (dataLine) received.push(JSON.parse(dataLine.slice(6)))
        }
      }
    } catch {
      /* aborted */
    }
  })()
  await sleep(200) // let the SSE subscription register

  // 6. operator injects a user turn
  const say = await jpost('/_say', { session: SID, text: 'hello from selftest' })
  check('_say enqueues a client_event and returns a seq', say.ok && typeof say.seq === 'number')
  await sleep(200)

  // 7. worker should have received exactly that user event over SSE
  const userFrame = received.find((f) => f.payload?.type === 'user')
  check('worker received the user client_event over SSE', !!userFrame)
  check('inbound envelope has sequence_num + event_id + source', userFrame && userFrame.sequence_num >= 1 && userFrame.event_id && userFrame.source === 'server')
  check('inbound user payload carries the message content', userFrame?.payload?.message?.content === 'hello from selftest')

  // 8. worker emits outbound assistant + result events (report 04)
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

  // 9. server state should reflect both outbound events and the idle status
  const state = await jget('/_state')
  const ss = state.sessions.find((s) => s.id === SID)
  check('server recorded 2 outbound worker events', ss && ss.outbound === 2)
  check('server tracked worker_status transition to idle', ss && ss.status === 'idle')

  ac.abort()
  await ssePromise.catch(() => {})
}

main()
  .catch((e) => {
    console.error('FATAL', e)
    check('test ran without throwing', false)
  })
  .finally(async () => {
    srv.kill('SIGTERM')
    const failed = checks.filter((c) => !c.ok)
    console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
    if (failed.length) {
      console.log('FAILED:', failed.map((c) => c.name).join('; '))
      process.exit(1)
    }
    console.log('SELF-CONSISTENCY: PASS  (server implements the documented protocol loop)')
    console.log('NOTE: not a real-binary test — see reports/05-redirect-feasibility.md')
    process.exit(0)
  })
