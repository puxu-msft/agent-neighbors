#!/usr/bin/env bun
// broker/drive.mjs — operator CLI for the running rc-bridge server (talks to its /_* operator API).
//
//   bun broker/drive.mjs state                      # dump environments / sessions / work queue
//   bun broker/drive.mjs queue-work [sessionId]      # queue a work item (orchestrator spawns it on next poll)
//   bun broker/drive.mjs say <sessionId> <text...>   # inject a user turn into a session's inbound SSE stream
//
// Env: PORT (default 8787)

const BASE = `http://127.0.0.1:${process.env.PORT || 8787}`
const [cmd, ...rest] = process.argv.slice(2)

const post = (p, body) => fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }).then((r) => r.json())
const get = (p) => fetch(BASE + p).then((r) => r.json())

try {
  if (cmd === 'state') {
    console.log(JSON.stringify(await get('/_state'), null, 2))
  } else if (cmd === 'queue-work') {
    console.log(await post('/_queue-work', rest[0] ? { session: rest[0] } : {}))
  } else if (cmd === 'say') {
    const [sid, ...words] = rest
    if (!sid || !words.length) throw new Error('usage: drive.mjs say <sessionId> <text...>')
    console.log(await post('/_say', { session: sid, text: words.join(' ') }))
  } else {
    console.log('usage:\n  bun broker/drive.mjs state\n  bun broker/drive.mjs queue-work [sessionId]\n  bun broker/drive.mjs say <sessionId> <text...>')
    process.exit(cmd ? 1 : 0)
  }
} catch (e) {
  console.error('error:', e.message, `(is the api server running on ${BASE}?)`)
  process.exit(1)
}
