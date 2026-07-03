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
