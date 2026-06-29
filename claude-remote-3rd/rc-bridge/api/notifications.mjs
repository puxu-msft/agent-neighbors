// notifications.mjs — the server-driven push DECISION (report 04 §push). The CLI never
// pushes; it sets worker_status:"requires_action" + pending_action via PUT /worker, and the
// server turns that into a push per the account's notification preferences. This models that
// decision (the bridge's job); APNs/FCM delivery + token registration are mobile/server-side,
// out of scope. The shape mirrors /api/claude_code/notification/preferences.

export const FEATURE = 'code_requires_action' // remote-control "input needed"

// In-memory preferences store (durable backend is out of scope for this surface).
export function createPrefsStore() {
  let prefs = { feature_preference: { [FEATURE]: { enable_email: false, enable_push: false } } }
  return {
    get: () => prefs,
    // Accept a bundle (`{preferences:{feature_preference}}`) or a bare prefs object; ignore anything
    // without feature_preference so a malformed write can't break the chain decidePush reads.
    put: (next) => { const p = next?.preferences ?? next; if (p?.feature_preference) prefs = p; return prefs },
  }
}

// Pure: only a requires_action worker_status is push-worthy, and only the prefs that are ON
// fire. No prefs / unrelated status → nothing (honest default: never push uninvited).
export function decidePush(workerStatus, prefs) {
  if (workerStatus !== 'requires_action') return { push: false, email: false, feature: FEATURE }
  const f = prefs?.feature_preference?.[FEATURE] ?? {}
  return { push: !!f.enable_push, email: !!f.enable_email, feature: FEATURE }
}
