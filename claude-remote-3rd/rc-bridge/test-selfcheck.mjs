// test-selfcheck.mjs — 3-tier guard for the rc-bridge member's CONTROL PLANE + OPERATOR + ENGINE.
// No real binary, no billing. The data plane now lives in ccr-ingress (ADR-016) and is covered by
// ITS own byte-guard + the billed joint E2E (scenarios/e2e-joint.mjs); nothing here drives it.
//
// Tier 1 (pure builders): work-secret bytes + spawn-fields shape (the control-plane → orchestrator seam).
// Tier 2 (spawn contract): the bridge worker spawn contract, consumed from the ccr-ingress member (single source).
// Tier 3 (live):          spawn `bun api/bin.mjs` and drive control-plane + operator + engine over HTTP —
//                         register → queue → poll (work secret + spawn fields) → ack → /_state drained,
//                         _say validation/409, and the DD2 lease-reclaim-on-poll proof end-to-end.
//
//   ⚠️  Self-consistency only. It does NOT prove a real `claude` connects — that is the in-process joint E2E
//       (scenarios/e2e-joint.mjs, real worker via the ccr-ingress member). Self-consistent ≠ real-wire-verified.
//
// Run:  bun test-selfcheck.mjs     (exit 0 = pass, 1 = fail)

import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { workSecretFor, spawnFieldsFor } from './engine/work.mjs'
import { spawnArgsFor, spawnEnvFor } from '../ccr-ingress/src/spawn.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const PORT = 8799
const BASE = `http://127.0.0.1:${PORT}`

const checks = []
const check = (name, cond) => {
  checks.push({ name, ok: !!cond })
  console.log(`  ${cond ? '✓' : '✗'} ${name}`)
}
const jpostRaw = (p, body) => fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) })
const jpost = (p, body) => jpostRaw(p, body).then((r) => r.json())
const jget = (p) => fetch(BASE + p).then((r) => r.json())
const jgetText = (p) => fetch(BASE + p).then((r) => r.text())
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── Tier 1: pure builders (no process) ──
function tier1() {
  console.log('Tier 1 — pure work-secret / spawn-fields builders:')
  const sec = JSON.parse(Buffer.from(workSecretFor({ sessionIngressToken: 'tok', apiBaseUrl: 'http://x' }), 'base64url').toString('utf8'))
  check('work secret: version 1 + token + api_base_url + use_code_sessions', sec.version === 1 && sec.session_ingress_token === 'tok' && sec.api_base_url === 'http://x' && sec.use_code_sessions === true)
  const sf = spawnFieldsFor({ sessionId: 's1', sdkUrl: 'wss://h/x', sessionIngressToken: 'tok', epoch: 1 })
  check('spawn fields: {sessionId,sdkUrl,session_ingress_token,workerEpoch,useCcrV2}', sf.sessionId === 's1' && sf.sdkUrl === 'wss://h/x' && sf.session_ingress_token === 'tok' && sf.workerEpoch === 1 && sf.useCcrV2 === true)
}

// ── Tier 2: spawn contract consumed from the ccr-ingress member ──
function tier2() {
  console.log('Tier 2 — spawn contract (consumed from ../ccr-ingress/src/spawn.mjs):')
  const args = spawnArgsFor({ sessionId: 'sess_x', sdkUrl: 'wss://claude-staging.fedstart.com:8788/v2/session_ingress/ws/sess_x' })
  const a = args.join(' ')
  check('argv: --print --sdk-url <wss approved-host> --session-id sess_x', a.startsWith('--print --sdk-url wss://claude-staging.fedstart.com:8788/v2/session_ingress/ws/sess_x --session-id sess_x'))
  check('argv: stream-json in/out + --replay-user-messages', a.includes('--input-format stream-json') && a.includes('--output-format stream-json') && a.includes('--replay-user-messages'))
  const env = spawnEnvFor({ caPath: '/ca.pem', token: 'tok_x', epoch: 1, ingressBaseUrl: 'https://claude-staging.fedstart.com:8788' })
  check('env core: KIND=bridge, CCR_V2=1, EPOCH, ACCESS_TOKEN', env.CLAUDE_CODE_ENVIRONMENT_KIND === 'bridge' && env.CLAUDE_CODE_USE_CCR_V2 === '1' && env.CLAUDE_CODE_WORKER_EPOCH === '1' && env.CLAUDE_CODE_SESSION_ACCESS_TOKEN === 'tok_x')
  check('env: NODE_EXTRA_CA_CERTS threaded', env.NODE_EXTRA_CA_CERTS === '/ca.pem')
}

// ── Tier 3: live control-plane + operator + engine over `bun api/bin.mjs` ──
async function tier3() {
  console.log('Tier 3 — live control-plane + operator + engine (bun api/bin.mjs):')
  const dataDir = mkdtempSync(join(tmpdir(), 'rc-selfcheck-'))
  const srv = spawn('bun', [join(here, 'api/bin.mjs')], {
    env: { ...process.env, PORT: String(PORT), RC_DATA_DIR: dataDir, RC_LEASE_MS: '500' },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  try {
    for (let i = 0; i < 50; i++) {
      try { await jget('/_state'); break } catch { await sleep(100) }
    }

    // ── control-plane + operator + engine happy path ──
    const SID = 'sess_selftest'
    const env = await jpost('/v1/environments/bridge', { machine_name: 'selftest', directory: '/tmp', max_sessions: 1, metadata: { worker_type: 'claude_code' } })
    check('register returns environment_id + environment_secret', env.environment_id && env.environment_secret)

    await jpost('/_queue-work', { session: SID })
    const work = await jget(`/v1/environments/${env.environment_id}/work/poll`)
    check('work/poll dispatches a session work item', work?.data?.type === 'session' && work.data.id === SID)
    const secret = JSON.parse(Buffer.from(work.secret, 'base64url').toString('utf8'))
    check('work secret is version 1 with a session_ingress_token', secret.version === 1 && typeof secret.session_ingress_token === 'string')
    check('work secret api_base_url points back at this server', secret.api_base_url === BASE)
    check('work.spawn has sessionId/sdkUrl/session_ingress_token/workerEpoch/useCcrV2',
      work.spawn?.sessionId === SID && typeof work.spawn?.sdkUrl === 'string' && typeof work.spawn?.session_ingress_token === 'string' &&
      typeof work.spawn?.workerEpoch === 'number' && work.spawn?.useCcrV2 === true)

    const ack = await jpost(`/v1/environments/${env.environment_id}/work/${work.id}/ack`, {})
    check('work/ack returns ok', ack.ok === true)

    const state = await jget('/_state')
    check('engine _state lists the registered environment', state.environments.some((e) => e.id === env.environment_id))
    check('engine workQueue drained after claim (empty queued)', Array.isArray(state.workQueue) && state.workQueue.length === 0)

    // ── operator _say: validation-first 400, then 409 (no connected worker — the data plane is ccr-ingress) ──
    const sayBad = await jpostRaw('/_say', {})
    check('_say {} → 400 (validation first)', sayBad.status === 400)
    const sayNoWorker = await jpostRaw('/_say', { session: SID, text: 'hi' })
    check('_say {session,text} → 409 (no connected worker; data plane is ccr-ingress)', sayNoWorker.status === 409)

    // ── DD2: lease-reclaim-on-poll end-to-end (RC_LEASE_MS=500 on this server) ──
    const SID2 = 'sess_reclaim'
    await jpost('/_queue-work', { session: SID2 })
    const w1 = await jget(`/v1/environments/${env.environment_id}/work/poll`)
    check('reclaim: first poll claims+dispatches SID2', w1?.data?.id === SID2)
    const w2text = await jgetText(`/v1/environments/${env.environment_id}/work/poll`)
    check('reclaim: immediate re-poll empty (item under lease, nothing re-dispatched)', w2text === '')
    await sleep(700) // lease (500ms) expires → dead worker
    const w3 = await jget(`/v1/environments/${env.environment_id}/work/poll`)
    check('reclaim: post-lease poll recovers+re-dispatches the SAME SID2 (never lost)', w3?.data?.id === SID2)
  } finally {
    srv.kill('SIGTERM')
    try { rmSync(dataDir, { recursive: true, force: true }) } catch {}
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
    console.log('SELF-CONSISTENCY: PASS (3 tiers — pure builders, ccr-ingress spawn contract, live control+operator+engine incl. lease-reclaim)')
    console.log('NOTE: not a real-binary test — see scenarios/e2e-joint.mjs + reports/05-redirect-feasibility.md')
    process.exit(0)
  })
