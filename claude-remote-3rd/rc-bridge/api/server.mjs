// server.mjs — composes the third-party Remote Control bridge server from the operator + control-plane handler groups. A permissive, dependency-free implementation of the bridge control plane (see ../reports/): a protocol observatory that accepts whatever a real (redirected) `claude` sends. The data plane is now ccr-ingress (ADR-016) and no longer lives here.
//
// Dispatch order is operator → control → 404; the two groups' routes do not overlap.
import http from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { handleOperator } from './operator.mjs'
import { handleControlPlane } from './control-plane.mjs'
import { log, redactHeaders } from './log.mjs'
import { readBody, json } from './http-util.mjs'
import { createEngine } from '../engine/index.mjs'

export const PORT = Number(process.env.PORT || 8787)
export const BASE = `http://127.0.0.1:${PORT}` // handed to the worker as the data-plane api_base_url

// Data-plane base the spawned worker's --sdk-url points at. For a JOINT E2E with the ccr-ingress member, set this to the approved-host TLS endpoint ccr-ingress serves (e.g. wss://claude-staging.fedstart.com:8788).
// Defaults to plain ws (self-test only — a real worker needs the ccr-ingress TLS-bypass to reach an approved host). The orchestrator reads work.spawn.sdkUrl.
export const DATAPLANE_WSS = process.env.RC_DATAPLANE_WSS || `ws://127.0.0.1:${PORT}`

// createServer({ base, dataplaneWss, dataDir }) — opts override the env-derived defaults. The in-process E2E uses this to point the data plane at the ccr-ingress member without relying on env-load ordering (ESM imports are hoisted, so env set in the importing module would be too late for the module-level consts above). One engine is constructed at startup and threaded through ctx.
export function createServer({ base = BASE, dataplaneWss = DATAPLANE_WSS, dataDir } = {}) {
  const engine = createEngine(dataDir ?? process.env.RC_DATA_DIR ?? mkdtempSync(join(tmpdir(), 'rc-bridge-')))
  return http.createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, base)
    const ctx = { pathname, searchParams, method: req.method, BASE: base, DATAPLANE_WSS: dataplaneWss, engine }
    if (await handleOperator(req, res, ctx)) return
    if (await handleControlPlane(req, res, ctx)) return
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
    log('·', `drive it:  bun broker/drive.mjs say <sessionId> "your prompt"   |   self-test: bun test-selfcheck.mjs`)
  })
  return server
}

// handleRcBridge(request: Request, ctx: { engine, base?, dataplaneWss? }): Promise<Response | null>
// Runs the SAME operator + control-plane routing against a fetch Request, returning a Response when
// rc-bridge owns the route, or null to fall through (Stage 5 co-mount hands the fall-through to managed-agents-api).
export async function handleRcBridge(request, ctx) {
  const url = new URL(request.url)
  const bodyText = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text()
  const req = Readable.from(bodyText ? [bodyText] : [])
  req.method = request.method; req.url = url.pathname + url.search
  req.headers = Object.fromEntries(request.headers)
  let status = 200; const headers = {}; const chunks = []
  const res = {
    writeHead(code, h) { status = code; if (h) Object.assign(headers, h); return res },
    setHeader(k, v) { headers[k] = v },
    write(c) { chunks.push(c) },
    end(c) { if (c != null) chunks.push(c) },
  }
  const rctx = { ...ctx, pathname: url.pathname, searchParams: url.searchParams, method: request.method }
  if (await handleOperator(req, res, rctx)) return new Response(chunks.join(''), { status, headers })
  if (await handleControlPlane(req, res, rctx)) return new Response(chunks.join(''), { status, headers })
  return null
}
