/**
 * auth.ts — the /mcp request auth + network-posture guard (S4 P4: A6a auth, F11/F12 posture).
 *
 * PERMISSIVE-BY-DEFAULT, RESTRICTION OPT-IN. A tokenless loopback backend keeps working exactly as
 * before P4 (the mcpAuthGuard returns undefined → the transport handles the request). Three restrictions
 * layer on top, each independently enabled by env:
 *
 *  1. Bearer token (MA_MCP_TOKEN) — when SET, EVERY /mcp request/method (POST/GET/DELETE), independent
 *     of session state, must carry `Authorization: Bearer <token>` matching in CONSTANT time. A request
 *     bearing a valid mcp-session-id but a missing/wrong token is STILL 401 (this is NOT initialize-only:
 *     the guard runs before the transport, on every method). The compare guards length first (so
 *     timingSafeEqual never throws on unequal-length buffers) then does a fixed-time byte compare.
 *
 *  2. Non-loopback refusal (F12 b) — if MA_BIND is non-loopback (not 127.0.0.1/localhost/::1) AND
 *     MA_MCP_TOKEN is UNSET, /mcp is refused entirely (403). A spawn_peer-open-to-the-network posture
 *     must be a deliberate opt-in: bind wide, you MUST set a token. (bind loopback → permissive as ever.)
 *     CAVEAT: this judges the CONFIGURED bind (MA_BIND), not the true reachability. A reverse proxy /
 *     port-forward that fronts a loopback-bound backend exposes /mcp to the network WITHOUT tripping this
 *     guard (the backend still sees a loopback bind). MA_BIND is a binding HINT, not a security boundary:
 *     ANY network exposure (incl. a proxy) MUST set MA_MCP_TOKEN. See docs.
 *
 *  3. DNS-rebind protection (F12 a) — dnsRebindOptions() feeds the transport enableDnsRebindingProtection
 *     + an Origin allow-list (localhost variants by default, overridable via MA_MCP_ALLOWED_ORIGINS) so a
 *     browser DNS-rebind (which always carries an attacker Origin) can't reach /mcp even on a loopback
 *     bind. The transport checks Origin ONLY WHEN PRESENT, so headerless non-browser clients (the real
 *     ma-api consumers, the sdk Client, hand-rolled fetch) are unaffected. Host validation is OPT-IN via
 *     MA_MCP_ALLOWED_HOSTS: the loopback default carries a dynamic/absent port that the SDK's exact-string
 *     Host match can't tolerate, so we don't force it — a hardened deploy that knows its host:port pins it.
 */
import { timingSafeEqual } from "node:crypto";

/** The configured bind host (mirrors main.ts:63 — MA_BIND ?? "127.0.0.1"). Read at request time. */
function bindHost(): string {
  return process.env.MA_BIND ?? "127.0.0.1";
}

/** A loopback bind is safe to serve /mcp tokenless. 0.0.0.0 (all interfaces) is deliberately NOT loopback. */
function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

/** Whether a transport PEER address (the real socket remote, from Bun's server.requestIP) is loopback.
 *  Covers IPv4 127.0.0.0/8, IPv6 (::1), and IPv6-mapped IPv4 (::ffff:127.0.0.1). DISTINCT from isLoopback()
 *  above (which judges a configured BIND string — a different domain, and it misses ::ffff: forms). A
 *  null/empty/unresolvable peer → false: FAIL-CLOSED, an unresolvable caller must not be trusted as local
 *  (else an in-process/unix-socket caller would bypass the gate). */
export function isLoopbackPeer(addr: string | null): boolean {
  if (!addr) return false;
  if (addr === "::1") return true;
  if (addr.startsWith("::ffff:")) return isLoopbackPeer(addr.slice("::ffff:".length));
  return addr.startsWith("127."); // 127.0.0.0/8 loopback range (covers 127.0.0.1)
}

/** Constant-time string equality: length-guard first (timingSafeEqual throws on unequal-length buffers),
 *  then a fixed-time byte compare so a wrong token leaks no timing signal about how many bytes matched. */
export function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** A JSON-RPC-shaped error Response (mirrors mcp/server.ts's sessionNotFound so a hand-rolled client can
 *  parse the body). 401 also carries WWW-Authenticate: Bearer per HTTP semantics. */
function authError(status: number, code: number, message: string): Response {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (status === 401) headers["www-authenticate"] = "Bearer";
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), { status, headers });
}

/** Extract the raw Bearer credential from the Authorization header ("" when absent/other-scheme). The
 *  auth-scheme name is case-insensitive per RFC 7235 ("Bearer"/"bearer"); the credential itself is not. */
function bearerOf(req: Request): string {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer[ \t]+(.*)$/i.exec(header);
  return match ? match[1] : "";
}

/**
 * The /mcp auth + posture guard. Returns a Response to SEND (reject) or undefined to PASS. Enforced in
 * mcp/server.ts's handleMcpRequest BEFORE any transport work, on every request/method. Order: the
 * non-loopback-no-token refusal (posture) first, then the LOOPBACK-ORIGIN exemption, then the bearer check.
 *
 * `peerIsLoopback` = whether the real transport peer is loopback (from Bun's server.requestIP → isLoopbackPeer;
 * FAIL-CLOSED for a null/unresolvable peer). Transparent-id (spec §3.2 m4): a callback ALWAYS originates
 * loopback (MA_MCP_URL is always 127.0.0.1), so a loopback-origin request is EXEMPT from the shared-token
 * gate — the worker never needs to hold the admin token. A non-loopback (or unresolvable) peer still must
 * present it.
 */
export function mcpAuthGuard(req: Request, peerIsLoopback: boolean): Response | undefined {
  const token = process.env.MA_MCP_TOKEN;
  // F12(b): non-loopback BIND with no token → refuse /mcp entirely (deliberate opt-in to expose).
  if (!token && !isLoopback(bindHost())) {
    return authError(403, -32003, "/mcp is refused: MA_BIND is non-loopback but MA_MCP_TOKEN is unset. Set MA_MCP_TOKEN to expose /mcp to the network.");
  }
  // Permissive loopback default: no token configured → allowed.
  if (!token) return undefined;
  // Token configured. LOOPBACK-ORIGIN exemption (m4): a request from a loopback peer passes WITHOUT the token
  // (transparent-id callbacks are always loopback). Fail-closed: a null/unresolvable peer is NOT loopback.
  if (peerIsLoopback) return undefined;
  // A non-loopback caller must present a matching Bearer on EVERY request/method, independent of session state.
  const presented = bearerOf(req);
  if (!constantTimeEqual(presented, token)) {
    return authError(401, -32001, "unauthorized: missing or invalid bearer token");
  }
  return undefined;
}

/**
 * Caller — the RESOLVED identity of a /mcp request, decoupled from the ACCESS gate (S5 P1, feasibility #1).
 * A `worker` carries its identity tuple; an `operator` is the shared-token or anonymous-loopback caller
 * (S4's per-connection model). NEVER derived from the transport `mcp-session-id`.
 */
export type Caller =
  | { kind: "operator" }
  | { kind: "worker"; sessionId: string; depth: number; treeId: string };

/**
 * CallerRuntime — the authoritative runtime facts a presented ma session id resolves to, read from the
 * server's OWN store: depth/tree_id from `ma:runtime`, status from the top-level `SessionObj`. Undefined
 * for an absent id. `callbackCapable` is true when the session carries a callback tree (only a
 * callback-capable spawn persists a tree_id). Supplied via a `runtimeOf` seam (mirrors `treeIdOf`).
 */
export type CallerRuntime = { depth: number; tree_id: string; status: string; callbackCapable: boolean };

/** Extract the X-MA-Peer-Session identity header ("" when absent). Non-secret; distinct from the
 *  Authorization access gate. This is the ONLY identity source — never the transport mcp-session-id (F2). */
function peerSessionOf(req: Request): string {
  return req.headers.get("x-ma-peer-session") ?? "";
}

/**
 * resolveCaller — classify the caller by the NON-SECRET X-MA-Peer-Session id, resolved against the server's
 * OWN authoritative runtime (the `runtimeOf` seam), independent of the access gate (mcpAuthGuard owns 401/403).
 * Resolution: a LIVE (status !== "terminated" — archive forces terminated, so there is no separate "archived"
 * status) callback-capable session carrying a tree_id → that worker's identity; absent / unknown / non-callback
 * / terminated → operator (uniform, no existence oracle). depth/tree_id are the SERVER's, of the PRESENTED id
 * (spec §3.3: server authority pins what a sid MEANS, the caller chooses which sid to present). Identity is
 * NEVER derived from the transport mcp-session-id. The status gate rebuilds the old terminal-revoke semantics.
 */
export function resolveCaller(req: Request, runtimeOf: (id: string) => CallerRuntime | undefined): Caller {
  const id = peerSessionOf(req);
  if (!id) return { kind: "operator" };
  const rt = runtimeOf(id);
  if (rt && rt.callbackCapable && rt.tree_id && rt.status !== "terminated") {
    return { kind: "worker", sessionId: id, depth: rt.depth, treeId: rt.tree_id };
  }
  return { kind: "operator" };
}

/** The localhost Origin variants allowed by default (a browser served from localhost). Overridable. */
const DEFAULT_ALLOWED_ORIGINS = ["http://localhost", "http://127.0.0.1", "http://[::1]"];

/** The Origin allow-list for DNS-rebind protection: MA_MCP_ALLOWED_ORIGINS (comma-separated) or the
 *  localhost defaults. Only enforced when a request actually carries an Origin (browser), so non-browser
 *  clients are unaffected. */
export function allowedOrigins(): string[] {
  const raw = process.env.MA_MCP_ALLOWED_ORIGINS;
  if (!raw) return DEFAULT_ALLOWED_ORIGINS;
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

/** The Host allow-list — OPT-IN only (MA_MCP_ALLOWED_HOSTS, comma-separated). Undefined by default: the
 *  SDK matches the Host header EXACTLY, but the loopback default carries a dynamic/absent port, so forcing
 *  it would break every loopback client. A hardened deploy that knows its host:port sets this to pin it. */
export function allowedHosts(): string[] | undefined {
  const raw = process.env.MA_MCP_ALLOWED_HOSTS;
  if (!raw) return undefined;
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

/** The DNS-rebind transport options (F12 a): protection ON, Origin allow-list always, Host allow-list only
 *  when MA_MCP_ALLOWED_HOSTS is set. Read at build time in mcp/server.ts's newSession. */
export function dnsRebindOptions(): { enableDnsRebindingProtection: boolean; allowedOrigins: string[]; allowedHosts?: string[] } {
  const hosts = allowedHosts();
  return {
    enableDnsRebindingProtection: true,
    allowedOrigins: allowedOrigins(),
    ...(hosts ? { allowedHosts: hosts } : {}),
  };
}
