#!/usr/bin/env bun
// scenarios/remote-bridge-e2e.mjs — the mid-term "real remote client" against the bridge path.
// Stands the MA public server on a real port and drives it as a faithful HTTP client via
// remote-client/: createSession + events SSE stream + send. The turn is driven over the PUBLIC
// events API (POST /v1/sessions/{id}/events), which the composition's injected sendToWorker sink
// pushes down the worker data plane — the full remote-client → bridge loop, no broker-side push.
//
//   ⚠️  REAL inference turn (~$0.34, your model channel) + ~/.claude transcript. GATED on RC_E2E_BILL=1.
//
// Run:  RC_E2E_BILL=1 bun scenarios/remote-bridge-e2e.mjs ["<prompt>"]

import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execSync } from 'node:child_process'
import { startIngress } from '../../ccr-ingress/src/transport.mjs'
import { createWireLog } from '../../ccr-ingress/src/wire-log.mjs'
import { capabilitySet } from '../../ccr-ingress/src/capabilities/index.mjs'
import { userTurn } from '../../ccr-ingress/src/protocol.mjs'
import { spawnWorker } from '../../ccr-ingress/src/spawn.mjs'
import { createEngine } from '../../rc-bridge/engine/index.mjs'
import { buildServer } from '../routes/server.ts'
import { createSession, openEventStream, sendEvents } from '../remote-client/client.mjs'

const HOST = 'claude-staging.fedstart.com'
const DATA_PORT = 8788
const DATAPLANE_WSS = `wss://${HOST}:${DATA_PORT}`
const CERT_DIR = new URL('../../ccr-ingress/certs/', import.meta.url).pathname
const CERT = CERT_DIR + 'cert.pem'
const PROMPT = process.argv[2] || 'Reply with exactly the token: E2E-OK'
const CLAUDE = process.env.RC_CLAUDE || process.env.CLAUDE_BIN || 'claude'

const deferred = () => { let resolve; const promise = new Promise((r) => (resolve = r)); return { promise, resolve } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function preflight() {
  let hosts = ''
  try { hosts = execSync(`getent hosts ${HOST}`).toString() } catch {}
  if (!hosts.includes('127.0.0.1')) { console.error(`✗ /etc/hosts missing: 127.0.0.1 ${HOST}`); process.exit(2) }
  if (!existsSync(CERT)) { console.error(`✗ missing ${CERT}`); process.exit(2) }
}

async function main() {
  preflight()
  const findings = mkdtempSync(join(tmpdir(), 'remote-bridge-'))
  const { appendWire } = createWireLog(findings)
  const ready = deferred(); const result = deferred()
  const engine = createEngine(mkdtempSync(join(tmpdir(), 'remote-bridge-engine-')))
  const textOf = (ev) => (ev?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('')
  // The composition owns the ccr-ingress connection, so it wires the bridge send sink. Only a
  // user.message is framed (userTurn); interrupt/user.interrupt have no faithful data-plane frame
  // yet, so they are skipped rather than mis-sent as an empty turn.
  const app = buildServer({ claudeArgv: [], engine, sendToWorker: (_sid, ev) => { if (ev.type === 'user.message') ingress.push(userTurn(textOf(ev))) } })
  const server = Bun.serve({ port: 0, fetch: app.fetch })
  const base = `http://localhost:${server.port}`

  let SID = null
  const ingress = startIngress({
    port: DATA_PORT, useTls: true, certDir: CERT_DIR, capabilities: capabilitySet([], {}), appendWire,
    onSseOpen: () => ready.resolve(),
    onWorkerEvent: (parsed) => { if (SID) app.ingestWorkerEvent(SID, parsed); for (const e of parsed?.events ?? []) if ((e.payload ?? {}).type === 'result') result.resolve(e.payload) },
  })

  let worker
  const seen = []
  try {
    // create via the HTTP remote client (env+agent setup direct), then claim+spawn broker-side.
    const env = await (await fetch(`${base}/v1/environments`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'e', config: { type: 'bridge' } }) })).json()
    const agent = await (await fetch(`${base}/v1/agents`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'a', model: 'claude-opus-4-8' }) })).json()
    const session = await createSession(base, { agent: agent.id, environmentId: env.id }); SID = session.id
    const stream = openEventStream(base, SID, ({ type }) => { seen.push(type); return type === 'session.status_idle' })
    const work = await engine.claimWork(60000, Date.now())
    worker = spawnWorker({ claudeBin: CLAUDE, sessionId: SID, sdkUrl: `${DATAPLANE_WSS}/v2/session_ingress/ws/${SID}`, caPath: CERT, token: `sk-ant-si-fake-${randomUUID()}`, epoch: 1, ingressBaseUrl: `https://${HOST}:${DATA_PORT}` })
    await Promise.race([ready.promise, sleep(45000).then(() => Promise.reject(new Error('no sse-open in 45s')))])
    // drive the turn over the PUBLIC events API (remote-client send) — not broker-side ingress.push.
    await sendEvents(base, SID, [{ type: 'user.message', content: [{ type: 'text', text: PROMPT }] }])
    await Promise.race([result.promise, sleep(120000).then(() => Promise.reject(new Error('no result in 120s')))])
    await Promise.race([stream, sleep(2000)])
    const ok = seen.includes('session.status_idle') && app.store.getSession(SID)?.status === 'idle'
    console.log(`[remote-bridge] SSE seen via HTTP client: ${JSON.stringify(seen)}`)
    console.log(ok ? '\nREMOTE-BRIDGE E2E: ✅ PASS — HTTP remote client created + streamed a real bridge turn to idle' : '\nREMOTE-BRIDGE E2E: ✗ FAIL')
    process.exitCode = ok ? 0 : 1
  } finally {
    try { worker?.kill('SIGTERM') } catch {}; try { ingress.stop() } catch {}; server.stop(true); try { rmSync(findings, { recursive: true, force: true }) } catch {}
  }
}

if (process.env.RC_E2E_BILL === '1') main()
else { console.log('Refusing: spawns a REAL turn (~$0.34) + ~/.claude transcript. Re-run: RC_E2E_BILL=1 bun scenarios/remote-bridge-e2e.mjs'); process.exit(0) }
