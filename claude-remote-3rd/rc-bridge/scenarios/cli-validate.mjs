#!/usr/bin/env bun
// scenarios/cli-validate.mjs — unbilled real-CLI byte oracle for rc-bridge's data plane.
// spawn-contract.mjs proves the spawn argv/env WE assemble; e2e-joint.mjs proves a full turn but
// bills (~$0.34). This fills the gap: a REAL `claude` worker connects to rc-bridge⨝ccr-ingress and
// speaks the real connect-handshake bytes (SSE-open → GET/PUT worker status). It costs $0 because
// NO turn is injected (no /__inject, worker stdin is ignored) → no /v1/messages → no billing; that
// invariant, not inference stubbing, is the safety property. fakeInference is set as a harmless
// belt-and-suspenders. The fidelity claim is "the real CLI accepts our data-plane wire and connects",
// not "a turn completes" (that stays e2e-joint). Mirrors managed-agents-api/test/sdk.e2e.test.ts.
//
// Run:  RC_CLI_VALIDATE=1 bun scenarios/cli-validate.mjs
import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execSync } from 'node:child_process'
import { startIngress } from '../../ccr-ingress/src/transport.mjs'
import { createWireLog } from '../../ccr-ingress/src/wire-log.mjs'
import { capabilitySet } from '../../ccr-ingress/src/capabilities/index.mjs'
import { spawnWorker } from '../../ccr-ingress/src/spawn.mjs'
import { createServer } from '../api/server.mjs'

const HOST = 'claude-staging.fedstart.com'
const DATA_PORT = 8788
const CTRL_PORT = 8787
const CTRL = `http://127.0.0.1:${CTRL_PORT}`
const DATAPLANE_WSS = `wss://${HOST}:${DATA_PORT}`
const CERT_DIR = new URL('../../ccr-ingress/certs/', import.meta.url).pathname
const CERT = CERT_DIR + 'cert.pem'
const CLAUDE = process.env.RC_CLAUDE || process.env.CLAUDE_BIN || 'claude'

const deferred = () => { let resolve; const promise = new Promise((r) => (resolve = r)); return { promise, resolve } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const jpost = (p, b) => fetch(CTRL + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b ?? {}) }).then((r) => r.json())

function preflight() {
  let hosts = ''
  try { hosts = execSync(`getent hosts ${HOST}`).toString() } catch {}
  if (!hosts.includes('127.0.0.1')) { console.error(`✗ /etc/hosts missing: 127.0.0.1 ${HOST}`); process.exit(2) }
  if (!existsSync(CERT)) { console.error(`✗ missing ${CERT} (regen: ../../ccr-ingress/E2E-spawn-contract.md)`); process.exit(2) }
}

async function main() {
  preflight()
  const findings = mkdtempSync(join(tmpdir(), 'rc-cli-validate-'))
  const sse = deferred()
  const seen = new Set()
  const { appendWire } = createWireLog(findings)
  // Observe every wire hit: register/status are real CLI POST/PUTs, sse-open is the connect.
  const observe = (rec) => { if (rec?.dir === 'sse-open') { seen.add('sse-open'); sse.resolve() } if (rec?.path?.endsWith('/worker/register')) seen.add('register'); if (rec?.path?.endsWith('/worker') && rec.method) seen.add('worker-status'); appendWire(rec) }

  const ingress = startIngress({ port: DATA_PORT, useTls: true, certDir: CERT_DIR, capabilities: capabilitySet([], { fakeInference: true }), appendWire: observe, onSseOpen: () => sse.resolve() })
  const ctrl = createServer({ dataplaneWss: DATAPLANE_WSS })
  await new Promise((r) => ctrl.listen(CTRL_PORT, '127.0.0.1', r))

  let worker
  try {
    const env = await jpost('/v1/environments/bridge', { machine_name: 'cli', max_sessions: 1, metadata: { worker_type: 'claude_code' } })
    await jpost('/_queue-work', { session: 'sess_cli' })
    const work = await fetch(`${CTRL}/v1/environments/${env.environment_id}/work/poll`).then((r) => r.json())
    const { sessionId, sdkUrl, session_ingress_token, workerEpoch } = work.spawn
    worker = spawnWorker({ claudeBin: CLAUDE, sessionId, sdkUrl, caPath: CERT, token: session_ingress_token, epoch: workerEpoch, ingressBaseUrl: `https://${HOST}:${DATA_PORT}` })
    worker.on('error', (e) => console.error('[cli] worker spawn error:', e.message))
    // connect handshake only — no turn injected, so no inference, $0.
    await Promise.race([sse.promise, sleep(45000).then(() => Promise.reject(new Error('no sse-open in 45s — CLI never connected (login? bin?)')))])
    await sleep(1500) // let the status GET/PUT land
    // Observed contract for claude-code/2.1.191: SSE-open + GET/PUT /worker (idle status). register
    // POST is optional (this build skips it), so it's recorded but not required.
    const ok = seen.has('sse-open') && seen.has('worker-status')
    console.log(`[cli] real-CLI connect bytes: ${JSON.stringify([...seen])}`)
    console.log(ok ? '\nCLI-VALIDATE: ✅ PASS — real claude CLI connects + speaks rc-bridge⨝ccr-ingress data-plane bytes ($0)' : '\nCLI-VALIDATE: ✗ FAIL')
    process.exitCode = ok ? 0 : 1
  } finally {
    try { worker?.kill('SIGTERM') } catch {}; try { ingress.stop() } catch {}; try { ctrl.close() } catch {}; try { rmSync(findings, { recursive: true, force: true }) } catch {}
  }
}

if (process.env.RC_CLI_VALIDATE === '1') main()
else { console.log('Refusing: spawns a REAL claude worker (needs login + ~/.claude). $0 — no turn injected, no inference. Re-run: RC_CLI_VALIDATE=1 bun scenarios/cli-validate.mjs'); process.exit(0) }
