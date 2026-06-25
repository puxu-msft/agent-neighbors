// orchestrator.mjs — the poll→spawn glue that turns the 3rd-RC control plane into a bridge orchestrator.
//
// In the real product this role is `claude remote-control` (server mode): it registers an environment,
// polls the bridge work queue, and spawns a worker per work item. We can't redirect that stock
// orchestrator (control-plane base is pinned + the local eligibility gate). So we BECOME the orchestrator:
// register with OUR control plane (bridge-server.mjs), poll OUR /work/poll, and spawn a real `claude`
// worker per the bridge worker contract — which then connects to the DATA plane (exp/ccr's ingress over
// an approved host + TLS bypass). Confirmed feasible + seam-exact with amber-owl (exp/ccr).
//
// Spawn contract (byte-identical to ccr's l1.sh; app.pretty.js L319539 / $uf L319988):
//   claude --print --sdk-url <sdkUrl> --session-id <sid>
//          --input-format stream-json --output-format stream-json --replay-user-messages
//   env: CLAUDE_CODE_ENVIRONMENT_KIND=bridge  CLAUDE_CODE_USE_CCR_V2=1
//        CLAUDE_CODE_WORKER_EPOCH=<n>  CLAUDE_CODE_SESSION_ACCESS_TOKEN=<token>
//        [NODE_EXTRA_CA_CERTS=<ccr CA>]   ← so the worker trusts ccr's self-signed approved-host cert
//
// Run:  node orchestrator.mjs            (then `node drive.mjs queue-work` to make it spawn a worker)
// Env:  RC_CONTROL_BASE (default http://127.0.0.1:8787 — our control plane)
//       RC_CLAUDE       (default "claude" — override with a stub for isolation tests)
//       RC_NODE_EXTRA_CA_CERTS (path to ccr's self-signed CA, for the joint E2E)
//       RC_POLL_MS      (default 1000)

import { spawn } from 'node:child_process'

const CONTROL = (process.env.RC_CONTROL_BASE || 'http://127.0.0.1:8787').replace(/\/$/, '')
const CLAUDE = process.env.RC_CLAUDE || 'claude'
const CA = process.env.RC_NODE_EXTRA_CA_CERTS || ''
const POLL_MS = Number(process.env.RC_POLL_MS || 1000)

// Assemble the exact argv + env for a work item's spawn fields. Pure + exported so tests can assert the
// contract without actually launching a process.
export function spawnArgsFor(spawnFields, { claudeBin = CLAUDE, caCerts = CA } = {}) {
  const { sessionId, sdkUrl, session_ingress_token, workerEpoch } = spawnFields
  const argv = [
    claudeBin,
    '--print',
    '--sdk-url', sdkUrl,
    '--session-id', sessionId,
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--replay-user-messages',
  ]
  const env = {
    CLAUDE_CODE_ENVIRONMENT_KIND: 'bridge',
    CLAUDE_CODE_USE_CCR_V2: '1',
    CLAUDE_CODE_WORKER_EPOCH: String(workerEpoch ?? 1),
    CLAUDE_CODE_SESSION_ACCESS_TOKEN: session_ingress_token,
  }
  if (caCerts) env.NODE_EXTRA_CA_CERTS = caCerts
  return { argv, env }
}

function spawnWorker(spawnFields) {
  const { argv, env } = spawnArgsFor(spawnFields)
  console.log(`[orchestrator] spawn worker session=${spawnFields.sessionId}: ${argv.join(' ')}`)
  if (CA) console.log(`[orchestrator]   NODE_EXTRA_CA_CERTS=${CA}`)
  const child = spawn(argv[0], argv.slice(1), { env: { ...process.env, ...env }, stdio: ['pipe', 'inherit', 'inherit'] })
  child.on('exit', (code) => console.log(`[orchestrator] worker session=${spawnFields.sessionId} exited code=${code}`))
  child.on('error', (e) => console.error(`[orchestrator] worker spawn error: ${e.message}`))
  return child
}

async function jpost(path, body) {
  const r = await fetch(CONTROL + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) })
  return r.json()
}

async function main() {
  // 1. register this machine as a bridge environment (mirrors what `claude remote-control` does).
  //    Retry — the control plane may not be up yet; an orchestrator shouldn't die on a cold start.
  let env
  for (let i = 0; ; i++) {
    try {
      env = await jpost('/v1/environments/bridge', {
        machine_name: 'orchestrator',
        directory: process.cwd(),
        max_sessions: 32,
        metadata: { worker_type: 'claude_code' },
      })
      if (env?.environment_id) break
    } catch (e) {
      if (i === 0) console.error(`[orchestrator] waiting for control plane at ${CONTROL} … (${e.message})`)
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  console.log(`[orchestrator] registered environment ${env.environment_id}`)

  // 2. poll for work; spawn a worker per item
  const spawned = new Set()
  for (;;) {
    let work
    try {
      const r = await fetch(`${CONTROL}/v1/environments/${env.environment_id}/work/poll`)
      const text = await r.text()
      work = text ? JSON.parse(text) : null
    } catch (e) {
      console.error(`[orchestrator] poll error: ${e.message} (is bridge-server.mjs up on ${CONTROL}?)`)
    }
    if (work?.spawn && !spawned.has(work.id)) {
      spawned.add(work.id)
      await jpost(`/v1/environments/${env.environment_id}/work/${work.id}/ack`, {})
      spawnWorker(work.spawn)
    }
    await new Promise((r) => setTimeout(r, POLL_MS))
  }
}

// Only run the daemon when invoked directly (so tests can import spawnArgsFor cleanly).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error('[orchestrator] fatal', e)
    process.exit(1)
  })
}
