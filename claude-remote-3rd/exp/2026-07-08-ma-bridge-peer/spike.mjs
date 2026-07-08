#!/usr/bin/env bun
// spike.mjs — B spike: settle U1-reach + U3-mesh with ONE billed bridge-worker turn.
//
// Proves the two GENUINE unknowns for "rc-bridge worker as a first-class peer" (U2 handoff +
// U1-auth are already settled by code-reading — see DESIGN.md). A REAL `--sdk-url` data-plane
// bridge worker is spawned via the full ma-api → rc-bridge engine → ccr-ingress composition
// (mirroring managed-agents-api/scenarios/bridge-turn-e2e.mjs), but ADDITIONALLY carrying:
//   1. a --mcp-config file with an `ma-peers` http entry → ma-api's loopback /mcp (operator-token
//      auth for the spike; the impl mints a per-worker token — U1-auth is code-settled), and
//   2. a curated CLAUDE_CONFIG_DIR enabling intercom + a worker cwd pinning STORAGE_BACKEND to an
//      ephemeral redis (mirroring managed-agents-api/test/s5-meshjoin.live.test.ts).
//
// ONE turn drives: "call the ma-peers list_sessions tool, then reply DONE". Two INDEPENDENT oracles:
//   • U1-reach: ma-api's own observeToolCalls fires with an mcp__ma-peers__list_sessions call
//     arriving over /mcp (the --sdk-url worker reached us + honored --mcp-config). NOT the worker's words.
//   • U3-mesh: the ephemeral-redis mesh store shows the worker's self/beat/alias under claude's own
//     sid (written by the SessionStart intercom hook), read DIRECTLY from redis.
//
//   ⚠️  Runs a REAL inference turn (~$0.34, the user's own model channel). GATED: RC_E2E_BILL=1.
//
// Run:  RC_E2E_BILL=1 bun exp/2026-07-08-ma-bridge-peer/spike.mjs

import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execSync, execFileSync } from 'node:child_process'
import { startIngress } from '../../ccr-ingress/src/transport.mjs'
import { createWireLog } from '../../ccr-ingress/src/wire-log.mjs'
import { capabilitySet } from '../../ccr-ingress/src/capabilities/index.mjs'
import { toolMitm } from '../../ccr-ingress/src/capabilities/tool-mitm.mjs'
import { userTurn } from '../../ccr-ingress/src/protocol.mjs'
import { spawnArgsFor, spawnEnvFor, resolveClaudeBin } from '../../ccr-ingress/src/spawn.mjs'
import { spawn as nodeSpawn } from 'node:child_process'
import { createEngine } from '../../rc-bridge/engine/index.mjs'
import { buildServer } from '../../managed-agents-api/routes/server.ts'
import { readRuntime } from '../../managed-agents-api/core/runtime.ts'

const HOST = 'claude-staging.fedstart.com'
const DATA_PORT = 8788
const DATAPLANE_WSS = `wss://${HOST}:${DATA_PORT}`
const CERT_DIR = new URL('../../ccr-ingress/certs/', import.meta.url).pathname
const CERT = CERT_DIR + 'cert.pem'
const CLAUDE = process.env.RC_CLAUDE || process.env.CLAUDE_BIN || resolveClaudeBin()
const REPO_ROOT = join(import.meta.dir, '..', '..', '..')
const H = { 'content-type': 'application/json', 'x-api-key': 'sk-test', 'anthropic-beta': 'managed-agents-2026-04-01' }
const REDIS_SERVER_CANDIDATES = ['/home/linuxbrew/.linuxbrew/bin/redis-server', '/usr/bin/redis-server', '/usr/local/bin/redis-server']

function deferred() { let resolve; const promise = new Promise((r) => (resolve = r)); return { promise, resolve } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function findRedisServer() { for (const p of REDIS_SERVER_CANDIDATES) if (existsSync(p)) return p; try { return execFileSync('bash', ['-lc', 'command -v redis-server || true'], { encoding: 'utf8' }).trim() || null } catch { return null } }

function preflight() {
  let hosts = ''
  try { hosts = execSync(`getent hosts ${HOST}`).toString() } catch {}
  if (!hosts.includes('127.0.0.1')) { console.error(`✗ /etc/hosts missing: 127.0.0.1 ${HOST}`); process.exit(2) }
  if (!existsSync(CERT)) { console.error(`✗ missing ${CERT}`); process.exit(2) }
  if (!findRedisServer()) { console.error('✗ no redis-server'); process.exit(2) }
}

async function startEphemeralRedis(bin, port, dir) {
  const proc = Bun.spawn([bin, '--port', String(port), '--save', '', '--appendonly', 'no', '--dir', dir], { stdout: 'ignore', stderr: 'ignore' })
  const url = `redis://127.0.0.1:${port}`
  for (let i = 0; i < 50; i++) {
    try { const c = new Bun.RedisClient(url); await c.connect(); await c.send('PING', []); c.close(); return { proc, url } } catch { await sleep(100) }
  }
  try { proc.kill() } catch {}
  throw new Error(`ephemeral redis on ${port} never became ready`)
}

async function main() {
  preflight()
  const REDIS_SERVER = findRedisServer()
  const findings = mkdtempSync(join(tmpdir(), 'ma-bridge-spike-'))
  const { appendWire } = createWireLog(findings)
  const port = 20000 + Math.floor(Math.random() * 15000)
  const ns = `b-spike-${Math.random().toString(36).slice(2, 10)}`
  const redisUrl = `redis://127.0.0.1:${port}`
  const prefix = `intercom:{${ns}}:`
  const selfKey = (sid) => `${prefix}session:self:${sid}`
  const beatKey = (sid) => `${prefix}session:self:${sid}:beat`
  const aliasesKey = `${prefix}aliases`

  // Curated worker config-dir (intercom-enabled) + worker cwd (pins STORAGE_BACKEND to ephemeral redis).
  const cfgDir = mkdtempSync(join(tmpdir(), 'b-spike-cfg-'))
  const workerCwd = mkdtempSync(join(tmpdir(), 'b-spike-cwd-'))

  const ready = deferred()
  const result = deferred()
  let assistantText = ''
  let SID = null
  const toolCallsSeen = [] // U1-reach oracle: {caller, toolName}

  const redisRoot = mkdtempSync(join(tmpdir(), 'b-spike-redis-'))
  let redis, oracle, worker, ingress, app, server
  redis = await startEphemeralRedis(REDIS_SERVER, port, redisRoot)
  oracle = new Bun.RedisClient(redisUrl); await oracle.connect()

  try {
    // ── Curated config: onboarding + trust for repo (marketplace source) and worker cwd (project settings).
    writeFileSync(join(cfgDir, '.claude.json'), JSON.stringify({
      hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true, firstStartTime: new Date().toISOString(),
      projects: { [REPO_ROOT]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true }, [workerCwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
    }, null, 2))
    writeFileSync(join(cfgDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'intercom@xps-marketplace': true },
      extraKnownMarketplaces: { 'xps-marketplace': { source: { source: 'directory', path: REPO_ROOT } } },
      enableAllProjectMcpServers: false,
    }, null, 2))
    mkdirSync(join(workerCwd, '.claude'), { recursive: true })
    writeFileSync(join(workerCwd, '.claude', 'settings.json'), JSON.stringify({
      pluginConfigs: { 'intercom@xps-marketplace': { options: { STORAGE_BACKEND: redisUrl } } },
    }, null, 2))

    // Install intercom into the curated config dir (local directory marketplace; no network, not billed).
    const cliEnv = { ...process.env, CLAUDE_CONFIG_DIR: cfgDir }
    execFileSync('claude', ['plugin', 'marketplace', 'add', REPO_ROOT], { env: cliEnv, stdio: 'ignore' })
    execFileSync('claude', ['plugin', 'install', 'intercom@xps-marketplace', '--config', 'RUNTIME=bun', '--config', `STORAGE_BACKEND=${redisUrl}`], { env: cliEnv, stdio: 'ignore' })

    // ── the SHARED rc-bridge engine + ma-api server (bridge sessions enqueue on it).
    const engine = createEngine(mkdtempSync(join(tmpdir(), 'b-spike-engine-')))
    const textOf = (ev) => (ev?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('')

    // Serve ma-api on a real loopback port so the worker's ma-peers callback reaches it. Mutable holder
    // so mcpBaseUrl (the injected MA_MCP_URL) matches the ephemeral port (P4/P5 pattern).
    let appRef
    server = Bun.serve({ port: 0, fetch: (req) => appRef.fetch(req) })
    const base = `http://127.0.0.1:${server.port}`
    app = buildServer({ claudeArgv: [], dataDir: mkdtempSync(join(tmpdir(), 'b-spike-data-')), mcpBaseUrl: base, engine, sendToWorker: (_sid, ev) => { if (ev.type === 'user.message') ingress.push(userTurn(textOf(ev))) } })
    appRef = app

    // U1-reach oracle: record every /mcp tool call with its resolved caller.
    app.mcp.observeToolCalls((caller, toolName) => { toolCallsSeen.push({ caller, toolName }) })

    // ── ccr-ingress (TLS data plane); worker outbound batch → app.ingestWorkerEvent.
    // PERMISSION APPROACH (spike variant, settling BLOCKER-2). Two ways to make the worker's peer-tool
    // call not hang on a can_use_tool gate over the ccr-ingress data plane:
    //   default:            the ingress auto-approves via toolMitm (CCR_AUTO_APPROVE) — data-plane owned.
    //   SPIKE_ALLOWLIST=1:  the spawn argv carries --allowedTools mcp__ma-peers__* --strict-mcp-config
    //                       (the cloud allowlist recipe) and the ingress runs NO auto-approve — proving
    //                       the allowlist alone suppresses the gate (ma-api/spawn-contract owned).
    const useAllowlist = process.env.SPIKE_ALLOWLIST === '1'
    // bypass + allowlist both run WITHOUT data-plane auto-approve (the permission comes from the argv, not toolMitm).
    const caps = (useAllowlist || process.env.SPIKE_BYPASS === '1') ? [] : [toolMitm]
    ingress = startIngress({
      port: DATA_PORT, useTls: true, certDir: CERT_DIR, capabilities: capabilitySet(caps, {}), appendWire,
      onSseOpen: () => ready.resolve(),
      onWorkerEvent: (parsed) => {
        if (SID) app.ingestWorkerEvent(SID, parsed)
        for (const e of parsed?.events ?? []) {
          const p = e.payload ?? {}
          if (p.type === 'assistant') for (const b of p.message?.content ?? []) if (b.type === 'text') assistantText += b.text
          if (p.type === 'result') result.resolve(p)
        }
      },
    })
    console.log(`[b-spike] ✓ ccr-ingress (TLS) on ${DATAPLANE_WSS}`)

    // ── drive the ma-api PUBLIC API: bridge env + agent + session.
    const env = await (await app.fetch(new Request('http://x/v1/environments', { method: 'POST', headers: H, body: JSON.stringify({ name: 'e', config: { type: 'bridge' } }) }))).json()
    const agent = await (await app.fetch(new Request('http://x/v1/agents', { method: 'POST', headers: H, body: JSON.stringify({ name: 'a', model: 'claude-opus-4-8' }) }))).json()
    const session = await (await app.fetch(new Request('http://x/v1/sessions', { method: 'POST', headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }))).json()
    SID = session.id
    const claudeSid = readRuntime(app.store.getSession(SID)).claude_session_id
    console.log(`[b-spike] ✓ bridge session ${SID} (claudeSid=${claudeSid ?? '(none — bridge has no ma:runtime today)'})`)

    // ── play the broker: claim the work, spawn a REAL --sdk-url worker WITH the spike's injected
    //    identity: a hand-written --mcp-config (ma-peers → loopback /mcp, operator token) + curated cfgDir + cwd.
    const work = await engine.claimWork(60000, Date.now())
    if (work?.sessionId !== SID) throw new Error(`expected work for ${SID}, got ${JSON.stringify(work)}`)
    const sdkUrl = `${DATAPLANE_WSS}/v2/session_ingress/ws/${SID}`

    // The ma-peers callback config, materialized as a real file (the impl writes this from core/mcp-config.ts).
    // Spike uses a LITERAL url (operator-tokenless loopback) — U1-auth (token→worker identity) is code-settled.
    const mcpConfigPath = join(findings, 'ma-mcp-spike.json')
    writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { 'ma-peers': { type: 'http', url: `${base}/mcp` } } }))

    // Spawn args: the ccr-ingress contract + --mcp-config (the spike proves a --sdk-url worker honors it).
    //   SPIKE_ALLOWLIST=1: cloud allowlist recipe (--allowedTools mcp__ma-peers__* --strict-mcp-config), no auto-approve.
    //   SPIKE_BYPASS=1:    --permission-mode bypassPermissions, NO allowlist, no auto-approve — settles whether
    //                      bypass mode makes the peer NON-SUBSET (its own built-ins callable) + ma-peers callable
    //                      WITHOUT enumerating tools (the M1 fix candidate: spawn_peer already defaults cloud to bypass).
    //   default:           data-plane auto-approve (toolMitm).
    const useBypass = process.env.SPIKE_BYPASS === '1'
    const args = [...spawnArgsFor({ sessionId: SID, sdkUrl }), '--mcp-config', mcpConfigPath]
    if (useAllowlist) args.push('--allowedTools', 'mcp__ma-peers__*', '--strict-mcp-config')
    if (useBypass) args.push('--permission-mode', 'bypassPermissions')
    console.log(`[b-spike] permission approach: ${useBypass ? 'BYPASS (--permission-mode bypassPermissions, no allowlist, no auto-approve)' : useAllowlist ? 'ALLOWLIST (--allowedTools, no auto-approve)' : 'DATA-PLANE auto-approve (toolMitm)'}`)
    const spawnEnv = spawnEnvFor({ caPath: CERT, token: `sk-ant-si-fake-${randomUUID()}`, epoch: 1, ingressBaseUrl: `https://${HOST}:${DATA_PORT}`, configDir: cfgDir, namespace: ns })
    worker = nodeSpawn(CLAUDE, args, { cwd: workerCwd, env: spawnEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    worker.on('error', (e) => console.error('[b-spike] worker spawn error:', e.message))
    console.log('[b-spike] spawned real --sdk-url worker WITH --mcp-config; waiting for connect…')

    await Promise.race([ready.promise, sleep(45000).then(() => Promise.reject(new Error('worker did not connect in 45s')))])
    console.log('[b-spike] ✓ worker connected; sending the turn')

    // ONE turn: exercise the ma-peers MCP client (U1-reach) — SessionStart hook fires at turn start (U3-mesh).
    // In BYPASS mode ALSO drive a built-in (Bash) to prove the peer is NON-SUBSET (its own tools callable) without
    // an enumerated allowlist (the M1 fix candidate). A non-ma-peers built-in hanging on can_use_tool = subset.
    const turnText = useBypass
      ? `First, use the Bash tool to run: echo SPIKE-BUILTIN-OK. Then call the MCP tool mcp__ma-peers__list_sessions ` +
        `(no arguments). After both return, reply with exactly: DONE`
      : `You have MCP tools from a server named "ma-peers". Call the tool named list_sessions ` +
        `(fully-qualified mcp__ma-peers__list_sessions) with no arguments. After it returns, reply with exactly: DONE`
    await app.fetch(new Request(`http://x/v1/sessions/${SID}/events`, { method: 'POST', headers: H, body: JSON.stringify({ events: [{ type: 'user.message', content: [{ type: 'text', text: turnText }] }] }) }))
    const res = await Promise.race([result.promise, sleep(120000).then(() => Promise.reject(new Error('no result in 120s')))])
    await sleep(300)

    // ── U1-reach ORACLE: an ma-peers tool call arrived over /mcp (worker reached us + honored --mcp-config).
    const maPeersCalls = toolCallsSeen.filter((t) => t.toolName === 'list_sessions')
    const u1Reach = maPeersCalls.length >= 1
    console.log(`[b-spike] U1-reach: ma-peers tool calls seen = ${JSON.stringify(toolCallsSeen.map((t) => ({ tool: t.toolName, caller: t.caller?.kind })))}`)

    // ── U3-mesh ORACLE: worker registered in the ephemeral mesh (self/beat/alias under claude's sid).
    let registered = false, checkSid = claudeSid
    // Bridge sessions have no ma:runtime today, so we may not know claude's sid up front. Discover it from
    // the mesh: the worker registers under ITS OWN sid; find any self record that appeared during the run.
    for (let i = 0; i < 60 && !registered; i++) {
      if (checkSid) registered = Number(await oracle.send('EXISTS', [selfKey(checkSid)])) === 1
      if (!registered) {
        // scan aliases for any freshly-registered sid
        const aliases = await oracle.send('HGETALL', [aliasesKey])
        for (const v of Object.values(aliases ?? {})) { try { const r = JSON.parse(v); if (r.sid) { checkSid = r.sid; } } catch {} }
        if (checkSid) registered = Number(await oracle.send('EXISTS', [selfKey(checkSid)])) === 1
      }
      if (!registered) await sleep(1000)
    }
    const beatExists = checkSid ? Number(await oracle.send('EXISTS', [beatKey(checkSid)])) : 0
    const aliasesHash = await oracle.send('HGETALL', [aliasesKey])
    const u3Mesh = registered && beatExists === 1
    console.log(`[b-spike] U3-mesh: registered=${registered} beat=${beatExists} sid=${checkSid} aliases=${JSON.stringify(aliasesHash)}`)

    console.log(`\n[b-spike] assistant: ${JSON.stringify(assistantText.slice(0, 120))}`)
    console.log(`[b-spike] result: ${JSON.stringify({ subtype: res.subtype, is_error: res.is_error, total_cost_usd: res.total_cost_usd })}`)

    const ok = u1Reach && u3Mesh
    console.log(ok
      ? '\nB SPIKE: ✅ PASS — a --sdk-url bridge worker (1) honored --mcp-config + reached ma-api /mcp (U1-reach), (2) ran SessionStart hooks + joined the intercom mesh (U3-mesh). U2 handoff + U1-auth code-settled.'
      : `\nB SPIKE: ✗ FAIL — u1Reach=${u1Reach} u3Mesh=${u3Mesh}  (see oracle dumps above)`)
    process.exitCode = ok ? 0 : 1
  } finally {
    try { worker?.kill('SIGTERM') } catch {}
    try { ingress?.stop() } catch {}
    try { await app?.shutdown() } catch {}
    try { server?.stop(true) } catch {}
    try { if (oracle) { await oracle.send('FLUSHALL', []); oracle.close() } } catch {}
    try { redis?.proc?.kill() } catch {}
    for (const d of [findings, cfgDir, workerCwd, redisRoot]) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
  }
}

if (process.env.RC_E2E_BILL === '1') {
  main()
} else {
  console.log('Refusing to run: spawns a REAL inference turn (~$0.34, your model channel).')
  console.log('Re-run with:  RC_E2E_BILL=1 bun exp/2026-07-08-ma-bridge-peer/spike.mjs')
  process.exit(0)
}
