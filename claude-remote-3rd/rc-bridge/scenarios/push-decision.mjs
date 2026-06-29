#!/usr/bin/env bun
// scenarios/push-decision.mjs — exercises the server-driven push DECISION (report 04 §push),
// unbilled: set notification preferences, raise a session to worker_status:"requires_action",
// observe the server's push decision. Pure decision modeling — no real worker, no APNs/FCM.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEngine } from '../engine/index.mjs'
import { handleRcBridge } from '../api/server.mjs'
import { FEATURE } from '../api/notifications.mjs'

const dir = mkdtempSync(join(tmpdir(), 'push-'))
const engine = createEngine(dir)
const J = (p, m, b) => handleRcBridge(new Request('http://x' + p, { method: m, body: b && JSON.stringify(b) }), { engine }).then((r) => r.json())

let ok = true
try {
  // prefs ON → requires_action decides push.
  await J('/api/claude_code/notification/preferences', 'PUT', { preferences: { feature_preference: { [FEATURE]: { enable_push: true, enable_email: true } } } })
  const on = await J('/v1/sessions/s1/worker_status', 'PUT', { worker_status: 'requires_action', pending_action: { type: 'can_use_tool' } })
  const onOk = on.push === true && on.email === true && engine._state.notifications.lastDecision.sessionId === 's1'

  // prefs OFF → no push.
  await J('/api/claude_code/notification/preferences', 'PUT', { preferences: { feature_preference: { [FEATURE]: { enable_push: false, enable_email: false } } } })
  const off = await J('/v1/sessions/s2/worker_status', 'PUT', { worker_status: 'requires_action' })
  const offOk = off.push === false && off.email === false

  // status mirrors back to idle (not stuck on requires_action).
  await J('/v1/sessions/s1/worker_status', 'PUT', { worker_status: 'idle' })
  const statusOk = engine._state.sessions.s1.status === 'idle'

  ok = onOk && offOk && statusOk
  console.log(`[push] prefs-on→push=${on.push}/email=${on.email} ; prefs-off→push=${off.push} ; observable status=${engine._state.sessions.s1.status}`)
  console.log(ok ? '\nPUSH-DECISION: ✅ PASS — requires_action + prefs → decision; default never pushes' : '\nPUSH-DECISION: ✗ FAIL')
} finally { rmSync(dir, { recursive: true, force: true }) }
process.exit(ok ? 0 : 1)
