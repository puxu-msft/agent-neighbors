import { test, expect } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEngine } from '../engine/index.mjs'
import { handleRcBridge } from './server.mjs'
import { FEATURE } from './notifications.mjs'

// Drive the real control plane the way the server does (report harness, cf. scenarios/push-decision.mjs).
const drive = (engine) => (p, m, b) =>
  handleRcBridge(new Request('http://x' + p, { method: m, body: b && JSON.stringify(b) }), { engine }).then((r) => r.json())

test('session status + notification prefs persist across an engine restart (control-plane → store)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rcb-cp-'))

  const a = drive(createEngine(dir))
  await a('/v1/sessions', 'POST', { id: 'sess_x' }) // → created
  await a('/v1/sessions/sess_x/worker_status', 'PUT', { worker_status: 'requires_action', pending_action: { type: 'can_use_tool' } })
  await a('/api/claude_code/notification/preferences', 'PUT', { preferences: { feature_preference: { [FEATURE]: { enable_push: true, enable_email: false } } } })

  // restart: fresh engine over the same dir — everything must come back from SQLite
  const engineB = createEngine(dir)
  const b = drive(engineB)
  expect((await b('/v1/sessions/sess_x')).status).toBe('requires_action') // session status survived
  const prefs = await b('/api/claude_code/notification/preferences')
  expect(prefs.preferences.feature_preference[FEATURE].enable_push).toBe(true) // prefs survived
  expect(engineB._state.notifications.lastDecision.sessionId).toBe('sess_x') // lastDecision survived
})

test('a malformed PUT preferences is a true no-op (persists nothing, returns the all-off default)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rcb-cp-'))
  const engine = createEngine(dir)
  const a = drive(engine)

  const r = await a('/api/claude_code/notification/preferences', 'PUT', { nope: true })
  expect(r.preferences.feature_preference[FEATURE].enable_push).toBe(false) // default all-off returned
  expect(engine.getNotifications()).toBeNull() // nothing materialized/persisted on rejected input
})

test('GET on an unknown session returns unknown without persisting a placeholder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rcb-cp-'))
  const engine = createEngine(dir)
  const a = drive(engine)

  expect((await a('/v1/sessions/never_seen')).status).toBe('unknown')
  expect(engine.getSession('never_seen')).toBeUndefined() // read did not create a durable row
})

// The canonical 9 identity fields ma-api rides on a bridge-peer work item (spec §4.3). Independent
// oracle: constructed here directly, NOT echoed from the impl.
const IDENTITY = {
  mcpUrl: 'https://mcp.example/ma-peers',
  parent: 'sess_parent',
  treeId: 'tree_1',
  depth: 2,
  cwd: '/work/peer',
  configDir: '/cfg/isolated',
  permissionMode: 'bypassPermissions',
  mcpConfig: { mcpServers: { 'ma-peers': {} } },
  callbackCapable: true,
}

test('/work/poll forwards the FULL ma-peers identity payload off the claimed work item (no truncation)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rcb-cp-'))
  const engine = createEngine(dir)
  const a = drive(engine)

  const reg = await a('/v1/environments/bridge', 'POST', { machine_name: 'x', directory: '/tmp', max_sessions: 1 })
  // ma-api (a later task) enqueues the item WITH the identity payload; simulate that by enqueuing directly.
  await engine.enqueueWork({ id: 'work_1', sessionId: 'sess_peer', ...IDENTITY })

  const poll = await a(`/v1/environments/${reg.environment_id}/work/poll`, 'GET')
  // every identity field survives into spawn, byte-equal to what ma-api put on the item
  for (const [k, v] of Object.entries(IDENTITY)) expect(poll.spawn[k]).toEqual(v)
  // the orthogonal base fields are still there (self-minted ingress token is its own data-plane credential)
  expect(poll.spawn.sessionId).toBe('sess_peer')
  expect(poll.spawn.useCcrV2).toBe(true)
  expect(poll.spawn.workerEpoch).toBe(1)
  expect(typeof poll.spawn.session_ingress_token).toBe('string')
  expect(poll.spawn.session_ingress_token).not.toBe(poll.spawn.sessionId) // data-plane token orthogonal to the callback identity (the ma id)
})

test('/work/poll on a bare work item returns today shape (no identity keys leak)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rcb-cp-'))
  const engine = createEngine(dir)
  const a = drive(engine)

  const reg = await a('/v1/environments/bridge', 'POST', { machine_name: 'x', directory: '/tmp', max_sessions: 1 })
  await engine.enqueueWork({ id: 'work_bare', sessionId: 'sess_bare' })

  const poll = await a(`/v1/environments/${reg.environment_id}/work/poll`, 'GET')
  expect(poll.spawn).toEqual({
    sessionId: 'sess_bare',
    sdkUrl: poll.spawn.sdkUrl,
    session_ingress_token: poll.spawn.session_ingress_token,
    workerEpoch: 1,
    useCcrV2: true,
  })
  for (const k of Object.keys(IDENTITY)) expect(k in poll.spawn).toBe(false) // no phantom identity keys
})
