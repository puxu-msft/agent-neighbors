// server.mjs — composes the third-party Remote Control bridge server from the operator + control-plane +
// data-plane handler groups. A permissive, dependency-free implementation of BOTH bridge planes (see
// ../reports/): a protocol observatory that accepts whatever a real (redirected) `claude` sends, and a
// driver that injects a `user` turn and prints the worker's outbound events.
//
// Dispatch order is the original single-file order (operator → control → data → 404); the three groups'
// routes do not overlap, so the split is byte-identical.
import http from 'node:http'
import { handleOperator } from './operator.mjs'
import { handleControlPlane } from './control-plane.mjs'
import { handleDataPlane } from './data-plane.mjs'
import { log, redactHeaders } from './log.mjs'
import { readBody, json } from './http-util.mjs'

export const PORT = Number(process.env.PORT || 8787)
export const BASE = `http://127.0.0.1:${PORT}` // handed to the worker as the data-plane api_base_url

// Data-plane base the spawned worker's --sdk-url points at. For a JOINT E2E with the ingress member, set
// this to the approved-host TLS endpoint ingress serves (e.g. wss://claude-staging.fedstart.com:8788).
// Defaults to this server's own /v1/code/... data plane over plain ws (self-test only — a real worker
// needs the ingress TLS-bypass to reach an approved host). The orchestrator reads work.spawn.sdkUrl.
export const DATAPLANE_WSS = process.env.RC_DATAPLANE_WSS || `ws://127.0.0.1:${PORT}`

// createServer({ base, dataplaneWss }) — opts override the env-derived defaults. The in-process E2E uses
// this to point the data plane at the ingress member without relying on env-load ordering (ESM imports
// are hoisted, so env set in the importing module would be too late for the module-level consts above).
export function createServer({ base = BASE, dataplaneWss = DATAPLANE_WSS } = {}) {
  return http.createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, base)
    const ctx = { pathname, searchParams, method: req.method, BASE: base, DATAPLANE_WSS: dataplaneWss }
    if (await handleOperator(req, res, ctx)) return
    if (await handleControlPlane(req, res, ctx)) return
    if (await handleDataPlane(req, res, ctx)) return
    // fall-through: log unknown routes so the observatory captures anything we missed
    await readBody(req)
    log('in', `UNHANDLED ${req.method} ${pathname}`, { headers: redactHeaders(req.headers) })
    json(res, 404, { error: 'unhandled', method: req.method, path: pathname })
  })
}

export function listen(port = PORT, opts = {}) {
  const server = createServer(opts)
  server.listen(port, '127.0.0.1', () => {
    log('·', `third-party bridge server on ${opts.base ?? BASE}`)
    log('·', `point a (patched) claude at it:  CLAUDE_BRIDGE_BASE_URL=${opts.base ?? BASE}  (needs the bundle patch — see README)`)
    log('·', `drive it:  node bin/drive.mjs say <sessionId> "your prompt"   |   self-test: node test-selfcheck.mjs`)
  })
  return server
}
