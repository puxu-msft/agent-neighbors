// work.mjs — the work-secret + spawn-fields builders: the control-plane → orchestrator seam (report 02
// §credential ladder). /work/poll emits a base64url "work secret" plus the `spawn` fields the bridge
// worker contract needs. Field order is load-bearing (the bytes are asserted by test-selfcheck).
export const b64urlJson = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url')

export function workSecretFor({ sessionIngressToken, apiBaseUrl }) {
  return b64urlJson({ version: 1, session_ingress_token: sessionIngressToken, api_base_url: apiBaseUrl, use_code_sessions: true })
}

export function spawnFieldsFor({ sessionId, sdkUrl, sessionIngressToken, epoch }) {
  return { sessionId, sdkUrl, session_ingress_token: sessionIngressToken, workerEpoch: epoch, useCcrV2: true }
}
