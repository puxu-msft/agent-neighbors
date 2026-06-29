// remote-client/client.mjs — a faithful HTTP "remote client" for an MA/RC session
// (the claude.ai/code side): create a session, consume the events SSE, send turns.
// Pure HTTP over the documented public surface (routes/server.ts) — no in-process
// coupling. A bridge-type session drives rc-bridge + ccr-ingress underneath; cloud
// runs in-process. Same events surface either way (reports/01 §72-73).

const MA_BETA = "managed-agents-2026-04-01";

function headers(beta) {
  return { "content-type": "application/json", "x-api-key": "sk-remote", "anthropic-beta": beta || MA_BETA };
}

export async function createSession(base, { agent, environmentId, title, beta } = {}) {
  const r = await fetch(`${base}/v1/sessions`, {
    method: "POST", headers: headers(beta),
    body: JSON.stringify({ agent, environment_id: environmentId, title }),
  });
  if (!r.ok) throw new Error(`createSession ${r.status}: ${await r.text()}`);
  return r.json();
}

export async function sendEvents(base, id, events, beta) {
  const r = await fetch(`${base}/v1/sessions/${id}/events`, {
    method: "POST", headers: headers(beta), body: JSON.stringify({ events }),
  });
  if (!r.ok) throw new Error(`sendEvents ${r.status}: ${await r.text()}`);
  return r.json();
}

// Open the SSE stream and invoke onEvent({ type, data }) per frame. Resolves once
// onEvent returns true (caller-decided stop, e.g. status_idle) or the stream ends.
// onReady fires after the response resolves — and the server primes a heartbeat at
// start, so the subscriber is registered by then; awaiting it avoids a send-before-
// subscribe race that would drop early events.
export async function openEventStream(base, id, onEvent, { beta, onReady } = {}) {
  const res = await fetch(`${base}/v1/sessions/${id}/events/stream`, { headers: headers(beta) });
  if (!res.ok) throw new Error(`stream ${res.status}: ${await res.text()}`);
  onReady?.();
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, sep); buf = buf.slice(sep + 2);
        if (frame.startsWith(":")) continue; // heartbeat
        let type, data;
        for (const line of frame.split("\n")) {
          if (line.startsWith("event: ")) type = line.slice(7);
          else if (line.startsWith("data: ")) { try { data = JSON.parse(line.slice(6)); } catch {} }
        }
        if (type && onEvent({ type, data })) return;
      }
    }
  } finally { reader.releaseLock(); }
}

// Convenience: send one user turn and collect event types until session.status_idle.
export async function runTurn(base, id, text, beta) {
  const seen = [];
  let ready; const open = new Promise((r) => { ready = r; });
  const stream = openEventStream(base, id, ({ type }) => { seen.push(type); return type === "session.status_idle"; }, { beta, onReady: ready });
  await Promise.race([open, stream]); // subscriber registered before send; a stream open-failure surfaces instead of hanging
  await sendEvents(base, id, [{ type: "user.message", content: [{ type: "text", text }] }], beta);
  await stream;
  return seen;
}
