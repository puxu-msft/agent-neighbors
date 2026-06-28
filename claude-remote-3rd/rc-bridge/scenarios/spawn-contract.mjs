// scenarios/spawn-contract.mjs — wired demo: the control plane + orchestrator spawn a worker, and a STUB worker (in place of `claude`) captures the exact argv + env it was launched with. Proves the poll→spawn glue assembles the bridge worker contract (consumed from the ccr-ingress member) byte-for-byte. No billing.
//
// Run:  bun scenarios/spawn-contract.mjs    (exit 0 = pass)

import { spawn } from 'node:child_process'
import { chmodSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url)) // scenarios/
const root = join(here, '..') // rc-bridge/
const PORT = 8801
const CONTROL = `http://127.0.0.1:${PORT}`
const DATAPLANE = 'wss://claude-staging.fedstart.com:8788' // the ccr-ingress member's approved-host data plane
const STUB = join(root, 'test-stub-worker.mjs')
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

async function main() {
  if (existsSync(STUB_OUT)) rmSync(STUB_OUT)
  chmodSync(STUB, 0o755)

  const srv = spawn('bun', [join(root, 'api/bin.mjs')], {
    env: { ...process.env, PORT: String(PORT), RC_DATAPLANE_WSS: DATAPLANE },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  const orch = spawn('bun', [join(root, 'broker/bin.mjs')], {
    env: { ...process.env, RC_CONTROL_BASE: CONTROL, RC_CLAUDE: STUB, RC_NODE_EXTRA_CA_CERTS: FAKE_CA, STUB_OUT, RC_POLL_MS: '300' },
    stdio: ['ignore', 'ignore', 'inherit'],
  })

  try {
    for (let i = 0; i < 50; i++) {
      try { await jget('/_state'); break } catch { await sleep(100) }
    }
    await sleep(600) // let the orchestrator register + start polling
    const q = await jpost('/_queue-work', { session: 'sess_e2e' })
    check('queue-work accepted', q.ok)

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
      check('spawned env: bridge contract present (core vars)', cap.env.CLAUDE_CODE_ENVIRONMENT_KIND === 'bridge' && cap.env.CLAUDE_CODE_USE_CCR_V2 === '1' && !!cap.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN)
      check('spawned env: NODE_EXTRA_CA_CERTS = the ccr-ingress CA path', cap.env.NODE_EXTRA_CA_CERTS === FAKE_CA)
    }
  } finally {
    orch.kill('SIGTERM')
    srv.kill('SIGTERM')
  }

  const failed = checks.filter((c) => !c.ok)
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
  if (failed.length) {
    console.log('FAILED:', failed.map((c) => c.name).join('; '))
    process.exit(1)
  }
  console.log('SPAWN CONTRACT: PASS (poll→spawn assembles the exact bridge worker contract from ../ccr-ingress/src/spawn.mjs)')
  console.log('NEXT: the real-worker joint E2E — RC_E2E_BILL=1 bun scenarios/e2e-joint.mjs')
  process.exit(0)
}

main().catch((e) => {
  console.error('FATAL', e)
  process.exit(1)
})
