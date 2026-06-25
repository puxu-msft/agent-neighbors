// test-orchestrator.mjs — isolation test for the poll→spawn glue (the 3rd-RC half of the E2E).
//
// Proves: control plane /work/poll emits the spawn fields, and orchestrator assembles the EXACT
// bridge worker contract (argv + env) from them — using a STUB worker in place of `claude`.
//
//   ⚠️  Self-consistency only. The real-binary E2E is the joint run with exp/ccr's data plane (a real
//   `claude` worker over the approved-host TLS bypass). This test asserts our half is wired right.
//
// Run:  node test-orchestrator.mjs   (exit 0 = pass)

import { spawn } from 'node:child_process'
import { chmodSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { spawnArgsFor } from './orchestrator.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const PORT = 8801
const CONTROL = `http://127.0.0.1:${PORT}`
const DATAPLANE = 'wss://claude-staging.fedstart.com:8788' // amber-owl's approved-host data plane (per E2E spec)
const STUB = join(here, 'test-stub-worker.mjs')
const STUB_OUT = '/tmp/rc-orch-stub.json'
const FAKE_CA = '/tmp/rc-fake-ca.pem'

const checks = []
const check = (name, cond) => {
  checks.push({ name, ok: !!cond })
  console.log(`  ${cond ? '✓' : '✗'} ${name}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const jget = (p) => fetch(CONTROL + p).then((r) => r.json())
const jpost = (p, b) => fetch(CONTROL + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b ?? {}) }).then((r) => r.json())

// ---- Part A: pure contract assembly (no processes) ----
function testContractAssembly() {
  const { argv, env } = spawnArgsFor(
    { sessionId: 'sess_x', sdkUrl: `${DATAPLANE}/v2/session_ingress/ws/sess_x`, session_ingress_token: 'tok_x', workerEpoch: 1 },
    { claudeBin: 'claude', caCerts: '/some/ca.pem' },
  )
  const a = argv.join(' ')
  check('argv: claude --print --sdk-url <wss approved-host>', a.startsWith('claude --print --sdk-url wss://claude-staging.fedstart.com:8788/v2/session_ingress/ws/sess_x'))
  check('argv: --session-id + stream-json in/out + replay-user-messages', a.includes('--session-id sess_x') && a.includes('--input-format stream-json') && a.includes('--output-format stream-json') && a.includes('--replay-user-messages'))
  check('env: ENVIRONMENT_KIND=bridge, USE_CCR_V2=1', env.CLAUDE_CODE_ENVIRONMENT_KIND === 'bridge' && env.CLAUDE_CODE_USE_CCR_V2 === '1')
  check('env: WORKER_EPOCH + SESSION_ACCESS_TOKEN threaded', env.CLAUDE_CODE_WORKER_EPOCH === '1' && env.CLAUDE_CODE_SESSION_ACCESS_TOKEN === 'tok_x')
  check('env: NODE_EXTRA_CA_CERTS set when caCerts given', env.NODE_EXTRA_CA_CERTS === '/some/ca.pem')
}

// ---- Part B: wired — server + orchestrator + stub worker ----
async function testWired() {
  if (existsSync(STUB_OUT)) rmSync(STUB_OUT)
  chmodSync(STUB, 0o755)

  const srv = spawn('node', [join(here, 'bridge-server.mjs')], {
    env: { ...process.env, PORT: String(PORT), RC_DATAPLANE_WSS: DATAPLANE },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  const orch = spawn('node', [join(here, 'orchestrator.mjs')], {
    env: { ...process.env, RC_CONTROL_BASE: CONTROL, RC_CLAUDE: STUB, RC_NODE_EXTRA_CA_CERTS: FAKE_CA, STUB_OUT, RC_POLL_MS: '300' },
    stdio: ['ignore', 'ignore', 'inherit'],
  })

  try {
    // wait for server ready
    for (let i = 0; i < 50; i++) {
      try { await jget('/_state'); break } catch { await sleep(100) }
    }
    await sleep(600) // let orchestrator register + start polling
    const q = await jpost('/_queue-work', { session: 'sess_e2e' })
    check('queue-work accepted', q.ok)

    // wait for the stub to be spawned and write its capture
    let cap = null
    for (let i = 0; i < 40; i++) {
      if (existsSync(STUB_OUT)) { cap = JSON.parse(readFileSync(STUB_OUT, 'utf8')); break }
      await sleep(150)
    }
    check('orchestrator spawned the worker (stub captured)', !!cap)
    if (cap) {
      const a = cap.argv.join(' ')
      check('spawned argv hits approved-host sdkUrl for the right session', a.includes(`--sdk-url ${DATAPLANE}/v2/session_ingress/ws/sess_e2e`))
      check('spawned argv: --session-id sess_e2e + stream-json contract', a.includes('--session-id sess_e2e') && a.includes('--input-format stream-json') && a.includes('--replay-user-messages'))
      check('spawned env: bridge contract present', cap.env.CLAUDE_CODE_ENVIRONMENT_KIND === 'bridge' && cap.env.CLAUDE_CODE_USE_CCR_V2 === '1' && !!cap.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN)
      check('spawned env: NODE_EXTRA_CA_CERTS = ccr CA path', cap.env.NODE_EXTRA_CA_CERTS === FAKE_CA)
    }
  } finally {
    orch.kill('SIGTERM')
    srv.kill('SIGTERM')
  }
}

async function main() {

  console.log('Part A — contract assembly:')
  testContractAssembly()
  console.log('Part B — wired (server + orchestrator + stub worker):')
  await testWired()

  const failed = checks.filter((c) => !c.ok)
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
  if (failed.length) {
    console.log('FAILED:', failed.map((c) => c.name).join('; '))
    process.exit(1)
  }
  console.log('ORCHESTRATOR GLUE: PASS (poll→spawn assembles the exact bridge worker contract)')
  console.log('NEXT: joint E2E with exp/ccr data plane (real worker over approved-host TLS) — see server/README.md')
  process.exit(0)
}

main().catch((e) => {
  console.error('FATAL', e)
  process.exit(1)
})
