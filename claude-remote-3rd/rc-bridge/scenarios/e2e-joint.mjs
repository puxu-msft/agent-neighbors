#!/usr/bin/env bun
// scenarios/e2e-joint.mjs — the full third-party bridge E2E in ONE process, the cleanest expression of "CCR ⊂ RC": this rc-bridge member imports the ccr-ingress member's library and drives a real `claude` worker end to end. It replaces the old multi-process e2e-joint.sh (path-spawn `bun ccr-ingress/server.mjs` + shell e2e-inject.sh + wire-log grep) with in-process promises.
//
// Flow: start ingress (TLS, port 8788, in-process) → start rc-bridge's server (node:http, port 8787) → register env + queue a session via rc-bridge → poll /work/poll for spawn fields → spawn a REAL claude worker (ccr-ingress spawn contract) → it connects to the in-process ingress (onSseOpen) → push a user turn in-process → await the worker's `result` → assert E2E-OK → cleanup.
//
//   ⚠️  Runs a REAL inference turn (~$0.34, the user's own model channel) and leaves a real ~/.claude transcript (un-isolated, by design — matches the original joint run). GATED: only runs when invoked directly AND RC_E2E_BILL=1. Never wired into `test`.
//
// Run:  RC_E2E_BILL=1 bun scenarios/e2e-joint.mjs ["<prompt>"]

import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execSync } from 'node:child_process'
import { startIngress } from '../../ccr-ingress/src/transport.mjs'
import { createWireLog } from '../../ccr-ingress/src/wire-log.mjs'
import { capabilitySet } from '../../ccr-ingress/src/capabilities/index.mjs'
import { userTurn } from '../../ccr-ingress/src/protocol.mjs'
import { spawnWorker } from '../../ccr-ingress/src/spawn.mjs'
import { createServer } from '../api/server.mjs'

const HOST = 'claude-staging.fedstart.com'
const DATA_PORT = 8788
const CTRL_PORT = 8787
const CTRL = `http://127.0.0.1:${CTRL_PORT}`
const DATAPLANE_WSS = `wss://${HOST}:${DATA_PORT}`
const CERT_DIR = new URL('../../ccr-ingress/certs/', import.meta.url).pathname
const CERT = CERT_DIR + 'cert.pem'
const PROMPT = process.argv[2] || 'Reply with exactly the token: E2E-OK'
const CLAUDE = process.env.RC_CLAUDE || process.env.CLAUDE_BIN || 'claude'

function deferred() {
  let resolve
  const promise = new Promise((r) => (resolve = r))
  return { promise, resolve }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const jpost = (p, b) => fetch(CTRL + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b ?? {}) }).then((r) => r.json())

function preflight() {
  let hosts = ''
  try { hosts = execSync(`getent hosts ${HOST}`).toString() } catch {}
  if (!hosts.includes('127.0.0.1')) {
    console.error(`✗ /etc/hosts missing: 127.0.0.1 ${HOST}  (needed so the worker's --sdk-url approved host resolves locally)`)
    process.exit(2)
  }
  if (!existsSync(CERT)) {
    console.error(`✗ missing ${CERT}  (self-signed cert, SAN=${HOST}; regen recipe in ../../ccr-ingress/E2E-spawn-contract.md)`)
    process.exit(2)
  }
}

async function main() {
  preflight()
  const findings = mkdtempSync(join(tmpdir(), 'rc-e2e-'))
  const { appendWire } = createWireLog(findings)
  const ready = deferred()
  const result = deferred()
  let assistantText = ''

  // 1. ingress (TLS) in-process, with in-process ready/result signals (no wire-log grep)
  const ingress = startIngress({
    port: DATA_PORT, useTls: true, certDir: CERT_DIR,
    capabilities: capabilitySet([], {}), // passive ingress, no capabilities
    appendWire,
    onSseOpen: () => ready.resolve(),
    onWorkerEvent: (parsed) => {
      for (const e of parsed?.events ?? []) {
        const p = e.payload ?? {}
        if (p.type === 'assistant') for (const b of p.message?.content ?? []) if (b.type === 'text') assistantText += b.text
        if (p.type === 'result') result.resolve(p)
      }
    },
  })
  console.log(`[e2e] ✓ ingress (TLS) on ${DATAPLANE_WSS}`)

  // 2. rc-bridge's server (node:http; bun runs it), data plane steered at the ingress
  const ctrl = createServer({ dataplaneWss: DATAPLANE_WSS })
  await new Promise((r) => ctrl.listen(CTRL_PORT, '127.0.0.1', r))
  console.log(`[e2e] ✓ control plane on ${CTRL}`)

  let worker
  try {
    // 3. drive the control plane: register env → queue session → poll for spawn fields
    const env = await jpost('/v1/environments/bridge', { machine_name: 'e2e', max_sessions: 1, metadata: { worker_type: 'claude_code' } })
    await jpost('/_queue-work', { session: 'sess_e2e' })
    const work = await fetch(`${CTRL}/v1/environments/${env.environment_id}/work/poll`).then((r) => r.json())
    const { sessionId, sdkUrl, session_ingress_token, workerEpoch } = work.spawn
    console.log(`[e2e] work dispatched: session=${sessionId} sdkUrl=${sdkUrl}`)

    // 4. spawn a REAL worker via the ccr-ingress spawn contract (the same contract rc-bridge's orchestrator uses)
    worker = spawnWorker({
      claudeBin: CLAUDE, sessionId, sdkUrl, caPath: CERT,
      token: session_ingress_token, epoch: workerEpoch,
      ingressBaseUrl: `https://${HOST}:${DATA_PORT}`,
    })
    worker.on('error', (e) => console.error('[e2e] worker spawn error:', e.message))
    console.log('[e2e] spawned real claude worker; waiting for it to connect…')

    // 5. await SSE connect → push the user turn in-process → await the worker's result
    await Promise.race([ready.promise, sleep(45000).then(() => Promise.reject(new Error('worker did not connect (sse-open) in 45s')))])
    console.log('[e2e] ✓ worker connected (sse-open); injecting the turn')
    ingress.push(userTurn(PROMPT))
    const res = await Promise.race([result.promise, sleep(120000).then(() => Promise.reject(new Error('no result in 120s')))])

    const ok = /E2E-OK/.test(assistantText) || res.result === 'E2E-OK'
    console.log(`\n[e2e] assistant: ${JSON.stringify(assistantText.slice(0, 120))}`)
    console.log(`[e2e] result: ${JSON.stringify({ subtype: res.subtype, is_error: res.is_error, num_turns: res.num_turns, total_cost_usd: res.total_cost_usd })}`)
    console.log(ok ? '\nE2E: ✅ PASS — real worker driven rc-bridge⨝ccr-ingress → E2E-OK' : '\nE2E: ✗ FAIL — token not returned')
    process.exitCode = ok ? 0 : 1
  } finally {
    try { worker?.kill('SIGTERM') } catch {}
    try { ingress.stop() } catch {}
    try { ctrl.close() } catch {}
    try { rmSync(findings, { recursive: true, force: true }) } catch {}
  }
}

if (process.env.RC_E2E_BILL === '1') {
  main()
} else {
  console.log('Refusing to run: this spawns a REAL inference turn (~$0.34, your model channel) and leaves a ~/.claude transcript.')
  console.log('Re-run with:  RC_E2E_BILL=1 bun scenarios/e2e-joint.mjs')
  process.exit(0)
}
