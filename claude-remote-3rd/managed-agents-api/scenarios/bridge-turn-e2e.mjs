#!/usr/bin/env bun
// scenarios/bridge-turn-e2e.mjs — the public-API bridge path, end to end, in ONE process.
// Proves execution backend B (ADR-004): a real turn driven through the *Managed Agents public API*
// (POST /v1/sessions on a `bridge`-type environment) → bridge-driver enqueues on the rc-bridge
// engine → a real `claude` worker is spawned via the ccr-ingress spawn contract → it connects into
// ccr-ingress → we push the user turn → the worker's `result` is fed back through
// app.ingestWorkerEvent and SURFACES as a `session.status_idle` MA event on the session.
//
// The scenario plays the rc-bridge broker's role inline (claim the engine work + spawn), exactly as
// rc-bridge/scenarios/e2e-joint.mjs plays the orchestrator role — the wiring it reuses.
//
//   ⚠️  Runs a REAL inference turn (~$0.34, the user's own model channel) and leaves a real ~/.claude
//   transcript (un-isolated, by design). GATED: only runs when invoked directly AND RC_E2E_BILL=1.
//   Never wired into `test`.
//
// Run:  RC_E2E_BILL=1 bun scenarios/bridge-turn-e2e.mjs ["<prompt>"]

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

const HOST = 'claude-staging.fedstart.com'
const DATA_PORT = 8788
const DATAPLANE_WSS = `wss://${HOST}:${DATA_PORT}`
const CERT_DIR = new URL('../../ccr-ingress/certs/', import.meta.url).pathname
const CERT = CERT_DIR + 'cert.pem'
const PROMPT = process.argv[2] || 'Reply with exactly the token: E2E-OK'
const CLAUDE = process.env.RC_CLAUDE || process.env.CLAUDE_BIN || 'claude'
const H = { 'content-type': 'application/json', 'x-api-key': 'sk-test', 'anthropic-beta': 'managed-agents-2026-04-01' }

function deferred() {
  let resolve
  const promise = new Promise((r) => (resolve = r))
  return { promise, resolve }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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
  const findings = mkdtempSync(join(tmpdir(), 'ma-bridge-e2e-'))
  const { appendWire } = createWireLog(findings)
  const ready = deferred()
  const result = deferred()
  let assistantText = ''

  // 0. the SHARED rc-bridge engine: the MA bridge-driver enqueues onto it, the scenario claims from it.
  const engine = createEngine(mkdtempSync(join(tmpdir(), 'ma-bridge-engine-')))

  // 1. the MA public-API server with the shared engine injected (so bridge sessions enqueue here).
  //    sendToWorker wires the bridge send sink to the ccr-ingress data plane (composition's job).
  //    Only user.message is framed; interrupt has no faithful data-plane frame yet, so it's skipped.
  const textOf = (ev) => (ev?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('')
  const app = buildServer({ claudeArgv: [], engine, sendToWorker: (_sid, ev) => { if (ev.type === 'user.message') ingress.push(userTurn(textOf(ev))) } })

  // 2. ccr-ingress (TLS data plane); the worker's outbound batch is fed straight into the MA session
  //    via app.ingestWorkerEvent — that is the bridge-driver's receive side surfacing MA events.
  let SID = null
  const ingress = startIngress({
    port: DATA_PORT, useTls: true, certDir: CERT_DIR,
    capabilities: capabilitySet([], {}),
    appendWire,
    onSseOpen: () => ready.resolve(),
    onWorkerEvent: (parsed) => {
      if (SID) app.ingestWorkerEvent(SID, parsed) // surface worker events as MA events
      for (const e of parsed?.events ?? []) {
        const p = e.payload ?? {}
        if (p.type === 'assistant') for (const b of p.message?.content ?? []) if (b.type === 'text') assistantText += b.text
        if (p.type === 'result') result.resolve(p)
      }
    },
  })
  console.log(`[ma-e2e] ✓ ccr-ingress (TLS) on ${DATAPLANE_WSS}`)

  let worker
  try {
    // 3. drive the MA PUBLIC API: create a bridge environment + agent + session.
    const env = await (await app.fetch(new Request('http://x/v1/environments', { method: 'POST', headers: H, body: JSON.stringify({ name: 'e', config: { type: 'bridge' } }) }))).json()
    const agent = await (await app.fetch(new Request('http://x/v1/agents', { method: 'POST', headers: H, body: JSON.stringify({ name: 'a', model: 'claude-opus-4-8' }) }))).json()
    const session = await (await app.fetch(new Request('http://x/v1/sessions', { method: 'POST', headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }))).json()
    SID = session.id
    console.log(`[ma-e2e] ✓ created bridge session ${SID} via the public API (enqueued on the rc-bridge engine)`)

    // 4. play the broker: claim the MA-enqueued work off the shared engine, spawn a REAL worker.
    const work = await engine.claimWork(60000, Date.now())
    if (work?.sessionId !== SID) throw new Error(`expected to claim work for ${SID}, got ${JSON.stringify(work)}`)
    const sdkUrl = `${DATAPLANE_WSS}/v2/session_ingress/ws/${SID}`
    worker = spawnWorker({
      claudeBin: CLAUDE, sessionId: SID, sdkUrl, caPath: CERT,
      token: `sk-ant-si-fake-${randomUUID()}`, epoch: 1,
      ingressBaseUrl: `https://${HOST}:${DATA_PORT}`,
    })
    worker.on('error', (e) => console.error('[ma-e2e] worker spawn error:', e.message))
    console.log('[ma-e2e] spawned real claude worker; waiting for it to connect…')

    // 5. await SSE connect → drive the turn over the PUBLIC events API (→ sendToWorker → ingress) → await result.
    await Promise.race([ready.promise, sleep(45000).then(() => Promise.reject(new Error('worker did not connect (sse-open) in 45s')))])
    console.log('[ma-e2e] ✓ worker connected; sending the turn via POST /v1/sessions/{id}/events')
    await app.fetch(new Request(`http://x/v1/sessions/${SID}/events`, { method: 'POST', headers: H, body: JSON.stringify({ events: [{ type: 'user.message', content: [{ type: 'text', text: PROMPT }] }] }) }))
    const res = await Promise.race([result.promise, sleep(120000).then(() => Promise.reject(new Error('no result in 120s')))])
    await sleep(150) // let the result batch flush through ingestWorkerEvent

    // 6. the acceptance assertion: the worker's result SURFACED as a session.status_idle MA event.
    const evTypes = app.store.listEvents(SID, { limit: 1000, page: 0 }).map((e) => e.type)
    const sawIdle = evTypes.includes('session.status_idle')
    const maStatus = app.store.getSession(SID)?.status
    const tokenOk = /E2E-OK/.test(assistantText) || res.result === 'E2E-OK'

    console.log(`\n[ma-e2e] assistant: ${JSON.stringify(assistantText.slice(0, 120))}`)
    console.log(`[ma-e2e] result: ${JSON.stringify({ subtype: res.subtype, is_error: res.is_error, num_turns: res.num_turns, total_cost_usd: res.total_cost_usd })}`)
    console.log(`[ma-e2e] MA session events: ${JSON.stringify(evTypes)}  status=${maStatus}`)
    const ok = tokenOk && sawIdle && maStatus === 'idle'
    console.log(ok
      ? '\nBRIDGE-TURN E2E: ✅ PASS — public-API bridge session → rc-bridge → ccr-ingress → real worker → result surfaced as session.status_idle'
      : `\nBRIDGE-TURN E2E: ✗ FAIL — tokenOk=${tokenOk} sawIdle=${sawIdle} status=${maStatus}`)
    process.exitCode = ok ? 0 : 1
  } finally {
    try { worker?.kill('SIGTERM') } catch {}
    try { ingress.stop() } catch {}
    try { rmSync(findings, { recursive: true, force: true }) } catch {}
  }
}

if (process.env.RC_E2E_BILL === '1') {
  main()
} else {
  console.log('Refusing to run: this spawns a REAL inference turn (~$0.34, your model channel) and leaves a ~/.claude transcript.')
  console.log('Re-run with:  RC_E2E_BILL=1 bun scenarios/bridge-turn-e2e.mjs')
  process.exit(0)
}
