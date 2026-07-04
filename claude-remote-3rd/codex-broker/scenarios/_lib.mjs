/**
 * Shared test doubles for scenarios + selfcheck. No billing, no real codex.
 */

/**
 * A fake app-server client that records outgoing requests and lets tests drive
 * notifications + server-requests back into the session. Mirrors the surface
 * the CodexSession depends on: request / setNotificationHandler /
 * setServerRequestHandler / close, plus canned responses per method.
 */
export class FakeCodexClient {
  constructor({ responses = {}, pid = 4242 } = {}) {
    this.sent = []; // { method, params }
    this.responses = responses; // method -> (params) => result
    this.notificationHandler = null;
    this.serverRequestHandler = null;
    this.closed = false;
    // Mirror the real transport's exit surface so a manager can wire death
    // detection off exitPromise (the real client resolves it on child exit).
    this.pid = pid;
    this.exitPromise = new Promise((resolve) => {
      this._resolveExit = resolve;
    });
  }

  setNotificationHandler(fn) {
    this.notificationHandler = fn;
  }
  setServerRequestHandler(fn) {
    this.serverRequestHandler = fn;
  }

  async request(method, params) {
    this.sent.push({ method, params });
    const responder = this.responses[method];
    const result = typeof responder === "function" ? responder(params) : responder;
    return result ?? {};
  }

  /** test helper: push a server notification into the session */
  emitNotification(method, params) {
    return this.notificationHandler?.({ method, params });
  }

  /** test helper: push a server->client request; returns the answer promise */
  emitServerRequest(id, method, params) {
    return this.serverRequestHandler?.({ id, method, params });
  }

  /** test helper: simulate the app-server child dying (resolves exitPromise). */
  simulateExit() {
    this._resolveExit?.();
  }

  async close() {
    this.closed = true;
    this._resolveExit?.();
  }
}

export function lastSent(client, method) {
  for (let i = client.sent.length - 1; i >= 0; i--) {
    if (client.sent[i].method === method) return client.sent[i];
  }
  return null;
}

/**
 * Wire a fake client's handlers directly to a session's public callbacks —
 * the standalone equivalent of what CodexConnection does in production. Use
 * this in scenarios that drive a single CodexSession over a FakeCodexClient
 * (the session no longer self-registers transport handlers).
 */
export function attachSession(client, session) {
  client.setNotificationHandler((m) => session.onNotification(m));
  client.setServerRequestHandler((m) => session.onServerRequest(m));
  return session;
}

