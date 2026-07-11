/**
 * tools.ts — the ma-api MCP tool definitions, kept TRANSPORT-FREE.
 *
 * Each tool is a plain descriptor { name, description, params, handler } where
 * `params` is a plain spec (mcp/server.ts maps it to a zod inputSchema at
 * registration). This keeps the tool logic $0-testable without the MCP SDK: a
 * test can call `maTools(ctx)[i].handler(args, extra)` directly with a fake ctx and
 * assert the MCP `{ content:[{ type:"text", text }] }` result — no transport.
 *
 * Handlers translate engine results into MCP text content and surface failures
 * LOUDLY as text (never hang, never silently swallow — mirrors codex-broker's
 * tools.mjs). P2 adds the lifecycle-creation tools (`create_agent`,
 * `create_environment`) and the headline convenience `spawn_peer` (auto-mint a
 * throwaway agent + environment, then spawn a cloud peer via the shared
 * `createSessionInternal` engine fn). `spawn_peer` also records ownership +
 * reserves a quota slot (P4 enforces the LIMIT; P2 only accounts).
 */
import type { SessionObj, AgentObj, EnvObj, MaEvent, InboundEvent, CreateSessionResult, SendTurnResult, IdleWaitResult } from "../core/types";
import type { Ownership } from "./ownership";
import type { Quota } from "./quota";
import type { Caller, CallerRuntime } from "./auth";

// A plain param spec — server.ts's paramsToZodShape maps it to a zod field. `type` covers
// string/number/object/array; an `enum` narrows a string field to a fixed set.
export type ToolParamSpec = {
  type: "string" | "number" | "object" | "array";
  required?: boolean;
  description?: string;
  enum?: string[];
};

export type ToolResult = { content: Array<{ type: "text"; text: string }> };

// Per-call context the transport threads in: the calling connection's mcp-session-id (from the
// SDK's RequestHandlerExtra.sessionId), so `spawn_peer` can record spawn ownership; and (S5 P1) the
// transparent-id resolved `caller` identity (from RequestHandlerExtra.authInfo, re-resolved every request —
// never mcp-session-id-derived, F2). Both optional — a $0 direct-call test may omit them, and a stateless
// call has no session id. P1 threads `caller` through; P3 consumes it for per-tree ownership + depth.
export type ToolCallCtx = { mcpSessionId?: string; caller?: Caller };

export type MaTool = {
  name: string;
  description: string;
  params: Record<string, ToolParamSpec>;
  handler: (args?: Record<string, unknown>, callCtx?: ToolCallCtx) => Promise<ToolResult>;
};

// The engine surface the tools need — kept minimal + injectable so tools.ts is $0-testable with a
// fake ctx. `listSessions` applies the status filter + paging engine-side (it owns the store);
// createAgent/createEnvironment/createSession reuse the SAME store/engine paths the /v1 routes use
// (no duplicated writes). `serverCwd` is the spawn_peer default cwd (the server's process.cwd()).
export type MaEngineCtx = {
  // `filter` (S5 P3-m2) is an optional per-session predicate applied AFTER the status filter and BEFORE the
  // page slice, so the list_sessions tool's owner/tree filter runs over the FULL status-filtered store set
  // (not just the first `limit` rows) — a caller's owned session past store-row 1000 stays visible. Absent →
  // no extra filtering (the /v1 paging path).
  listSessions: (query: { status?: string; limit?: number; page?: number; filter?: (s: SessionObj) => boolean }) => SessionObj[];
  createAgent: (body: Record<string, unknown>) => AgentObj;
  createEnvironment: (body: Record<string, unknown>) => EnvObj;
  // S5 P2 — `opts` is the TRUSTED (never-wire) create-side switch the MCP tool supplies: `callbackCapable`
  // flags a /mcp-spawn_peer-origin cloud peer (→ inject the peer's own ma id as MA_MCP_SESSION + `ma-peers`
  // config + credential env), and `callerIdentity` is the P1-resolved caller (a worker's {sessionId,depth,
  // treeId}, or the operator marker) — createSessionInternal derives the peer's tree_id (worker → inherit;
  // operator → fresh root) + depth (worker → caller.depth+1; operator → 0) from it, and NEVER trusts a client
  // `spawn_depth`. The /v1 route OMITS `opts` → operator + not callback-capable (F3).
  createSession: (body: Record<string, unknown>, opts?: { callbackCapable?: boolean; callerIdentity?: Caller }) => Promise<CreateSessionResult>;
  serverCwd: string;
  // S5 B (§4.0) — whether an rc-bridge engine is injected into this backend. spawn_peer's `backend:"bridge"`
  // opt-in is GATED on it: absent → a clean `[spawn_peer denied]` (never mint a bridge env that would 400 for
  // want of an engine). The /v1 route + a cloud spawn never read it. buildMcpFace's real ctx wires `!!opts.engine`.
  engineAvailable?: boolean;
  // S5 P3 — the per-tree drive-scope oracle: the tree_id a session belongs to (reads ma:runtime), or
  // undefined for a session with no tree (a /v1 operator session) / an absent session. A worker caller may
  // drive/observe a target session S ⟺ `treeIdOf(S) === caller.treeId`. Optional so $0 tool tests can omit
  // it (a worker then owns nothing); buildMcpFace's real ctx (routes/server.ts) always wires it.
  treeIdOf?: (maSessionId: string) => string | undefined;
  // Transparent-id (spec §3.1) — the authoritative runtime a presented callback sid resolves to: depth/tree_id
  // from ma:runtime + status from the top-level SessionObj (a superset of treeIdOf). resolveCaller consumes it
  // to classify a caller by its X-MA-Peer-Session id. Optional so $0 tool tests can omit it (→ no worker
  // resolves); buildMcpFace's real ctx (routes/server.ts) always wires it.
  runtimeOf?: (maSessionId: string) => CallerRuntime | undefined;
  // P3 drive seams (buildServer-scope engine fns): sendTurn is the shared turn-drive (F5, preserves the
  // synchronous reawaken guard); awaitIdle blocks a turn on status_idle{end_turn} via the race-free
  // subscribeWithBackfill (F2); maxSeq snapshots the send cursor BEFORE a send; tail drains the event log
  // by seq cursor. All invoked at REQUEST time so they resolve buildServer's initialized bindings.
  sendTurn: (sessionId: string, events: InboundEvent[]) => Promise<SendTurnResult>;
  awaitIdle: (sessionId: string, sinceSeq: number, timeoutMs: number) => Promise<IdleWaitResult>;
  maxSeq: (sessionId: string) => number;
  tail: (sessionId: string, afterSeq: number, limit: number) => { events: Array<{ seq: number; event: MaEvent }>; last_seq: number };
  // P4 reap seam (NEW-1, §3a): archive (terminate) an owned peer when its owning MCP connection
  // disconnects or idles out. Drives the engine's shared terminate path (terminateLive → frees the child
  // + releases the quota slot + drops ownership via onSessionTerminal). Optional so $0 tool tests can omit
  // it; buildMcpFace's real ctx (routes/server.ts) always wires it.
  archiveSession?: (maSessionId: string) => void;
};

// The full ctx bound into the tools: the engine surface PLUS the spawn-accounting seams (built by
// buildMcpFace and merged in, since they're transport-scoped, not engine-scoped). `reapIfConnClosed` is
// the in-flight-spawn backstop: spawn_peer calls it AFTER commit so a peer whose owning connection
// disconnected mid-spawn (onclose's reap already fired, before ownership was recorded) is reaped now.
export type MaToolCtx = MaEngineCtx & {
  ownership: Ownership;
  quota: Quota;
  reapIfConnClosed?: (maSessionId: string, mcpSessionId: string) => boolean;
};

const STR = (description: string, opts: { required?: boolean; enum?: string[] } = {}): ToolParamSpec => ({
  type: "string",
  required: opts.required ?? false,
  description,
  ...(opts.enum ? { enum: opts.enum } : {}),
});
const NUM = (description: string): ToolParamSpec => ({ type: "number", required: false, description });
const ARR = (description: string): ToolParamSpec => ({ type: "array", required: false, description });
const OBJ = (description: string): ToolParamSpec => ({ type: "object", required: false, description });

function text(t: string): ToolResult {
  return { content: [{ type: "text", text: t }] };
}

function errMsg(error: unknown): string {
  return String((error as { message?: unknown } | null)?.message ?? error);
}

// Default block window for send_and_wait when the caller omits timeout_ms.
const DEFAULT_WAIT_MS = 60_000;

// S5 P3 drive/observe SCOPE enforcement. A drive/poll tool may only touch a session in the caller's
// scope; anything else is rejected with the SAME not_found result an absent session gets, so the tool
// never LEAKS the existence of another peer's session. Two scopes by resolved caller identity (D1):
//   - a WORKER caller: PER-TREE — allow target session S ⟺ `treeIdOf(S) === caller.treeId` (ancestors,
//     descendants, cousins in the same tree). Cross-tree / absent → not_found.
//   - an OPERATOR caller (or an unidentified $0 call): PER-CONNECTION (S4) — allow ⟺ `ownerOf(S)` is an
//     `operator-conn` owned by THIS connection's mcp-session-id.
// Returns the rejection ToolResult, or undefined when the caller is in scope.
function ownershipDenied(ctx: MaToolCtx, callCtx: ToolCallCtx | undefined, sessionId: string): ToolResult | undefined {
  const notFound = text(`[not_found] session not found`); // uniform 404-equivalent — no existence leak
  const caller = callCtx?.caller;
  if (caller?.kind === "worker") {
    const tid = ctx.treeIdOf?.(sessionId);
    return tid !== undefined && tid === caller.treeId ? undefined : notFound; // per-tree
  }
  // operator / unidentified → S4 per-connection ownership against the operator-conn model.
  const mcpSid = callCtx?.mcpSessionId;
  const owner = mcpSid ? ctx.ownership.ownerOf(sessionId) : undefined;
  return owner && owner.model === "operator-conn" && owner.mcpSessionId === mcpSid ? undefined : notFound;
}

/** Extract the single required session_id arg as a string ("" when absent → ownership rejects it). */
function sessionIdOf(a: Record<string, unknown>): string {
  return typeof a.session_id === "string" ? a.session_id : "";
}

/** Build the tool set bound to an engine + accounting ctx. */
export function maTools(ctx: MaToolCtx): MaTool[] {
  return [
    {
      name: "list_sessions",
      description:
        "List the managed-agent sessions THIS connection spawned (via spawn_peer) on this backend (id, status, agent snapshot, timestamps, …). Scoped to your own sessions — a session another connection spawned (or a session created out-of-band via the HTTP API) is not listed. Optionally filter by status and page. Returns the full session objects as JSON so a client can drive the lifecycle.",
      params: {
        status: STR("Optional status filter: one of running, idle, rescheduling, terminated.", {
          enum: ["running", "idle", "rescheduling", "terminated"],
        }),
        limit: NUM("Max sessions to return (default 100, capped at 1000)."),
        page: NUM("Zero-based page index (default 0)."),
      },
      handler: async (a = {}, callCtx) => {
        try {
          const status = typeof a.status === "string" ? a.status : undefined;
          const limit = typeof a.limit === "number" && a.limit > 0 ? Math.min(a.limit, 1000) : 100;
          const page = typeof a.page === "number" && a.page > 0 ? a.page : 0;
          // S5 P3 drive-scope: a WORKER caller sees its WHOLE tree (every session with treeIdOf === its
          // treeId); an OPERATOR caller (or an unidentified call) sees its per-connection operator-conn set
          // (S4). Pass `inScope` to the engine so the owner/tree filter runs over the FULL status-filtered
          // store set BEFORE the page slice (P3-m2) — a caller's owned session past store-row 1000 stays
          // visible; the returned PAGE is then the caller's OWN slice, not a slice of the global set. The
          // `limit` still caps the RETURNED page at 1000; it's the old candidate-set cap that was the bug.
          const caller = callCtx?.caller;
          const mcpSid = callCtx?.mcpSessionId;
          const inScope = (s: SessionObj): boolean => {
            if (caller?.kind === "worker") {
              const tid = ctx.treeIdOf?.(s.id);
              return tid !== undefined && tid === caller.treeId;
            }
            if (!mcpSid) return false; // no connection id → nothing owned
            const owner = ctx.ownership.ownerOf(s.id);
            return !!owner && owner.model === "operator-conn" && owner.mcpSessionId === mcpSid;
          };
          const data = ctx.listSessions({ status, limit, page, filter: inScope });
          // richest-context-flow: hand the client the FULL session objects, not a
          // trimmed projection — it decides what it needs downstream.
          return text(JSON.stringify({ data }, null, 2));
        } catch (error) {
          return text(`[list_sessions failed] ${errMsg(error)}`);
        }
      },
    },
    {
      name: "create_agent",
      description:
        "Mint a managed-agent 'agent' on this backend (the reusable role definition a session runs: model, system prompt, mcp servers, tools). Returns the created agent object as JSON (its `id` is usable in a subsequent session create). Permissive defaults apply when a field is omitted.",
      params: {
        model: STR("Model id the agent runs (default: the backend's permissive default)."),
        system: STR("System prompt for the agent (--append-system-prompt)."),
        name: STR("Human-readable agent name (default: 'agent')."),
        mcp_servers: ARR("MCP server configs the agent's worker should load."),
        tools: ARR("Tool toolset entries ({ name, enabled }) — enabled/disabled built-ins."),
        skills: ARR("Skill references the agent declares (max 20): { type:'anthropic', skill_id } or { type:'custom', skill_id, version? }."),
      },
      handler: async (a = {}) => {
        try {
          const agent = ctx.createAgent(a);
          return text(JSON.stringify({ id: agent.id, agent }, null, 2));
        } catch (error) {
          return text(`[create_agent failed] ${errMsg(error)}`);
        }
      },
    },
    {
      name: "create_environment",
      description:
        "Mint a managed-agent 'environment' on this backend (where + how a session's worker runs: config.type, cwd, spawn_mode, config_dir). Returns the created environment object as JSON (its `id` is usable in a subsequent session create).",
      params: {
        config: OBJ("Environment config object: { type?, cwd?, spawn_mode?, config_dir?, permission_mode?, … }."),
        name: STR("Human-readable environment name (default: 'environment')."),
      },
      handler: async (a = {}) => {
        try {
          const env = ctx.createEnvironment(a);
          return text(JSON.stringify({ id: env.id, environment: env }, null, 2));
        } catch (error) {
          return text(`[create_environment failed] ${errMsg(error)}`);
        }
      },
    },
    {
      name: "spawn_peer",
      description:
        "Spawn a new peer session in one call: auto-mint a throwaway agent + environment (permissive defaults) and start a worker. Returns the ma `session_id` (JSON) — drive it via the session lifecycle tools/endpoints. Defaults to permission_mode 'bypassPermissions' so the peer runs its tools without wedging on a gate (override explicitly to restrict). Defaults to the 'cloud' backend (an in-process claude child); pass backend:'bridge' to run the peer out-of-process via the rc-bridge engine (requires an injected engine — else a clean denial).",
      params: {
        cwd: STR("Working directory for the peer's worker (default: the server's cwd)."),
        backend: STR("Execution backend for the peer: 'cloud' (in-process claude child, default) or 'bridge' (out-of-process via the rc-bridge engine; requires an injected engine).", {
          enum: ["cloud", "bridge"],
        }),
        spawn_mode: STR("Worker spawn mode.", { enum: ["same-dir", "worktree"] }),
        model: STR("Model id the peer runs (default: the backend's permissive default)."),
        system_prompt: STR("System prompt for the peer (--append-system-prompt)."),
        mcp_servers: ARR("MCP server configs the peer's worker should load."),
        allowed_tools: ARR("Tool names the peer may use (enabled built-ins)."),
        permission_mode: STR("Permission mode (default: bypassPermissions).", {
          enum: ["default", "acceptEdits", "bypassPermissions", "plan"],
        }),
        config: OBJ("Extra environment config passthrough (merged under cwd/spawn_mode/permission_mode)."),
      },
      handler: async (a = {}, callCtx) => {
        const mcpSid = callCtx?.mcpSessionId;
        // S5 B (§4.0) — the DELIBERATE bridge opt-in. `backend:"bridge"` runs the peer out-of-process via the
        // rc-bridge engine; it is GATED on an injected engine and checked BEFORE any quota reservation (a pure
        // denial mints nothing, so there is no reservation to roll back). The implicit `config.type` passthrough
        // stays IGNORED (ADV-5) — only this explicit param opts in. Default "cloud" (an unknown value → cloud).
        const backend = a.backend === "bridge" ? "bridge" : "cloud";
        if (backend === "bridge" && !ctx.engineAvailable) {
          return text(`[spawn_peer denied] bridge backend requires an injected rc-bridge engine`);
        }
        // F4 + A6q: reserve a quota slot SYNCHRONOUSLY, before any await — so a concurrent spawn can't slip
        // past the cap between the check and the mint, and so the accounting can't leak. P4 ENFORCES the
        // layered caps here: a rejection surfaces WHICH cap (global backend ceiling vs this connection's
        // per-conn budget) LOUDLY as MCP text, and NEVER mints a session.
        const reserved = ctx.quota.reserve(mcpSid);
        if (!reserved.ok) {
          return text(reserved.which === "per_conn"
            ? `[spawn_peer denied] per-connection spawn quota reached (MA_MCP_SPAWN_QUOTA_PER_CONN); this connection already holds its budget of concurrent peers — terminate one before spawning another`
            : `[spawn_peer denied] global spawn quota reached (MA_MCP_SPAWN_QUOTA); the backend is at its concurrent-peer ceiling — retry once some peers terminate`);
        }
        // S5 P3 (F1): the spawn-DEPTH ceiling is enforced at the createSessionInternal CHOKEPOINT now (for
        // BOTH the /mcp spawn_peer path AND /v1), deriving the peer's depth from the TRUSTED caller identity
        // — spawn_peer no longer pre-checks depth nor threads a client `spawn_depth` (an untrusted body can't
        // forge its depth). A depth-ceiling rejection comes back as a createSession `{ok:false}` and is
        // surfaced + rolled back by the generic failure path below (no slot leak). The resolved caller (P1)
        // is passed through the TRUSTED sopts seam so the chokepoint derives tree_id + depth from it.
        const caller = callCtx?.caller;
        try {
          // 1) Auto-mint a throwaway PERMISSIVE agent (given fields, else permissive defaults).
          const agentBody: Record<string, unknown> = { name: "mcp-peer" };
          if (typeof a.model === "string") agentBody.model = a.model;
          if (typeof a.system_prompt === "string") agentBody.system = a.system_prompt;
          if (Array.isArray(a.mcp_servers)) agentBody.mcp_servers = a.mcp_servers;
          if (Array.isArray(a.allowed_tools)) agentBody.tools = a.allowed_tools.map((name) => ({ name, enabled: true }));
          const agent = ctx.createAgent(agentBody);

          // 2) Auto-mint a throwaway environment (cloud OR bridge per `backend`) carrying cwd/spawn_mode/
          //    config_dir + a permissive permission_mode (bypassPermissions by default; an explicit override wins).
          const extraCfg = (a.config && typeof a.config === "object" ? (a.config as Record<string, unknown>) : {});
          const permission_mode = typeof a.permission_mode === "string" ? a.permission_mode : "bypassPermissions";
          const cwd = (typeof a.cwd === "string" ? a.cwd : undefined) ?? (typeof extraCfg.cwd === "string" ? extraCfg.cwd : undefined) ?? ctx.serverCwd;
          const spawn_mode = (typeof a.spawn_mode === "string" ? a.spawn_mode : undefined) ?? (typeof extraCfg.spawn_mode === "string" ? extraCfg.spawn_mode : undefined);
          const config: Record<string, unknown> = {
            networking: { type: "unrestricted" },
            packages: {},
            ...extraCfg,
            // PINNED LAST: the EXPLICIT `backend` param is the only opt-in — a caller's implicit config.type
            // (e.g. "bridge" buried in the `config` passthrough) is still ignored (ADV-5). Default "cloud".
            type: backend === "bridge" ? "bridge" : "cloud",
            cwd,
            permission_mode,
            ...(spawn_mode ? { spawn_mode } : {}),
          };
          const env = ctx.createEnvironment({ name: "mcp-peer-env", config });

          // 3) Spawn the cloud peer through the SHARED engine fn (same path as POST /v1/sessions). S5 P2/P3:
          //    a spawn_peer-origin cloud peer is CALLBACK-CAPABLE — pass the trusted `callbackCapable` flag +
          //    the P1-resolved `callerIdentity` (a worker's {sessionId,depth,treeId}, or the operator marker,
          //    never fabricated). The chokepoint derives the peer's tree_id (worker → inherit W.treeId;
          //    operator → fresh tree root) + depth (worker → W.depth+1; operator → 0), mints its callback
          //    token, merges the `ma-peers` config, and injects the credential env — ATOMICALLY. NO client
          //    `spawn_depth` is threaded (the chokepoint strips it).
          const result = await ctx.createSession(
            { agent: agent.id, environment_id: env.id },
            { callbackCapable: true, callerIdentity: caller ?? { kind: "operator" } },
          );
          if (!result.ok) {
            ctx.quota.rollback(mcpSid); // F4: no slot leak — the reservation never became a session
            return text(`[spawn_peer failed] ${result.status} ${result.type}: ${result.message}`);
          }
          const id = result.session.id;
          // Build the success text BEFORE commit so nothing after commit can throw into the catch (a throw
          // there would rollback an ALREADY-committed reservation — double-decrement). SessionObj is plain
          // server-built data, but precomputing removes the theoretical JSON.stringify throw window.
          const okText = JSON.stringify({ session_id: id, session: result.session }, null, 2);
          // Record ownership BEFORE commit so commit(id) is the LAST accounting mutation — nothing after it
          // rolls back. commit + the in-flight-close backstop below cannot throw. S5 P3 — tag the OWNER MODEL
          // by the resolved caller (load-bearing for the reap respec, D4): an OPERATOR caller → operator-conn
          // keyed by its mcp-session-id (S4 per-connection reap); a WORKER caller → worker-tree keyed by its
          // tree_id, so its transport drop+reconnect does NOT trip the onclose reap (only operator-conn peers
          // are reaped on connection close).
          if (mcpSid) {
            if (caller?.kind === "worker") ctx.ownership.record(id, { model: "worker-tree", treeId: caller.treeId, workerSessionId: caller.sessionId });
            else ctx.ownership.record(id, { model: "operator-conn", mcpSessionId: mcpSid });
          }
          ctx.quota.commit(id, mcpSid); // the reservation is now bound to a real session id (+ conn tally)
          // Owner-disconnect race — ONLY for an operator-conn peer: if THIS connection closed while
          // createSession was in flight (its onclose reap ran before the ownership.record above), reap the
          // just-committed peer now. A WORKER-tree peer is EXEMPT from connection-close reap (the respec), so
          // its owning connection dropping mid-spawn must NOT reap it. No-op when the conn is alive.
          if (mcpSid && caller?.kind !== "worker") ctx.reapIfConnClosed?.(id, mcpSid);
          return text(okText);
        } catch (error) {
          ctx.quota.rollback(mcpSid); // F4: an unexpected throw must also release the reservation
          return text(`[spawn_peer failed] ${errMsg(error)}`);
        }
      },
    },
    {
      name: "send",
      description:
        "Send a user message to an owned peer session and return IMMEDIATELY (fire-and-forget: the turn runs asynchronously; the ack echoes the accepted inbound event, NOT the reply). Use send_and_wait to block for the assistant's reply. Ownership-checked (a session this connection didn't spawn → not_found).",
      params: {
        session_id: STR("The ma session id to drive (must be owned by this connection).", { required: true }),
        text: STR("The user message text to send.", { required: true }),
      },
      handler: async (a = {}, callCtx) => {
        try {
          const sessionId = sessionIdOf(a);
          const denied = ownershipDenied(ctx, callCtx, sessionId);
          if (denied) return denied;
          const r = await ctx.sendTurn(sessionId, [{ type: "user.message", content: [{ type: "text", text: String(a.text ?? "") }] }]);
          if (!r.ok) return text(`[send failed] ${r.status} ${r.type}: ${r.message}`);
          return text(JSON.stringify({ status: "sent", session_id: sessionId, events: r.events }, null, 2));
        } catch (error) {
          return text(`[send failed] ${errMsg(error)}`);
        }
      },
    },
    {
      name: "send_and_wait",
      description:
        "Send a user message to an owned peer session and BLOCK until the turn completes, then return the assistant text of THIS turn. Resolves ONLY on session.status_idle{end_turn}. On a permission gate it returns status 'requires_action' with the pending event_ids + a pointer to `respond` (never a silent partial); on timeout it returns status 'timeout' with the accumulated partial text + a [timeout] note (never a silent empty). Ownership-checked (a session this connection didn't spawn → not_found).",
      params: {
        session_id: STR("The ma session id to drive (must be owned by this connection).", { required: true }),
        text: STR("The user message text to send.", { required: true }),
        timeout_ms: NUM("Max ms to wait for the turn to reach end_turn (default 60000)."),
      },
      handler: async (a = {}, callCtx) => {
        try {
          const sessionId = sessionIdOf(a);
          const denied = ownershipDenied(ctx, callCtx, sessionId);
          if (denied) return denied;
          const timeoutMs = typeof a.timeout_ms === "number" && a.timeout_ms > 0 ? a.timeout_ms : DEFAULT_WAIT_MS;
          // Snapshot the send cursor BEFORE the send, so awaitIdle's backfill can replay every event of
          // THIS turn even if it completes synchronously between the send and the subscribe (F2 race fix).
          const sinceSeq = ctx.maxSeq(sessionId);
          const sent = await ctx.sendTurn(sessionId, [{ type: "user.message", content: [{ type: "text", text: String(a.text ?? "") }] }]);
          if (!sent.ok) return text(`[send_and_wait failed] ${sent.status} ${sent.type}: ${sent.message}`);
          const r = await ctx.awaitIdle(sessionId, sinceSeq, timeoutMs);
          if (r.kind === "idle") {
            return text(JSON.stringify({ status: "idle", stop_reason: "end_turn", session_id: sessionId, text: r.text }, null, 2));
          }
          if (r.kind === "requires_action") {
            return text(JSON.stringify({
              status: "requires_action",
              session_id: sessionId,
              text: r.text,
              event_ids: r.event_ids,
              note: "[requires_action] the turn paused on a permission gate",
              hint: "answer it with respond {session_id, event_id, decision:'approve'|'deny'}",
            }, null, 2));
          }
          return text(JSON.stringify({
            status: "timeout",
            session_id: sessionId,
            text: r.text,
            timeout_ms: timeoutMs,
            note: "[timeout] the turn did not reach end_turn before the deadline; any partial assistant text is above",
          }, null, 2));
        } catch (error) {
          return text(`[send_and_wait failed] ${errMsg(error)}`);
        }
      },
    },
    {
      name: "respond",
      description:
        "Answer an owned peer session's pending PERMISSION gate (the requires_action surfaced by send_and_wait). decision 'approve' allows the gated tool, 'deny' rejects it; the turn then proceeds (poll it with send_and_wait/tail_events). PERMISSION gates only — spawn_peer mints no client custom tools, so custom-tool gates are out of scope. Ownership-checked (a session this connection didn't spawn → not_found).",
      params: {
        session_id: STR("The ma session id (must be owned by this connection).", { required: true }),
        event_id: STR("The agent.tool_use event id from the requires_action event_ids.", { required: true }),
        decision: STR("approve to allow the gated tool, deny to reject it.", { required: true, enum: ["approve", "deny"] }),
        input: OBJ("Optional passthrough; { message } supplies the deny reason on a deny."),
      },
      handler: async (a = {}, callCtx) => {
        try {
          const sessionId = sessionIdOf(a);
          const denied = ownershipDenied(ctx, callCtx, sessionId);
          if (denied) return denied;
          // The Session's resolveConfirmation reads `result: "allow"|"deny"` — map the friendlier
          // approve/deny decision to it. A deny may carry a reason via input.message (deny_message).
          const isDeny = a.decision === "deny";
          const confirmation: InboundEvent = {
            type: "user.tool_confirmation",
            tool_use_id: typeof a.event_id === "string" ? a.event_id : "",
            result: isDeny ? "deny" : "allow",
          };
          const inp = a.input;
          if (isDeny && inp && typeof inp === "object" && typeof (inp as Record<string, unknown>).message === "string") {
            (confirmation as Record<string, unknown>).deny_message = (inp as Record<string, unknown>).message;
          }
          const r = await ctx.sendTurn(sessionId, [confirmation]);
          if (!r.ok) return text(`[respond failed] ${r.status} ${r.type}: ${r.message}`);
          return text(JSON.stringify({ status: "responded", session_id: sessionId, event_id: a.event_id, decision: isDeny ? "deny" : "approve" }, null, 2));
        } catch (error) {
          return text(`[respond failed] ${errMsg(error)}`);
        }
      },
    },
    {
      name: "tail_events",
      description:
        "Drain an owned peer session's durable event log by seq cursor. after_seq returns only events with seq greater than it (omit it for the full log from the start); limit caps the batch. Returns { events:[{seq,event}], last_seq } — poll again with last_seq as the next after_seq. Ownership-checked (a session this connection didn't spawn → not_found).",
      params: {
        session_id: STR("The ma session id (must be owned by this connection).", { required: true }),
        after_seq: NUM("Return only events with seq > this (default: -1 = from the start)."),
        limit: NUM("Max events to return (default 1000, capped at 10000)."),
      },
      handler: async (a = {}, callCtx) => {
        try {
          const sessionId = sessionIdOf(a);
          const denied = ownershipDenied(ctx, callCtx, sessionId);
          if (denied) return denied;
          const afterSeq = typeof a.after_seq === "number" ? a.after_seq : -1;
          const limit = typeof a.limit === "number" && a.limit > 0 ? Math.min(a.limit, 10000) : 1000;
          const { events, last_seq } = ctx.tail(sessionId, afterSeq, limit);
          return text(JSON.stringify({ events, last_seq }, null, 2));
        } catch (error) {
          return text(`[tail_events failed] ${errMsg(error)}`);
        }
      },
    },
    {
      name: "interrupt",
      description:
        "Interrupt an owned peer session's in-flight turn (SIGINT to its worker), leaving it idle and ready for the next message. Ownership-checked (a session this connection didn't spawn → not_found).",
      params: {
        session_id: STR("The ma session id to interrupt (must be owned by this connection).", { required: true }),
      },
      handler: async (a = {}, callCtx) => {
        try {
          const sessionId = sessionIdOf(a);
          const denied = ownershipDenied(ctx, callCtx, sessionId);
          if (denied) return denied;
          const r = await ctx.sendTurn(sessionId, [{ type: "interrupt" }]);
          if (!r.ok) return text(`[interrupt failed] ${r.status} ${r.type}: ${r.message}`);
          return text(JSON.stringify({ status: "interrupted", session_id: sessionId }, null, 2));
        } catch (error) {
          return text(`[interrupt failed] ${errMsg(error)}`);
        }
      },
    },
    {
      name: "archive",
      description:
        "Terminate (archive) an owned peer session: stop its worker child, release its spawn-quota slot, drop its ownership, and emit the terminal event. This is the clean lifecycle-close counterpart to spawn_peer — use it to DETERMINISTICALLY tear down a peer you own rather than waiting for idle/hibernate-TTL reclaim. Ownership-checked (a session this caller didn't spawn — or an unknown/already-gone one — → not_found, no existence leak). Works for BOTH an operator caller (archive its per-connection-owned peer) and a per-tree worker caller (archive any session in its tree).",
      params: {
        session_id: STR("The ma session id to archive (must be owned by this caller, or in your tree).", { required: true }),
      },
      handler: async (a = {}, callCtx) => {
        try {
          const sessionId = sessionIdOf(a);
          // Ownership guard mirrors the drive tools: it covers BOTH not-owned and non-existent (an unknown
          // session → ownerOf undefined → not_found), so no separate existence check is needed. Per-tree for
          // a worker caller, per-connection (operator-conn) for an operator/unidentified caller.
          const denied = ownershipDenied(ctx, callCtx, sessionId);
          if (denied) return denied;
          // Guard the OPTIONAL archive seam (a $0 tool test may omit it; buildMcpFace's real ctx always wires
          // it to terminateLive → frees child + releases quota + drops ownership via onSessionTerminal).
          if (!ctx.archiveSession) return text("[archive unavailable] this backend has no archive seam wired");
          ctx.archiveSession(sessionId);
          return text(JSON.stringify({ status: "archived", session_id: sessionId }, null, 2));
        } catch (error) {
          return text(`[archive failed] ${errMsg(error)}`);
        }
      },
    },
  ];
}
