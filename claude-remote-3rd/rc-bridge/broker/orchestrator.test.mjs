// orchestrator.test.mjs — the orchestrator's spawnWorker widen (Spec B §4.3/§4.4, Task 2.2 / C2).
//
// spawnWorker feeds spawn() a computed invocation. To assert argv/env/options WITHOUT launching a real
// `claude`, we test the exported pure builder `buildSpawnInvocation(spawnFields)` and the exit-handler
// cleanup `cleanupSpawnInvocation(inv)` directly, and drive spawnWorker with an INJECTED fake spawn (an
// EventEmitter child) — no real process, no orphan.
//
// Oracles are INDEPENDENT: the bare argv is a hand-written literal (not re-derived from spawnArgsFor);
// the identity env / cwd / mcp-config file are asserted against the raw payload values.

import { test, expect } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { buildSpawnInvocation, cleanupSpawnInvocation, spawnWorker } from './orchestrator.mjs'

// A full bridge-PEER spawn payload (what /work/poll forwards for a callback-capable bridge session).
const peerFields = () => ({
  sessionId: 'ma_sess_1',
  sdkUrl: 'wss://claude-staging.fedstart.com:8788/v2/session_ingress/ws/ma_sess_1',
  session_ingress_token: 'sk-ant-si-fake-xyz',
  workerEpoch: 1,
  useCcrV2: true,
  callbackCapable: true,
  mcpUrl: 'https://127.0.0.1:4000/mcp',
  parent: 'sess_parent',
  treeId: 'tree_1',
  depth: 2,
  cwd: '/work/project',
  configDir: '/cfg/worker-config/ma_sess_1',
  permissionMode: 'bypassPermissions',
  mcpConfig: {
    mcpServers: {
      'ma-peers': { type: 'http', url: '${MA_MCP_URL}', headers: { 'X-MA-Peer-Session': '${MA_MCP_SESSION}' } },
    },
  },
})

// A BARE work item (the existing /v1 path): only the 5 core spawn fields, no identity.
const bareFields = () => ({
  sessionId: 'sess_bare',
  sdkUrl: 'wss://claude-staging.fedstart.com:8788/v2/session_ingress/ws/sess_bare',
  session_ingress_token: 'sk-ant-si-fake-bare',
  workerEpoch: 1,
  useCcrV2: true,
})

test('buildSpawnInvocation: PEER threads identity env + --mcp-config + --permission-mode + cwd + configDir (§4.3/§4.4)', () => {
  const f = peerFields()
  const inv = buildSpawnInvocation(f)
  try {
    // argv: --permission-mode bypassPermissions present (bypass, NOT an allowlist — §4.1a)
    const pmIdx = inv.args.indexOf('--permission-mode')
    expect(pmIdx).toBeGreaterThan(-1)
    expect(inv.args[pmIdx + 1]).toBe('bypassPermissions')
    expect(inv.args).not.toContain('--allowedTools')
    expect(inv.args).not.toContain('--strict-mcp-config')

    // argv: --mcp-config points at the written scratch file (== the returned mcpConfigPath)
    const mcIdx = inv.args.indexOf('--mcp-config')
    expect(mcIdx).toBeGreaterThan(-1)
    expect(inv.args[mcIdx + 1]).toBe(inv.mcpConfigPath)

    // env: the S5 identity vars derived from the payload (transparent-id: MA_MCP_SESSION = the own ma id)
    expect(inv.options.env.CLAUDE_CODE_REMOTE_SESSION_ID).toBe(f.sessionId)
    expect(inv.options.env.MA_MCP_URL).toBe(f.mcpUrl)
    expect(inv.options.env.MA_MCP_SESSION).toBe(f.sessionId)
    expect(inv.options.env.MA_PARENT_SESSION_ID).toBe(f.parent)
    expect(inv.options.env.MA_MCP_WORKER_TOKEN).toBeUndefined()
    expect(inv.options.env.MA_MCP_SPAWN_DEPTH).toBeUndefined()
    // configDir → CLAUDE_CONFIG_DIR (isolated dir, §4.1a)
    expect(inv.options.env.CLAUDE_CONFIG_DIR).toBe(f.configDir)
    // namespace footgun: OMIT ccr-poc-test for a real peer (repo-anchor default holds — Q4/MINOR-10)
    expect(inv.options.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE).toBeUndefined()

    // options.cwd === the payload cwd (C2's cwd landing)
    expect(inv.options.cwd).toBe(f.cwd)

    // the scratch file exists on disk with the mcpConfig CONTENT
    expect(existsSync(inv.mcpConfigPath)).toBe(true)
    expect(JSON.parse(readFileSync(inv.mcpConfigPath, 'utf8'))).toEqual(f.mcpConfig)
  } finally {
    cleanupSpawnInvocation(inv)
  }
})

test('buildSpawnInvocation: BARE item spawns byte-identically to today — no identity, no new args, no cwd, no temp file (BP7)', () => {
  const f = bareFields()
  const inv = buildSpawnInvocation(f)

  // argv: exactly today's bare bridge-worker contract (independent literal oracle — NOT derived from spawnArgsFor)
  expect(inv.args).toEqual([
    '--print',
    '--sdk-url', f.sdkUrl,
    '--session-id', f.sessionId,
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--replay-user-messages',
  ])
  expect(inv.args).not.toContain('--mcp-config')
  expect(inv.args).not.toContain('--permission-mode')

  // env: core bridge contract present; NO identity vars, NO CLAUDE_CONFIG_DIR; legacy ccr-poc-test kept (byte-invariant)
  expect(inv.options.env.CLAUDE_CODE_ENVIRONMENT_KIND).toBe('bridge')
  expect(inv.options.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN).toBe(f.session_ingress_token)
  expect(inv.options.env.CLAUDE_CODE_REMOTE_SESSION_ID).toBeUndefined()
  expect(inv.options.env.MA_MCP_URL).toBeUndefined()
  expect(inv.options.env.MA_MCP_SESSION).toBeUndefined()
  expect(inv.options.env.CLAUDE_CONFIG_DIR).toBeUndefined()
  expect(inv.options.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE).toBe('ccr-poc-test')

  // no cwd override, no scratch file
  expect(inv.options.cwd).toBeUndefined()
  expect(inv.mcpConfigPath).toBeUndefined()
})

test('cleanupSpawnInvocation: unlinks the mcp-config scratch file; no-op when there is none', () => {
  const inv = buildSpawnInvocation(peerFields())
  expect(existsSync(inv.mcpConfigPath)).toBe(true)
  cleanupSpawnInvocation(inv)
  expect(existsSync(inv.mcpConfigPath)).toBe(false)
  // idempotent + safe on a bare invocation (no path)
  expect(() => cleanupSpawnInvocation(inv)).not.toThrow()
  expect(() => cleanupSpawnInvocation({ mcpConfigPath: undefined })).not.toThrow()
})

test('spawnWorker: feeds the computed invocation to spawn + unlinks the scratch file on child exit (MINOR-8 wiring)', () => {
  const f = peerFields()
  const fakeChild = new EventEmitter()
  let captured
  const spawnFn = (bin, args, options) => {
    captured = { bin, args, options }
    return fakeChild
  }

  const child = spawnWorker(f, { spawnFn })
  expect(child).toBe(fakeChild)

  // spawnWorker actually fed buildSpawnInvocation's output to spawn (cwd + identity env + stdio)
  expect(captured.options.cwd).toBe(f.cwd)
  expect(captured.options.env.MA_MCP_SESSION).toBe(f.sessionId)
  expect(captured.options.stdio).toEqual(['pipe', 'inherit', 'inherit'])

  const mcIdx = captured.args.indexOf('--mcp-config')
  const scratch = captured.args[mcIdx + 1]
  expect(existsSync(scratch)).toBe(true) // live while the child runs

  // child exits → the exit handler unlinks the scratch file (no per-peer temp leak)
  fakeChild.emit('exit', 0)
  expect(existsSync(scratch)).toBe(false)
})

test('spawnWorker: BARE item writes no scratch file + passes no cwd (BP7 through the real spawnWorker path)', () => {
  const f = bareFields()
  const fakeChild = new EventEmitter()
  let captured
  const spawnFn = (bin, args, options) => {
    captured = { bin, args, options }
    return fakeChild
  }

  spawnWorker(f, { spawnFn })
  expect(captured.options.cwd).toBeUndefined()
  expect(captured.args).not.toContain('--mcp-config')
  expect(captured.args).not.toContain('--permission-mode')
  fakeChild.emit('exit', 0) // must not throw even with no scratch file to clean
})
