// orchestrator.mjs — the poll→spawn glue that turns the control plane into a bridge orchestrator.
//
// In the real product this role is `claude remote-control` (server mode): it registers an environment, polls the bridge work queue, and spawns a worker per work item. We can't redirect that stock orchestrator (control-plane base is pinned + the local eligibility gate). So we BECOME the orchestrator: register with OUR control plane, poll OUR /work/poll, and spawn a real `claude` worker per the bridge worker contract — which then connects to the DATA plane (the `ccr-ingress` member, over an approved host + TLS bypass).
//
// The spawn contract is the single source of truth in the `ccr-ingress` member's src/spawn.mjs (consumed here directly — no duplication). We keep our OWN bin resolution (`claude` on PATH) rather than ccr-ingress's resolveClaudeBin (which expects a VSCode-bundled native binary).
//
// Run:  bun broker/bin.mjs        (then `bun broker/drive.mjs queue-work` to make it spawn a worker)
// Env:  RC_CONTROL_BASE (default http://127.0.0.1:8787 — our control plane)
//       RC_CLAUDE / CLAUDE_BIN (default "claude" on PATH — override with a stub for contract tests)
//       RC_NODE_EXTRA_CA_CERTS (path to ccr-ingress's self-signed CA, for the joint E2E)
//       RC_POLL_MS      (default 1000)
//       RC_HEARTBEAT_MS (default 10000 — must be shorter than the engine's lease/reclaim window)

import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnArgsFor, spawnEnvFor } from '../../ccr-ingress/src/spawn.mjs'

const CONTROL = (process.env.RC_CONTROL_BASE || 'http://127.0.0.1:8787').replace(/\/$/, '')
const CLAUDE = process.env.RC_CLAUDE || process.env.CLAUDE_BIN || 'claude'
const CA = process.env.RC_NODE_EXTRA_CA_CERTS || ''
const POLL_MS = Number(process.env.RC_POLL_MS || 1000)
const HEARTBEAT_MS = Number(process.env.RC_HEARTBEAT_MS || 10000)

function ingressBaseFromSdkUrl(sdkUrl) {
  try {
    return new URL(sdkUrl.replace(/^wss:/, 'https:')).origin
  } catch {
    return undefined
  }
}

// buildSpawnInvocation — the PURE builder that turns a `/work/poll` spawn descriptor into the exact
// {bin, args, options:{cwd,env}, mcpConfigPath} we hand to spawn(). Splitting it out lets the argv/env/
// options be asserted without launching a real `claude` (BP4/BP7 drift guard).
//
// A bridge PEER carries the ma-peers identity payload (spec §4.3: mcpUrl/parent/treeId/depth/cwd/configDir/
// permissionMode/mcpConfig/callbackCapable); a BARE work item ({sessionId,sdkUrl,session_ingress_token,
// workerEpoch,useCcrV2}) carries none. Transparent-id: `callbackCapable` is the EXPLICIT load-bearing peer
// signal (was the presence of `workerToken`); the callback credential is the base `sessionId` (the worker's
// own ma id). Every identity-derived addition is gated on it, so a bare item produces the byte-identical
// argv/env/options as before B (BP7). All arg/env building DELEGATES to the shared ccr-ingress builders.
export function buildSpawnInvocation(spawnFields) {
  const {
    sessionId, sdkUrl, session_ingress_token, workerEpoch,
    // identity payload (present only for a callback-capable bridge peer). treeId rides the item for
    // ma-api-side ownership; it is NOT part of the worker's spawn env, so it is destructured but unused here.
    mcpUrl, parent, treeId, depth, cwd, configDir, permissionMode, mcpConfig, callbackCapable,
  } = spawnFields
  const isPeer = callbackCapable === true
  void treeId

  let identity, mcpConfigPath
  if (isPeer) {
    // Transparent-id: the callback identity is the worker's OWN ma id (the base sessionId), presented as
    // MA_MCP_SESSION in the child env — no secret token.
    identity = { remoteSessionId: sessionId, mcpUrl, parent, spawnDepth: depth }
    if (mcpConfig !== undefined) {
      // The ma-peers config rides on the item as CONTENT (JSON with ${VAR} placeholders — the token
      // itself rides in the env, not the file). Materialize it to a per-spawn scratch file on the
      // worker's host; cleanupSpawnInvocation unlinks it when the child exits (MINOR-8, no leak).
      const dir = mkdtempSync(join(tmpdir(), 'rc-orch-mcp-'))
      mcpConfigPath = join(dir, 'ma-peers.json')
      writeFileSync(mcpConfigPath, typeof mcpConfig === 'string' ? mcpConfig : JSON.stringify(mcpConfig))
    }
  }

  const args = spawnArgsFor({ sessionId, sdkUrl, mcpConfigPath, permissionMode: isPeer ? permissionMode : undefined }) // ccr-ingress contract — flags only, no bin
  const env = spawnEnvFor({
    caPath: CA,
    token: session_ingress_token,
    epoch: workerEpoch,
    ingressBaseUrl: ingressBaseFromSdkUrl(sdkUrl),
    configDir: isPeer ? configDir : undefined, // isolated CLAUDE_CONFIG_DIR for the peer (§4.1a)
    identity, // undefined for a bare item → no S5 identity env, keeps ccr-poc-test default (BP7)
  })
  return { bin: CLAUDE, args, options: { cwd: isPeer ? cwd : undefined, env }, mcpConfigPath } // cwd = C2's landing (undefined for bare → inherit, byte-unchanged)
}

// cleanupSpawnInvocation — unlink the per-spawn ma-peers scratch file (+ its temp dir). Wired into the
// child's 'exit'/'error' handlers so no per-peer temp file leaks. No-op + safe for a bare invocation.
export function cleanupSpawnInvocation({ mcpConfigPath }) {
  if (!mcpConfigPath) return
  try { rmSync(dirname(mcpConfigPath), { recursive: true, force: true }) } catch {}
}

// spawnWorker — build the invocation, launch it, and own the scratch-file cleanup on exit. `spawnFn` is
// injectable (defaults to the real node:child_process spawn) so the wiring is testable without a real child.
export function spawnWorker(spawnFields, { spawnFn = spawn } = {}) {
  const { sessionId } = spawnFields
  const inv = buildSpawnInvocation(spawnFields)
  const { bin, args, options, mcpConfigPath } = inv
  console.log(`[orchestrator] spawn worker session=${sessionId}: ${bin} ${args.join(' ')}`)
  if (options.cwd) console.log(`[orchestrator]   cwd=${options.cwd}`)
  if (mcpConfigPath) console.log(`[orchestrator]   --mcp-config scratch=${mcpConfigPath}`)
  if (CA) console.log(`[orchestrator]   NODE_EXTRA_CA_CERTS=${CA}`)
  const child = spawnFn(bin, args, { ...options, stdio: ['pipe', 'inherit', 'inherit'] })
  child.on('exit', (code) => { console.log(`[orchestrator] worker session=${sessionId} exited code=${code}`); cleanupSpawnInvocation(inv) })
  child.on('error', (e) => { console.error(`[orchestrator] worker spawn error: ${e.message}`); cleanupSpawnInvocation(inv) })
  return child
}

async function jpost(path, body) {
  const r = await fetch(CONTROL + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) })
  return r.json()
}

export async function main() {
  // 1. register this machine as a bridge environment (mirrors what `claude remote-control` does).
  //    Retry — the control plane may not be up yet; an orchestrator shouldn't die on a cold start.
  let env
  for (let i = 0; ; i++) {
    try {
      env = await jpost('/v1/environments/bridge', {
        machine_name: 'orchestrator',
        directory: process.cwd(),
        max_sessions: 32,
        metadata: { worker_type: 'claude_code' },
      })
      if (env?.environment_id) break
    } catch (e) {
      if (i === 0) console.error(`[orchestrator] waiting for control plane at ${CONTROL} … (${e.message})`)
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  console.log(`[orchestrator] registered environment ${env.environment_id}`)

  // 2. poll for work; spawn a worker per item
  const spawned = new Set()
  for (;;) {
    let work
    try {
      const r = await fetch(`${CONTROL}/v1/environments/${env.environment_id}/work/poll`)
      const text = await r.text()
      work = text ? JSON.parse(text) : null
    } catch (e) {
      console.error(`[orchestrator] poll error: ${e.message} (is the rc-bridge server up on ${CONTROL}?)`)
    }
    if (work?.spawn && !spawned.has(work.id)) {
      spawned.add(work.id)
      await jpost(`/v1/environments/${env.environment_id}/work/${work.id}/ack`, {})
      const child = spawnWorker(work.spawn)
      // Heartbeat the lease while the worker is live so the engine's lease-reclaim
      // does not re-queue a running worker. Fixed interval, shorter than the lease.
      const hb = setInterval(() => {
        jpost(`/v1/environments/${env.environment_id}/work/${work.id}/heartbeat`, {}).catch((e) =>
          console.error(`[orchestrator] heartbeat error work=${work.id}: ${e.message}`),
        )
      }, HEARTBEAT_MS)
      child.on('exit', () => clearInterval(hb))
      child.on('error', () => clearInterval(hb)) // spawn failure (e.g. ENOENT) may emit 'error' without 'exit' — don't leak a phantom-lease heartbeat
    }
    await new Promise((r) => setTimeout(r, POLL_MS))
  }
}
