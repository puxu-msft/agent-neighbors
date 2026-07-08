// work.mjs — the work-secret + spawn-fields builders: the control-plane → orchestrator seam (report 02 §credential ladder). /work/poll emits a base64url "work secret" plus the `spawn` fields the bridge worker contract needs. Field order is load-bearing (the bytes are asserted by test-selfcheck).
export const b64urlJson = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url')

export function workSecretFor({ sessionIngressToken, apiBaseUrl }) {
  return b64urlJson({ version: 1, session_ingress_token: sessionIngressToken, api_base_url: apiBaseUrl, use_code_sessions: true })
}

// The canonical ma-peers identity payload ma-api rides on a bridge-peer work item (spec §4.3). These
// travel opaquely through the work queue and MUST be forwarded whole through /work/poll → orchestrator
// (gap 4: no truncation). `workerToken` is the ma-peers callback token — orthogonal to the data-plane
// `session_ingress_token` the control plane self-mints. A bare work item ({id, sessionId}) carries none.
export const IDENTITY_FIELDS = ['workerToken', 'mcpUrl', 'parent', 'treeId', 'depth', 'cwd', 'configDir', 'permissionMode', 'mcpConfig']

// `identity` (optional) = the claimed work item (or any source object) to lift the identity fields off.
// Present fields are SPREAD alongside the fixed bridge-worker contract keys; non-identity keys (id,
// sessionId, …) are never copied. When no identity field is present, the output is byte-unchanged from
// the bare contract (BP7).
export function spawnFieldsFor({ sessionId, sdkUrl, sessionIngressToken, epoch, identity }) {
  const base = { sessionId, sdkUrl, session_ingress_token: sessionIngressToken, workerEpoch: epoch, useCcrV2: true }
  if (!identity) return base
  const extra = {}
  for (const k of IDENTITY_FIELDS) if (identity[k] !== undefined) extra[k] = identity[k]
  return { ...base, ...extra }
}
