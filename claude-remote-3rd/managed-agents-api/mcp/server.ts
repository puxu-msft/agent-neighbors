/**
 * server.ts — the ma-api HTTP MCP face: the transport owner.
 *
 * `buildMcpFace(ctx)` stands up a STATEFUL streamable-HTTP MCP server co-mounted
 * at `/mcp` inside ma-api's Bun `fetch` handler (see routes/server.ts). It owns a
 * per-connection session map keyed by the sdk-minted `mcp-session-id`: each entry
 * pairs a `WebStandardStreamableHTTPServerTransport` with its `McpServer` (the
 * P1 tool set registered on it). This mirrors the H3 spike's PROVEN shape
 * (exp/ma-s4-h3-spike/spike.mjs) but runs THROUGH ma-api's real wrapper.
 *
 * Routing contract:
 *  - No `mcp-session-id` header → this is the `initialize` request: mint a fresh
 *    transport+server, connect, and let it handle the request. `onsessioninitialized`
 *    records the new session in the map.
 *  - A known `mcp-session-id` → route to that session's transport (its lifecycle).
 *  - An UNKNOWN/evicted `mcp-session-id` → 404 (JSON-RPC error). We NEVER silently
 *    mint a fresh server for an unknown id (that would resurrect a reaped session
 *    under a client that thinks it's continuing an old one).
 *
 * Idle-TTL eviction: each entry tracks `lastSeen`; a lazy sweep on every access
 * evicts sessions idle past MA_MCP_SESSION_TTL_MS (default 30m). P4 wires the
 * peer-reap into this same eviction point (see the seam comment below).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { z, type ZodTypeAny } from "zod";
import { maTools, type MaEngineCtx, type ToolParamSpec, type ToolResult } from "./tools";
import { createOwnership } from "./ownership";
import { createQuota } from "./quota";
import { createWorkerTokenRegistry } from "./worker-tokens";
import { mcpAuthGuard, resolveCaller, dnsRebindOptions, type Caller } from "./auth";

/** Encode the resolved Caller into an sdk `AuthInfo` so it surfaces at the tool handler as
 *  `extra.authInfo.extra.caller` (confirmed channel: `handleRequest(req,{authInfo})` → `onmessage(msg,
 *  {authInfo})` → `RequestHandlerExtra.authInfo`, sdk 1.29). The raw Bearer is NEVER surfaced (token:"")
 *  — the identity rides in `extra.caller`. `clientId` is a non-secret label for logs. */
function callerToAuthInfo(caller: Caller): AuthInfo {
  return {
    token: "", // the raw worker token is never handed to a tool handler — identity is in `extra.caller`
    clientId: caller.kind === "worker" ? `worker:${caller.sessionId}` : "operator",
    scopes: [],
    extra: { caller },
  };
}

// The idle window after which an untouched MCP session is evicted from the map.
// Read at sweep time (not build) so it can be tuned per-decision without a rebuild;
// a malformed/non-positive value falls back to the 30m default (never disables).
function sessionTtlMs(): number {
  const n = Number(process.env.MA_MCP_SESSION_TTL_MS);
  return Number.isFinite(n) && n > 0 ? n : 30 * 60 * 1000;
}

// Cap on concurrent MCP connections (transport+server pairs in the map). Each `initialize` with no
// session id mints a pair; without a ceiling an `initialize` FLOOD would grow the map unbounded until the
// idle-TTL sweep (30m) — a memory-exhaustion vector that spawns NO peer, so the spawn quota never sees it.
// Read at check time; malformed/non-positive → the 256 default (never disables the guard).
function maxConnections(): number {
  const n = Number(process.env.MA_MCP_MAX_CONNECTIONS);
  return Number.isFinite(n) && n > 0 ? n : 256;
}

/** Map a tool's plain param spec into a zod raw-shape inputSchema. */
export function paramsToZodShape(params: Record<string, ToolParamSpec>): Record<string, ZodTypeAny> {
  const shape: Record<string, ZodTypeAny> = {};
  for (const [name, spec] of Object.entries(params)) {
    let field: ZodTypeAny;
    if (Array.isArray(spec.enum) && spec.enum.length > 0) {
      field = z.enum(spec.enum as [string, ...string[]]);
    } else if (spec.type === "number") {
      field = z.number();
    } else if (spec.type === "object") {
      field = z.record(z.string(), z.any());
    } else if (spec.type === "array") {
      field = z.array(z.any());
    } else {
      field = z.string();
    }
    if (spec.description) field = field.describe(spec.description);
    if (!spec.required) field = field.optional();
    shape[name] = field;
  }
  return shape;
}

// The coarse forensic OUTCOME an audit consumer records alongside the caller + tool (D2: reconstruct what a
// compromised leaf targeted AND whether it was denied). "ok" = a permitted call that ran; "denied" = an
// ownership/scope (`not_found`) or quota (`… denied`) rejection; "error" = a loud tool failure. Derived from
// the handler's RESULT — so the observer must fire AFTER tool.handler (not before, as the pre-widen seam did).
export type ToolCallOutcome = "ok" | "denied" | "error";
// The extra, extensible observation payload threaded to a tool-call observer. A single OBJECT arg (not more
// positionals) so future forensic fields can be added without re-breaking existing subscribers. `sessionId`
// is the TARGET session the call named (undefined for spawn_peer/list_sessions/create_* which name none) —
// a non-secret session id, NEVER a token.
export type ToolCallObservation = { sessionId?: string; outcome: ToolCallOutcome };

/** The TARGET session id a tool call named (its `session_id`/`sessionId` arg), or undefined when it names
 *  none (spawn_peer/list_sessions/create_agent/create_environment). Non-secret — a session id, never a token. */
function targetSessionId(args: Record<string, unknown> | undefined): string | undefined {
  const s = args?.session_id ?? args?.sessionId;
  return typeof s === "string" && s.length > 0 ? s : undefined;
}

/** Coarsely classify a tool result into a forensic OUTCOME. The tools surface EVERY failure LOUDLY as a
 *  bracket-tagged text result (mcp/tools.ts discipline: `[not_found] …`, `[… denied] …`, `[… failed] …`,
 *  `[… unavailable] …`) while EVERY success is a JSON object (leads with `{`, never `[`). So the LEADING
 *  bracket tag alone is a faithful, non-fragile discriminator: an ownership/scope `not_found` or a quota
 *  `… denied` → "denied"; any other top-level bracket-tagged loud failure → "error"; no leading bracket
 *  tag → "ok" (a legitimately permitted call — including a timeout/requires_action, whose bracket note is
 *  NESTED inside the JSON body, not a leading tag). String-classify on the tag (not a threaded flag) is the
 *  honest choice here because the failure convention is centralized + uniform: a new bracket-tagged failure
 *  is classified correctly WITHOUT the tool author remembering to set a flag. */
function classifyToolOutcome(result: ToolResult): ToolCallOutcome {
  const t = result.content?.[0]?.text ?? "";
  const tag = /^\[([^\]]*)\]/.exec(t)?.[1];
  if (tag === undefined) return "ok"; // JSON success result (never leads with '[')
  if (tag === "not_found" || tag.endsWith("denied")) return "denied";
  return "error"; // any other top-level bracket tag is a loud failure, not a success
}

type McpSession = { transport: WebStandardStreamableHTTPServerTransport; server: McpServer; lastSeen: number };

// A minimal JSON-RPC error Response for an unknown/evicted session id. -32001 is the
// sdk's "session not found" style code; a 404 status is what a client (and the tier-c
// test) asserts. Body is spec-shaped JSON-RPC so a hand-rolled client can parse it.
function sessionNotFound(): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null }),
    { status: 404, headers: { "content-type": "application/json" } },
  );
}

// A 503 JSON-RPC error when the connection-map cap is hit — a new `initialize` is refused (rather than
// growing the map unbounded). Existing sessions keep working; the flood is bounded, not the backend.
function connectionLimit(): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32003, message: "MCP connection limit reached (MA_MCP_MAX_CONNECTIONS); retry once some connections close or idle out" }, id: null }),
    { status: 503, headers: { "content-type": "application/json" } },
  );
}

export function buildMcpFace(ctx: MaEngineCtx) {
  const sessions = new Map<string, McpSession>();
  // The spawn-accounting seams: OWNERSHIP (which mcp connection spawned which ma session) + QUOTA
  // (the mcp-spawned set + reserve/commit/rollback/release). Built here (transport-scoped, not engine-
  // scoped) and merged into the tool ctx so spawn_peer can populate them; the terminal-release hook
  // (onSessionTerminal, called from routes/server.ts's terminal sites) drains them when a session ends.
  const ownership = createOwnership();
  const quota = createQuota();
  // S5 P1: the per-worker MCP callback-token registry. Minted (later phase) when a callback-capable peer
  // is spawned; resolved on EVERY /mcp request (never cached by mcp-session-id — F2); revoked on genuine
  // terminal via onSessionTerminal (below), matching the quota's hold-through-hibernate lifecycle.
  const workerTokens = createWorkerTokenRegistry();
  // Observability seam: fired with the resolved Caller of every tool invocation, PLUS a forensic observation
  // ({ target sessionId, coarse outcome }) so an audit consumer can distinguish otherwise byte-identical calls
  // (D2: e.g. a worker's successful sibling archive vs a cross-tree DENIAL vs a root archive — same caller+tool,
  // different target/outcome). Used by the P1 identity tests + the gated live confirmation + the A7 audit-log
  // consumer. Never surfaces a token — only the non-secret Caller + a non-secret target session id.
  const toolCallObservers = new Set<(caller: Caller | undefined, toolName: string, obs: ToolCallObservation) => void>();
  const observeToolCalls = (fn: (caller: Caller | undefined, toolName: string, obs: ToolCallObservation) => void): (() => void) => {
    toolCallObservers.add(fn);
    return () => toolCallObservers.delete(fn);
  };

  // P4 owner-disconnect / idle reap (NEW-1, §3a). When an MCP connection goes away — a DELETE, an SSE
  // abort, or an idle-TTL eviction (evictIdle calls transport.close(), which fires onclose) — ARCHIVE the
  // non-terminal peers it owns: drive the engine's shared terminate path (ctx.archiveSession → terminateLive
  // → frees the child + releases the quota slot + drops ownership via onSessionTerminal). The ownership map
  // only ever holds NON-terminal owned peers (onSessionTerminal deletes an entry on terminal), so iterating
  // it yields exactly the peers to reap — no status check needed. Opt-out MA_MCP_KEEP_ORPHANS=1 keeps the
  // peer RESUMABLE but releases its accounting (uncounted + unowned) so it no longer pins a quota slot. This
  // reaps ONLY on owner DISCONNECT — a between-turn hibernation with the connection still OPEN never reaps
  // (A6s untouched): reapConnection is called from onclose/evict, never from the turn path. Idempotent (a
  // second call finds the entries already gone), so the evict-then-onclose double-fire is harmless.
  const reapConnection = (mcpSessionId: string): void => {
    markClosed(mcpSessionId); // remember the close so an in-flight spawn (its ownership not yet recorded) reaps on commit
    // Snapshot: archiveSession → onSessionTerminal mutates ownership.map mid-iteration.
    // S5 P3 (F7/D4 reap respec): reap ONLY the `operator-conn` peers of THIS connection. A `worker-tree`
    // peer is EXEMPT from connection-close reap — a worker's transport drop+reconnect (new mcp-session-id,
    // SAME token/tree) must not archive its tree; a worker-tree peer is reaped only on its own terminal or
    // idle-TTL. Without the model tag, a worker's reconnect `onclose` would wrongly reap its whole tree.
    for (const [maSid, owner] of [...ownership.map]) {
      if (owner.model === "operator-conn" && owner.mcpSessionId === mcpSessionId) reapPeer(maSid);
    }
  };
  // Reap ONE peer (the shared per-peer action used by reapConnection + the in-flight-spawn backstop).
  function reapPeer(maSid: string): void {
    if (process.env.MA_MCP_KEEP_ORPHANS === "1") {
      // Release the accounting but leave the peer running (resumable) — uncounted + unowned.
      quota.release(maSid);
      ownership.delete(maSid);
    } else {
      ctx.archiveSession?.(maSid); // archive: terminateLive frees child + releases quota + drops ownership
    }
  }
  // Bounded record of mcp-session-ids whose onclose reap has already fired. A spawn_peer whose owning
  // connection disconnected WHILE its createSession await was in flight (so ownership.record ran AFTER the
  // onclose snapshot) would leave a committed peer owned by a dead connection that onclose already missed —
  // an orphan the owner-disconnect guarantee should have reaped. spawn_peer calls reapIfConnClosed AFTER
  // commit to close that race. Bounded FIFO (a closed sid only matters until in-flight spawns drain).
  const closedConns = new Set<string>();
  const CLOSED_CONNS_CAP = 512;
  const markClosed = (sid: string): void => {
    closedConns.add(sid);
    if (closedConns.size > CLOSED_CONNS_CAP) {
      const oldest = closedConns.values().next().value;
      if (oldest !== undefined) closedConns.delete(oldest);
    }
  };
  const reapIfConnClosed = (maSessionId: string, mcpSessionId: string): boolean => {
    if (!closedConns.has(mcpSessionId)) return false;
    reapPeer(maSessionId); // owner disconnected mid-spawn → reap the just-committed orphan now
    return true;
  };

  // Tools are built AFTER the reap helpers so reapIfConnClosed can be merged into the ctx (spawn_peer calls
  // it post-commit to close the in-flight-spawn/owner-disconnect race). ownership/quota are transport-scoped.
  const tools = maTools({ ...ctx, ownership, quota, reapIfConnClosed });

  // Lazy idle sweep: evict any session untouched longer than the TTL. Called on every
  // access (cheap — the map is per-process, small). P4 SEAM: the peer-reap will also
  // evict here (e.g. when the owning peer session goes away), reusing this same close+
  // delete path so a reaped session's transport is torn down exactly once.
  const evictIdle = (): void => {
    const cutoff = Date.now() - sessionTtlMs();
    for (const [sid, ent] of sessions) {
      if (ent.lastSeen < cutoff) {
        sessions.delete(sid); // delete BEFORE close so onclose's delete is a harmless no-op
        // P4: an idle-abandoned POST-only client never sends DELETE, so streamable-HTTP's onclose won't
        // fire naturally for it — run the SAME reap explicitly here so its owned peers are archived (the
        // subsequent transport.close() fires onclose → reapConnection again, harmlessly idempotent).
        reapConnection(sid);
        try {
          void ent.transport.close();
        } catch {
          /* best-effort teardown — the entry is already gone from the map */
        }
      }
    }
  };

  // Build a fresh transport+server pair for a new (initialize) connection. The
  // transport mints the mcp-session-id and, once initialized, records the pair in
  // the map; onclose (DELETE / client.close / transport error) removes it.
  const newSession = (): McpSession => {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      // F12(a): DNS-rebind protection — Origin allow-list (localhost by default, MA_MCP_ALLOWED_ORIGINS
      // override) + opt-in Host allow-list, so a browser DNS-rebind can't reach /mcp even on a loopback
      // bind. Origin is checked ONLY when present, so headerless non-browser clients are unaffected.
      ...dnsRebindOptions(),
      onsessioninitialized: (sid: string) => {
        sessions.set(sid, { transport, server, lastSeen: Date.now() });
      },
    });
    transport.onclose = () => {
      const sid = transport.sessionId;
      if (!sid) return;
      sessions.delete(sid);
      reapConnection(sid); // owner-disconnect reap: DELETE / SSE abort / evict-close all land here
    };
    const server = new McpServer(
      { name: "managed-agents-api", version: "0.1.0" },
      {
        instructions:
          "Drive the managed-agents backend over MCP: list_sessions enumerates sessions on this backend (later phases add the session lifecycle tools).",
      },
    );
    for (const tool of tools) {
      server.registerTool(
        tool.name,
        { description: tool.description, inputSchema: paramsToZodShape(tool.params) },
        // Thread the calling connection's mcp-session-id (SDK RequestHandlerExtra.sessionId) AND the
        // token-derived Caller (from RequestHandlerExtra.authInfo, set per-request by handleMcpRequest) into
        // the handler. The Caller keys off the Bearer, re-resolved EVERY request — NEVER the mcp-session-id
        // (F2 hijack fix). mcpSessionId stays for the operator per-connection ownership model (S4).
        async (args: Record<string, unknown>, extra: { sessionId?: string; authInfo?: AuthInfo }) => {
          const caller = (extra?.authInfo?.extra as { caller?: Caller } | undefined)?.caller;
          // Fire the observer AFTER the handler so the forensic outcome is known (success vs denied/error);
          // the `finally` fires it EXACTLY once even if the handler throws (outcome stays "error" — a throw
          // is a failed call, never silently unobserved). The target session id comes from the call args.
          let outcome: ToolCallOutcome = "error";
          try {
            const result = await tool.handler(args ?? {}, { mcpSessionId: extra?.sessionId, caller });
            outcome = classifyToolOutcome(result);
            return result;
          } finally {
            const observation: ToolCallObservation = { sessionId: targetSessionId(args), outcome };
            for (const obs of toolCallObservers) obs(caller, tool.name, observation);
          }
        },
      );
    }
    return { transport, server, lastSeen: Date.now() };
  };

  async function handleMcpRequest(req: Request, peerIsLoopback: boolean): Promise<Response> {
    // A6a/F11/F12(b): auth + network-posture guard runs BEFORE any transport work, on EVERY request/method
    // (POST/GET/DELETE), independent of session state. Transparent-id (§3.2 m4): a loopback-origin request is
    // EXEMPT from the shared-token gate (callbacks are always loopback), judged by the real transport peer
    // (fail-closed for a null/unresolvable peer). Tokenless loopback → permissive (unchanged default).
    const denied = mcpAuthGuard(req, peerIsLoopback);
    if (denied) return denied;
    // Transparent-id (spec §3.1): resolve the caller's identity from the NON-SECRET X-MA-Peer-Session id
    // FRESH on EVERY request (never cached by mcp-session-id — F2), against the server's OWN authoritative
    // runtime (ctx.runtimeOf). Runs even in the tokenless-loopback default (decoupled from the access gate
    // above). No worker resolves when runtimeOf is absent (a $0 tool test) — the guard falls back to operator.
    const authInfo = callerToAuthInfo(resolveCaller(req, ctx.runtimeOf ?? (() => undefined)));
    evictIdle(); // lazy sweep on access (the eviction seam P4 extends)
    const sessionId = req.headers.get("mcp-session-id");
    if (sessionId) {
      const ent = sessions.get(sessionId);
      if (!ent) return sessionNotFound(); // unknown/evicted — NEVER mint a fresh server
      ent.lastSeen = Date.now();
      return ent.transport.handleRequest(req, { authInfo });
    }
    // No session id → the initialize request (or a malformed non-initialize with no
    // id, which the transport itself rejects). Cap the connection map first (DoS: an initialize flood
    // would otherwise grow it unbounded until the idle-TTL sweep), then mint a fresh pair and let it handle.
    if (sessions.size >= maxConnections()) return connectionLimit();
    const created = newSession();
    await created.server.connect(created.transport);
    return created.transport.handleRequest(req, { authInfo });
  }

  // The terminal-release hook: when an ma session reaches terminal (routes/server.ts's terminateLive +
  // the sinkFor terminal branch call this), drop its quota slot + ownership record. Both are no-ops for a
  // non-mcp session (a session NOT spawned via spawn_peer was never in either), so the terminal sites can
  // call it unconditionally — the "IF /mcp-origin" guard is naturally satisfied by set/map membership.
  const onSessionTerminal = (maSessionId: string): void => {
    quota.release(maSessionId);
    ownership.delete(maSessionId);
    // S5 P1: revoke the worker's callback token on genuine terminal (survives hibernation — only terminal
    // revokes, matching quota's hold-through-hibernate). No-op for a non-worker session (never minted one).
    workerTokens.revoke(maSessionId);
  };

  // `sessions` is exposed for lifecycle tests (assert eviction/close removes entries) and for the P4
  // peer-reap to iterate. `ownership`/`quota` are exposed for the accounting tests + P3/P4 enforcement.
  // `workerTokens` (S5 P1) is exposed for the identity tests + P2/P3 mint-on-spawn + the live confirmation;
  // `observeToolCalls` is the resolved-Caller observability seam. `onSessionTerminal` is the hook the
  // engine's terminal sites call (now also revokes the worker token). None are part of the request path.
  return { handleMcpRequest, sessions, ownership, quota, workerTokens, observeToolCalls, onSessionTerminal };
}

export type McpFace = ReturnType<typeof buildMcpFace>;
