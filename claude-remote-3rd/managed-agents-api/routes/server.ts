import { Store } from "../core/store";
import { Session, type CustomToolDecl } from "../cloud-driver/session";
import { createBridgeDriver, type BridgeWorkItem } from "../bridge-driver";
import { createCodexDriver, type CodexConnectionLike } from "../codex-driver";
import { makeIdGen } from "../core/ids";
import { buildClaudeArgv, type ClaudeConfig } from "../core/argv";
import { buildMcpConfig } from "../core/mcp-config";
import { reconcileOnBoot } from "../core/reconcile";
import { readRuntime, markHibernated, markAwake, reconcileClaudeSessionId } from "../core/runtime";
import { MAX_SKILLS, parseSkillRefs, materializeSkills, resolveAnthropic, makeCustomResolver, MA_SKILL_MAX_BYTES_DEFAULT } from "../core/skills";
import { parseSkillUpload, type UploadFile, type SkillVersionObj } from "../core/skills-store";
import { ApiError } from "../core/errors";
import { sessionNotice } from "../core/events";
import { zipSync } from "fflate";
import { formatSse, heartbeat } from "../core/sse";
import type { MaEvent, SessionObj, AgentObj, EnvObj, SessionAgentSnapshot, InboundEvent, EnvConfig, WorkerConfigMode, CreateSessionResult, SendTurnResult, IdleWaitResult } from "../core/types";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, accessSync, constants, unlinkSync, mkdirSync, readdirSync, rmSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createLogger, newRequestId } from "../../shared/log.mjs";
import { maRedisEnabled, closeRedis } from "../../shared/redis/conn.mjs";
import { makeEmit, makeReplicaPump, startLiveMarkerBeat, markLive, unmarkLive, readStreamRange, isMarkedLive, writeSessRecord, delNode, type SessRecord } from "../events/fanout";
import { buildMcpFace } from "../mcp/server";
import { resolveMaxDepth, depthCheck } from "../mcp/depth";
import type { Caller } from "../mcp/auth";
import { isLoopbackPeer } from "../mcp/auth";

// A per-session SSE subscriber sink: receives each emitted event + its durable seq. The `live` /
// `hibernated` Sets hold these; subscribeWithBackfill attaches/detaches one, and sinkFor fans out to them.
type Subscriber = (e: MaEvent, seq: number) => void;

// A bridge-type session has no in-proc Session (it runs on the rc-bridge engine),
// so `session` is optional; only the cloud path populates it. `driver` is set for the
// bridge path so the composition can feed worker events back in via ingestWorkerEvent.
// A live session is exactly one of two kinds: cloud (in-proc Session) or bridge (driver feeding
// worker events back via ingestWorkerEvent). Discriminated on `kind` so each path's handle is
// non-optional rather than two parallel maybe-fields.
type Live =
  | { kind: "cloud"; session: Session; subscribers: Set<(e: MaEvent, seq: number) => void> }
  | { kind: "bridge"; driver: ReturnType<typeof createBridgeDriver>; subscribers: Set<(e: MaEvent, seq: number) => void> }
  // codex: an in-proc codex-broker CodexSession (backend #3), driven through a
  // shared CodexConnection. Like cloud, it holds a live executor handle.
  | { kind: "codex"; driver: ReturnType<typeof createCodexDriver>; subscribers: Set<(e: MaEvent, seq: number) => void> }
  // relay (redis mode): a non-owner replica serving SSE for a session it doesn't own locally. No
  // session/driver — it only relays Stream events (via the pump) to its subscribers. Created on
  // subscribe when ma:live says the session is live; GC'd when its last subscriber leaves.
  | { kind: "relay"; subscribers: Set<(e: MaEvent, seq: number) => void> };

// Per-request correlation id, carried implicitly so the error envelope and logs can cite it
// without threading it through every handler. Set once at the request boundary (see handle()).
const reqCtx = new AsyncLocalStorage<{ reqId: string }>();
const log = createLogger("managed-agents-api");

const ERR = (status: number, type: string, message: string) =>
  Response.json({ type: "error", error: { type, message }, request_id: reqCtx.getStore()?.reqId ?? "req_local" }, { status });

// Max events an SSE reconnect backfills from the durable log in one shot; a client further behind than
// this catches up via the paged GET /events endpoint. Bounds a reconnect's replay cost.
const SSE_BACKFILL_CAP = 10000;

// The single mount path for the co-mounted HTTP MCP face (used by the content-length cap branch + the
// dispatch branch in route()). A shared const so the literal isn't duplicated across those call sites.
const MCP_PATH = "/mcp";

// Canonicalize a config_dir path for a stable equality compare (W3 shared-peer detection): resolve symlinks +
// normalize (`realpathSync`) when the path exists, else fall back to `resolve` (absolutize + drop trailing
// slash / `.`). So `/foo`, `/foo/`, `./foo` from cwd, and a symlink to the same target all compare equal —
// two live sessions pointing at the same operator dir written differently aren't missed. Never throws.
function canonicalizeDir(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

// Resolve the reconnect cursor: EventSource sends the last `id:` line back as the Last-Event-ID header;
// also accept a ?last-event-id / ?lastEventId query param for non-EventSource clients and tests. Returns
// a non-negative integer seq, or undefined (a fresh connect) for absent/malformed values.
function parseLastEventId(req: Request, url: URL): number | undefined {
  const raw = req.headers.get("last-event-id") ?? url.searchParams.get("last-event-id") ?? url.searchParams.get("lastEventId");
  if (raw == null || raw === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}


// Parse ?limit/?page defensively. `?limit` is a number (malformed/negative → the route default; capped at
// MAX_LIMIT). `?page` is now the OPAQUE CURSOR (W4 — was a numeric offset): the last item the prior page
// returned, echoed back by the SDK's PageCursor. For the 4 non-event routes it is that item's id; for the
// events route it is the last event's `seq` (Store.listEventsPage) — both opaque to the SDK. Absent/empty →
// undefined (from the start). Any non-empty string is a valid cursor (an unknown value simply matches nothing
// after it) — no numeric coercion here; the events route parses its seq cursor in listEventsPage.
const MAX_LIMIT = 1000;
function paging(url: URL, defLimit: number): { limit: number; afterId?: string } {
  const limit = Math.floor(Number(url.searchParams.get("limit")));
  const page = url.searchParams.get("page");
  return {
    limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, MAX_LIMIT) : defLimit,
    afterId: page != null && page !== "" ? page : undefined,
  };
}

// Wrap a paged slice into the SDK `PageCursor` envelope `{ data, next_page }` (core/pagination.d.ts
// `PageCursorResponse`). `next_page` is the OPAQUE cursor the SDK echoes back as `?page=` — W4 encodes it as
// the LAST returned item's `id` (a stable VALUE cursor; the store returns items with `id > ?page`), retiring
// the prior NEXT-PAGE-INDEX encoding that skipped/duplicated rows under concurrent insert/delete. Emit a
// cursor iff the slice FILLED the page (length === limit ⇒ maybe more); a short/empty slice ⇒ null (last
// page). Infinite-loop-proof: the SDK `PageCursor` stops on `next_page===null` OR an empty page
// (`pagination.mjs` hasNextPage() is false on `!items.length`), so an over-emitted cursor at an exact-multiple
// boundary costs at most one wasted fetch. Applied at the 4 non-event GET list routes (agents/sessions/skills/
// skill-versions — every item carries an `id`; versionWire projects one). The events route does NOT use this:
// it pages by the indexed durable `seq` and encodes next_page as the last event's seq (see Store.listEventsPage,
// the W4 O(log n) perf fix) — an id-cursor there would need an unindexed json_extract resolve per page.
function listEnvelope<T extends { id: string }>(items: T[], limit: number): { data: T[]; next_page: string | null } {
  return { data: items, next_page: items.length === limit ? items[items.length - 1]!.id : null };
}

// Normalize a multipart skills upload (Bun `req.formData()`) into `parseSkillUpload`'s `UploadFile[]` shape.
// The SDK's `beta.skills` client appends each Uploadable under the `files[]` field with stripFilenames=false
// (see the SDK `multipartFormRequestOptions(..., false)`), so each File's `.name` carries the in-tree path
// (e.g. "myskill/scripts/x.py") — exactly what `parseSkillUpload` re-derives `directory`/relPaths from.
// `display_title` (a scalar string field) rides alongside the files. String parts under `files[]` are ignored.
async function readSkillUpload(req: Request): Promise<{ files: UploadFile[]; displayTitle: string | null }> {
  // A malformed multipart body makes `req.formData()` throw — map it to a loud 400 (the route's try/catch
  // turns this ApiError into ERR) rather than letting it bubble to the top-level 500 (the SDK always sends a
  // well-formed body, but a raw client must not get a 500 for a bad upload). never-swallow-errors.
  let form;
  try {
    form = await req.formData();
  } catch {
    throw new ApiError(400, "invalid_request_error", "skills upload: malformed multipart body");
  }
  const files: UploadFile[] = [];
  for (const entry of form.getAll("files[]")) {
    if (typeof entry === "string") continue;
    files.push({ path: entry.name, content: await entry.arrayBuffer() });
  }
  const dt = form.get("display_title");
  return { files, displayTitle: typeof dt === "string" ? dt : null };
}

// Project a stored version to the SDK `VersionCreateResponse`/`VersionRetrieveResponse` wire shape — DROP the
// `files` tree (content lives only on the download route, never on the metadata wire; matches the SDK oracle).
function versionWire(v: SkillVersionObj) {
  return {
    id: v.id, type: v.type, skill_id: v.skill_id, version: v.version,
    directory: v.directory, name: v.name, description: v.description, created_at: v.created_at,
  };
}

// Map an agent's built-in tool identifier to claude's CLI tool name. PROVISIONAL /
// gate-pending: the exact --disallowedTools value casing (bash -> Bash) is NOT verified
// against real claude in-repo; Phase 4's probe pins the value format. Unknown names pass
// through unchanged (best-effort).
const BUILTIN_TOOL_CLI_NAME: Record<string, string> = {
  bash: "Bash", edit: "Edit", read: "Read", write: "Write",
  glob: "Glob", grep: "Grep", web_fetch: "WebFetch", web_search: "WebSearch",
};

// Resolve the worker restriction mode from MA_WORKER_CONFIG_MODE (default "inherit"). An unknown value
// is coerced to "inherit" (the safe, strip-nothing default) with a warning — a typo must never silently
// enable the allowlist narrowing (which would strip inherited + custom tools).
function resolveWorkerConfigMode(): WorkerConfigMode {
  const raw = process.env.MA_WORKER_CONFIG_MODE;
  if (raw === "inherit" || raw === "isolated" || raw === "allowlist") return raw;
  if (raw) log.warn("worker_config_mode.unknown", { value: raw, fallback: "inherit" });
  return "inherit";
}

// Walk the agent tools snapshot and collect DISABLED built-ins (enabled:false) into --disallowedTools
// (honored in EVERY mode) and ENABLED built-ins (enabled:true) into a candidate allowedTools list
// (USED ONLY in allowlist mode — the caller must NOT emit it in inherit/isolated, or the N1/A5
// invariant breaks: a stray allowlist silently strips inherited + custom mcp__acp-custom__* tools).
// Built-in SDK names are mapped to claude's CLI casing (bash -> Bash) via BUILTIN_TOOL_CLI_NAME;
// unknown names pass through. Tolerant of both the SDK toolset shape ({ configs:[{name,enabled}] })
// and a flat { name, enabled }.
function resolveToolFlags(tools: unknown): { disallowedTools?: string[]; allowedTools?: string[] } {
  if (!Array.isArray(tools)) return {};
  const disallowed: string[] = [];
  const allowed: string[] = [];
  const consider = (name: unknown, enabled: unknown) => {
    if (typeof name !== "string") return;
    const cli = BUILTIN_TOOL_CLI_NAME[name] ?? name;
    if (enabled === false) disallowed.push(cli);
    else if (enabled === true) allowed.push(cli);
  };
  for (const raw of tools) {
    if (!raw || typeof raw !== "object") continue;
    const el = raw as { configs?: unknown; name?: unknown; enabled?: unknown };
    if (Array.isArray(el.configs)) {
      for (const c of el.configs) { const cc = c as { name?: unknown; enabled?: unknown }; consider(cc?.name, cc?.enabled); }
    } else {
      consider(el.name, el.enabled);
    }
  }
  const out: { disallowedTools?: string[]; allowedTools?: string[] } = {};
  if (disallowed.length > 0) out.disallowedTools = disallowed;
  if (allowed.length > 0) out.allowedTools = allowed;
  return out;
}

export function buildServer(opts: { claudeArgv: string[]; salt?: string; dataDir?: string; mcpBaseUrl?: string; customTools?: CustomToolDecl[]; engine?: { enqueueWork: (w: BridgeWorkItem) => unknown }; sendToWorker?: (sessionId: string, event: InboundEvent) => void | Promise<void>; codexConnection?: CodexConnectionLike & { client?: { exitPromise?: Promise<unknown> }; close?: () => Promise<void> }; codexConnect?: () => Promise<CodexConnectionLike & { client?: { exitPromise?: Promise<unknown> }; close?: () => Promise<void> }>; redisEnabled?: boolean; makePump?: (deps: { subscribersFor: (sid: string) => Set<Subscriber> | undefined; isRelay: (sid: string) => boolean }) => ReturnType<typeof makeReplicaPump> }) {
  // `engine` is the rc-bridge engine consumed by the bridge-driver dispatch path (ADR-004);
  // when a session's environment is `bridge`-type, work is enqueued on it instead of spawning
  // an in-proc cloud-driver Session.
  const store = new Store(opts.dataDir);
  // Redis real-time SSE fanout gate: explicit opt (tests) overrides the MA_REDIS_URL presence gate.
  const redisOn = () => opts.redisEnabled ?? maRedisEnabled();
  // No salt in production → ULID ids (collision-free across restart, P0-2). A salt (tests only)
  // keeps the deterministic counter.
  const ids = makeIdGen(opts.salt);
  const now = () => new Date().toISOString();
  // S5 P2 — the ma-api callback base URL injected as `MA_MCP_URL` into a callback-capable peer's worker env
  // (the `ma-peers` --mcp-config entry interpolates `${MA_MCP_URL}/mcp`). ALWAYS loopback (127.0.0.1): the
  // worker is co-resident and reaches the server on loopback regardless of MA_BIND. main.ts passes the real
  // PORT; the default mirrors main.ts's `PORT ?? 8787`. Overridable via opts for a non-default bind.
  const mcpBaseUrl = opts.mcpBaseUrl ?? `http://127.0.0.1:${Number(process.env.PORT ?? 8787)}`;
  // Per-process identity + start time for the ma:node heartbeat (opt-in observability). Salted → the
  // id is deterministic in tests (flushable); production → ULID.
  const replicaId = ids("replica");
  const nodeStartedAt = now();
  // Build a ma:sess registry record from the cached SessionObj + its env kind (a best-effort real-time
  // mirror for external observers; SQLite stays the source of truth). Additive to ma:live.
  const sessRecord = (s: SessionObj, kind: string): SessRecord => ({
    status: s.status, kind, agent_id: s.agent?.id, environment_id: s.environment_id, created_at: s.created_at, updated_at: now(),
  });
  // S2 hibernate is default-ON; MA_HIBERNATE=0 (or "false") opts out (byte-equivalent pre-S2 terminate).
  // Read at decision time (not build) so it can gate per-decision without a rebuild. Hoisted above
  // reconcile so boot reconciliation is hibernation-aware (preserves resumable cloud orphans as idle).
  const hibernateEnabled = () => { const v = process.env.MA_HIBERNATE; return v !== "0" && v !== "false"; };
  // Spec skills-for-bridge — the operator-asserted "the bridge data-plane worker shares ma-api's filesystem"
  // posture switch. Default OFF (opt-IN): materializing into a bridge worker's ma-derived config_dir is only
  // visible when the fs is shared, and MA cannot INFER that (it only sees a local path) → require an explicit
  // assertion. Truthy = set to a non-empty value other than "0"/"false". Read at decision time (not build).
  const bridgeSharedFs = () => { const v = process.env.MA_BRIDGE_SHARED_FS; return v != null && v !== "" && v !== "0" && v !== "false"; };
  // Boot reconciliation (P0-3): orphaned cloud sessions reloaded from disk have no live child;
  // close them honestly so a reconnecting client sees a terminal state, not an un-driveable 404.
  // S2 #5: when hibernate is on, a resumable cloud orphan (persisted claude_session_id) is PRESERVED
  // as hibernated (wire status idle) instead — the POST-events reconcileResumable branch reawakens it.
  const reconciledOrphans = reconcileOnBoot(store, { now, idGen: ids, hibernateEnabled: hibernateEnabled() });
  // Boot orphan sweep (closes a Task-2 Minor): a crashed process can leave per-session --mcp-config
  // temp files (ma-mcp-<uuid>.json, written by core/mcp-config.ts's toFile) behind. Remove any stale
  // ones on boot — best-effort, only that glob, errors ignored. Scoped to an explicit dataDir: that dir
  // is THIS instance's private mcp temp dir, so sweeping it can't race a sibling. We deliberately do NOT
  // sweep a shared os.tmpdir() fallback, where a concurrent instance's LIVE file could be deleted.
  if (opts.dataDir) {
    try {
      for (const f of readdirSync(opts.dataDir)) {
        if (f.startsWith("ma-mcp-") && f.endsWith(".json")) {
          try { unlinkSync(join(opts.dataDir, f)); } catch { /* already gone / racing a teardown — ignore */ }
        }
      }
    } catch { /* dataDir missing / unreadable — nothing to sweep */ }
  }
  const live = new Map<string, Live>();
  // Per-session claude session-id of every LIVE cloud session (maSessionId -> claudeSessionId). The
  // create path rejects a claude_session_id already held by a live session (collision guard, S1
  // Phase 3); an entry is dropped when the session terminates (via terminateLive or the makeSink
  // terminal branch), so a terminated session's id is freely reusable.
  const claudeIdBySession = new Map<string, string>();
  // S2 hibernate (Phase 3): a resumable cloud session reclaimed for idleness is HIBERNATED, not
  // terminated — its child is stopped but its SSE `subscribers` Set is carried here (OUT of `live`, so
  // `live.get(id)` is undefined → the POST-events `!l` reawaken guard fires, `live.size` stays child-only
  // for maxSessions/healthz, and the redis marker beat never re-marks it). A subsequent inbound reawakens
  // it via `claude --resume`, reusing this SAME Set object (SSE continuity) and deleting the entry.
  const hibernated = new Map<string, { subscribers: Set<(e: MaEvent, seq: number) => void>; claudeSessionId: string; hibernatedAt: string }>();
  // Real-time event fanout. Default (no MA_REDIS_URL): events fan out to local SSE subscribers in
  // process (the `emit` below just archives + returns seq; makeSink does the local fanout). Redis
  // mode: emit also XADDs to a per-session Stream + PUBLISHes a wake; a per-replica pump reads the
  // Stream back and fans into local subscribers (so delivery is uniform + cross-replica), an
  // event-independent beat keeps each owned session's ma:live marker fresh, and cross-replica
  // subscribers attach via the pump (Phase 5). See events/fanout.ts + events/contract.md.
  const emit = makeEmit(store, redisOn);
  const pump = redisOn()
    ? (opts.makePump ?? makeReplicaPump)({ subscribersFor: (sid) => live.get(sid)?.subscribers ?? hibernated.get(sid)?.subscribers, isRelay: (sid) => live.get(sid)?.kind === "relay" })
    : undefined;
  const stopBeat = redisOn()
    ? startLiveMarkerBeat(replicaId, nodeStartedAt, () => [...live.keys()].filter((sid) => live.get(sid)?.kind !== "relay")) // owned only, never relay
    : undefined;
  if (pump) void pump.start();
  // Redis-mode boot cleanup: drop stale ma:live markers for orphaned sessions reconcile just terminated,
  // so a sibling replica relaying one sees the marker vanish and closes its relay stream (pump marker-check).
  if (redisOn() && reconciledOrphans.length) void Promise.all(reconciledOrphans.map((sid) => unmarkLive(sid)));
  // Terminal idempotency: makeSink (session-emitted terminal) and terminateLive (archive/idle-emitted
  // terminal) can race; a session appends/XADDs at most one session.status_terminated (a duplicate would
  // otherwise double-close streams and, in redis mode, collide the seq-derived stream id).
  const terminatedSids = new Set<string>();
  // Zero-dependency counters for /healthz + introspection (live = live.size; the rest are totals).
  const metrics = { events_emitted: 0, sse_subscribers: 0, sessions_created: 0 };
  const startedAt = Date.now();
  // DoS/footgun guards (not auth — Role-4 perimeter is bind + limits). All overridable by env;
  // a malformed value falls back to the default (NaN would silently disable the guard otherwise).
  const lim = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
  const LIMITS = {
    bodyBytes: lim(process.env.MA_MAX_BODY_BYTES, 1_048_576),
    // /mcp gets a LARGER body cap than /v1: a later-phase spawn_peer tool carries a big
    // system_prompt/config in its JSON-RPC params. Default 4 MiB, override MA_MCP_MAX_BODY_BYTES.
    mcpBodyBytes: lim(process.env.MA_MCP_MAX_BODY_BYTES, 4 * 1_048_576),
    // The /v1/skills upload POSTs carry a whole skill tree (SKILL.md + binary scripts/assets), so the 1 MiB
    // /v1 default 413s a real skill. Give them their own cap, defaulted to the materialize copy-bound
    // (MA_SKILL_MAX_BYTES) so "accepted at upload" ⇒ "materializable at spawn"; override MA_SKILLS_BODY_BYTES.
    skillsBodyBytes: lim(process.env.MA_SKILLS_BODY_BYTES, MA_SKILL_MAX_BYTES_DEFAULT),
    eventBatch: lim(process.env.MA_MAX_EVENT_BATCH, 256),
    maxSessions: lim(process.env.MA_MAX_SESSIONS, 1000),
    maxSse: lim(process.env.MA_MAX_SSE, 1000),
  };

  // S4 — the HTTP MCP face co-mounted at /mcp. It closes over the engine handles the tools need:
  // listSessions (P1) + the shared create paths (P2: createAgent/createEnvironment reuse mintAgent/
  // mintEnvironment; createSession is the extracted createSessionInternal engine fn) + serverCwd (the
  // spawn_peer default cwd). Those create fns are defined LATER in this scope (const); the ctx methods
  // are arrows invoked at REQUEST time, so they resolve the initialized bindings (never a TDZ hit).
  // listSessions applies the status filter + the tool's owner/tree `filter` + paging engine-side, mirroring
  // /v1/sessions paging. The optional `filter` (S5 P3-m2) runs AFTER the status filter and BEFORE the slice,
  // so the list_sessions tool's owner-filter covers the FULL status-filtered store set (not just the first
  // `limit` rows) — a caller's owned session past store-row 1000 stays listable.
  const mcpFace = buildMcpFace({
    listSessions: ({ status, limit, page, filter }) => {
      const all = store.listSessions({ limit: Number.MAX_SAFE_INTEGER });
      const filtered = status ? all.filter((s) => s.status === status) : all;
      const scoped = filter ? filtered.filter(filter) : filtered;
      const l = Number.isFinite(limit) && (limit as number) > 0 ? Math.min(limit as number, MAX_LIMIT) : 100;
      const pg = Number.isFinite(page) && (page as number) > 0 ? (page as number) : 0;
      return scoped.slice(pg * l, pg * l + l);
    },
    createAgent: (b) => mintAgent(b),
    createEnvironment: (b) => mintEnvironment(b),
    createSession: (b, sopts) => createSessionInternal(b, sopts),
    serverCwd: process.cwd(),
    // S5 B (§4.0) — gate spawn_peer's `backend:"bridge"` opt-in on an actually-injected rc-bridge engine
    // (absent → a clean denial, never a minted bridge env that would 400 for want of an engine).
    engineAvailable: !!opts.engine,
    // S5 P3 — the per-tree drive-scope oracle: a session's tree_id from its persisted ma:runtime (undefined
    // for a /v1 operator session with no tree, or an absent session). A worker caller may drive/observe a
    // target S ⟺ treeIdOf(S) === caller.treeId. Resolved at REQUEST time (reads the store live).
    treeIdOf: (sid) => { const s = store.getSession(sid); return s ? readRuntime(s).tree_id : undefined; },
    // Transparent-id (spec §3.1) — the authoritative runtime a presented callback sid resolves to. A superset
    // of treeIdOf: depth/tree_id from ma:runtime + status from the TOP-LEVEL SessionObj (archive forces
    // status="terminated"). callbackCapable = the session carries a tree_id (only a callback-capable spawn
    // persists one). Read live from the store at REQUEST time; resolveCaller uses it to classify the caller.
    runtimeOf: (sid) => {
      const s = store.getSession(sid);
      if (!s) return undefined;
      const rt = readRuntime(s);
      if (rt.tree_id === undefined) return undefined;
      return { depth: rt.depth ?? 0, tree_id: rt.tree_id, status: s.status, callbackCapable: true };
    },
    // P3 drive seams — invoked at REQUEST time so they resolve the buildServer-scope fns defined below
    // (sendTurnInternal/awaitIdleText are `const`s hoisted TDZ-safe by request timing, like createSession).
    sendTurn: (sessionId, events) => sendTurnInternal(sessionId, events),
    awaitIdle: (sessionId, sinceSeq, timeoutMs) => awaitIdleText(sessionId, sinceSeq, timeoutMs),
    maxSeq: (sessionId) => store.maxSeq(sessionId),
    tail: (sessionId, afterSeq, limit) => {
      const events = store.listEventsSince(sessionId, afterSeq, limit);
      const last_seq = events.length > 0 ? events[events.length - 1].seq : afterSeq;
      return { events, last_seq };
    },
    // P4 reap seam: archive an owned peer when its MCP connection disconnects/idles out. Routes to the
    // SAME terminateLive the /v1 archive + idle-reclaim use (frees the child + releases the quota slot +
    // drops ownership via mcpFace.onSessionTerminal). Invoked at REQUEST/close time so it resolves the
    // buildServer-scope terminateLive defined below (like createSession/sendTurn).
    archiveSession: (id) => { terminateLive(id); },
  });

  // A7 — the production audit-log consumer for the /mcp face. Every tool call fires observeToolCalls with
  // the RESOLVED, NON-SECRET caller identity (the token-derived Caller — the raw Bearer never rides here,
  // and the Caller type doesn't carry it). Emit ONE structured info line per call: a shared, authenticated,
  // multi-client, per-tree-drive /mcp face warrants an audit trail under the D2 posture (a compromised leaf
  // can drive its whole tree). Zero-cost at normal rates — a single log.info per tool call, and tool calls
  // are far rarer than the token-level events the model emits. The `reqId` correlates the audit line to
  // this request's `request` log line (the observer fires synchronously inside reqCtx.run). Default-ON;
  // MA_MCP_AUDIT=0 (or "false") opts out — read at CALL time (mirrors MA_HIBERNATE's decision-time gate) so
  // audit can be toggled without a rebuild. SECURITY: project ONLY the non-secret Caller fields — NEVER a
  // token (asserted by test/mcp-audit.test.ts).
  const mcpAuditEnabled = () => { const v = process.env.MA_MCP_AUDIT; return v !== "0" && v !== "false"; };
  mcpFace.observeToolCalls((caller, toolName, obs) => {
    if (!mcpAuditEnabled()) return;
    const c = caller?.kind === "worker"
      ? { kind: "worker", session: caller.sessionId, depth: caller.depth, tree: caller.treeId }
      : { kind: caller?.kind ?? "anonymous" };
    // `target` (the session the call named) + `outcome` (ok/denied/error) make otherwise byte-identical lines
    // forensically distinguishable (D2): a worker's successful sibling archive, a cross-tree DENIAL, and a root
    // archive are the SAME caller+tool but differ in target and/or outcome. Both are NON-secret — never a token.
    log.info("mcp.tool_call", { reqId: reqCtx.getStore()?.reqId, tool: toolName, caller: c, target: obs.sessionId, outcome: obs.outcome });
  });

  // Idle-session reclaim (P1-4): a cloud session idle beyond this window is terminated (child stopped,
  // live slot freed). Any activity — inbound event or agent output — resets it. 0 disables; default 30m.
  const idleMs = (() => { const n = Number(process.env.MA_IDLE_MS); return Number.isFinite(n) && n >= 0 ? n : 30 * 60 * 1000; })();
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const clearIdle = (id: string) => { const t = idleTimers.get(id); if (t) { clearTimeout(t); idleTimers.delete(id); } };
  // Terminate a live session cleanly: stop its child, drain SSE subscribers with a terminal event,
  // persist the terminal status, free the live slot + idle timer. Shared by archive (P1-8) + idle reclaim.
  // Hibernation-aware (S2 N5): a hibernated session is OUT of `live` — so archiving/TTL-sweeping one must
  // ALSO drain the carried Set from the `hibernated` map + emit the terminal + delete that entry, or the
  // teardown would be a partial no-op (store flips to terminated but the SSE stream hangs, the map leaks).
  const terminateLive = (id: string): SessionObj | undefined => {
    const l = live.get(id);
    const hib = hibernated.get(id); // hibernated sessions are out of `live`; their Set lives here
    const subscribers = l?.subscribers ?? hib?.subscribers; // whichever holds this session's SSE Set
    if (l && l.kind === "cloud") l.session.stop(); // stop() bypasses terminate(), so emit the terminal event ourselves
    if (l && l.kind === "codex") l.driver.stop(id); // detach the codex thread (local; remote lingers)
    // (a hibernated session's child is already stopped by hibernateLive — nothing to stop here)
    if (l || hib) {
      if (!terminatedSids.has(id)) { // unless makeSink already emitted the terminal (guard against double)
        terminatedSids.add(id);
        const term: MaEvent = { id: ids("sevt"), type: "session.status_terminated", processed_at: now() };
        const termSeq = emit(id, term); // archive + (redis) XADD + PUBLISH so cross-replica subscribers get it
        metrics.events_emitted++; // count it like makeSink does (archive/reclaim bypass makeSink)
        if (subscribers) for (const sub of subscribers) sub(term, termSeq); // drain local subscribers so streams close deterministically
      }
      live.delete(id);
      hibernated.delete(id); // clean the hibernated entry (N5) — no-op if it was a live session
      claudeIdBySession.delete(id); // free this session's claude id for reuse (collision guard)
      if (redisOn()) void unmarkLive(id);
    }
    clearIdle(id);
    // Terminal-release hook (S4 P2): free any mcp spawn-quota slot + ownership record for this session.
    // No-op for a non-mcp session (never in either seam). Covers archive / idle-reclaim / hibernate-TTL
    // sweep (all route through terminateLive); the sinkFor terminal branch covers session-emitted terminals.
    mcpFace.onSessionTerminal(id);
    const s0 = store.getSession(id);
    // Clear any stale hibernate marker on terminate (final-review M1): a session terminated FROM hibernation
    // (TTL sweep / archive / MA_HIBERNATE=0 reclaim) must not show `terminated` alongside a lingering
    // `ma:runtime.hibernated=true`. Only touch metadata when the flag is actually set — never add a spurious
    // `ma:runtime` to a session that never carried one (e.g. a bridge/codex session — wire-fidelity).
    const wasHibernated = s0 ? !!readRuntime(s0).hibernated : false;
    const s = wasHibernated ? markAwake(s0!) : s0;
    if (s && s.status !== "terminated") { s.status = "terminated"; s.archived_at = s.archived_at ?? now(); store.putSession(s); }
    else if (s && wasHibernated) { store.putSession(s); } // already terminated but had a stale hibernate flag → persist the cleared marker
    if (redisOn() && s) { // ma:sess mirror: reflect terminated (makeSink may already have; harmless overwrite)
      const kind = (store.getEnv(s.environment_id)?.config as { type?: string } | null)?.type === "bridge" ? "bridge" : "cloud";
      void writeSessRecord(id, sessRecord(s, kind));
    }
    return s;
  };
  // S2 hibernate is default-ON; MA_HIBERNATE=0 (or "false") opts out. `hibernateEnabled` is hoisted
  // above the reconcile call (so boot reconciliation is hibernation-aware); this is its consumer.
  // Hibernate a LIVE cloud session: a DISTINCT, quiet teardown (NOT a terminateLive branch — that would
  // emit session.status_terminated (closing every SSE stream), add to terminatedSids, and flip store
  // status=terminated (→ POST-events 409), all of which defeat reawaken). Shares ONLY: stop the child,
  // clearIdle, unmarkLive (redis), writeSessRecord(idle). Moves the subscribers Set into `hibernated`,
  // deletes the `live` entry (so live.get(id) is undefined → reawaken guard fires, live.size stays
  // child-only), and persists ma:runtime.hibernated=true + hibernated_at — wire status STAYS "idle".
  const hibernateLive = (id: string): void => {
    const l = live.get(id);
    if (!l || l.kind !== "cloud") return; // only a live cloud session hibernates (kind-gate — M2)
    const obj = store.getSession(id);
    const claudeSessionId = obj ? readRuntime(obj).claude_session_id : undefined;
    if (!obj || !claudeSessionId) { terminateLive(id); return; } // not resumable → terminate honestly (A3f)
    l.session.stop(); // kills the child; stop() sets stopped=true first so watchExit suppresses the terminal
    hibernated.set(id, { subscribers: l.subscribers, claudeSessionId, hibernatedAt: now() }); // carry the SSE Set
    live.delete(id);
    claudeIdBySession.delete(id); // unheld while hibernated (like terminate); reawaken re-registers via spawnCloudWorker
    clearIdle(id);
    if (redisOn()) void unmarkLive(id); // a hibernated session isn't live — sibling replicas stop relaying (M5)
    const hibObj = markHibernated(obj, now()); // persist the resumability marker (status stays "idle")
    store.putSession(hibObj);
    if (redisOn()) void writeSessRecord(id, sessRecord(hibObj, "cloud")); // ma:sess mirror (still idle)
  };
  const reclaimIdle = (id: string) => {
    const l = live.get(id);
    const obj = store.getSession(id);
    const resumable = l?.kind === "cloud" && !!(obj && readRuntime(obj).claude_session_id); // cloud + a claude id to --resume
    if (hibernateEnabled() && resumable) {
      log.info("session.idle_hibernate", { sessionId: id, idle_ms: idleMs });
      hibernateLive(id);
    } else {
      log.info("session.idle_reclaim", { sessionId: id, idle_ms: idleMs });
      terminateLive(id); // MA_HIBERNATE=0, or a non-resumable/codex/bridge session → terminate (kind-gate — M2)
    }
  };
  const armIdle = (id: string) => {
    const k = live.get(id)?.kind;
    if (idleMs <= 0 || (k !== "cloud" && k !== "codex")) return; // only cloud/codex hold an executor resource
    clearIdle(id);
    const t = setTimeout(() => reclaimIdle(id), idleMs);
    (t as { unref?: () => void }).unref?.(); // an idle session must not keep the process alive
    idleTimers.set(id, t);
  };

  // S2 #4 — hibernation TTL sweep. A hibernated session lingers cheaply (no child), but its persisted
  // transcript is not free forever. A periodic sweep terminates-FOR-REAL (via the hibernation-aware
  // terminateLive) any session hibernated longer than MA_HIBERNATE_TTL_MS, and removes ONLY the
  // ma-derived `<root>/worker-config/<claude_session_id>` transcript dir — NEVER an operator-supplied
  // cfg.config_dir (which never equals the ma-derived path) and NEVER ~/.claude (inherit mode persists
  // config_dir=null → skipped). It scans the STORE (not just the in-memory `hibernated` map), so a
  // reconcile-hibernated session that survived a restart (persisted hibernated_at, no map entry) is
  // swept too. hibernated_at is the TTL clock (Task 3 sets it on hibernate; reconcile preserves it).
  const maWorkerRoot = opts.dataDir ?? join(process.cwd(), ".ma-worker-config"); // mirror resolveWorkerConfigDir
  const maDerivedConfigDir = (claudeSessionId: string) => join(maWorkerRoot, "worker-config", claudeSessionId);
  const hibernateTtlMs = () => { const n = Number(process.env.MA_HIBERNATE_TTL_MS); return Number.isFinite(n) && n > 0 ? n : 24 * 60 * 60 * 1000; };
  const hibernateSweepMs = () => { const n = Number(process.env.MA_HIBERNATE_SWEEP_MS); return Number.isFinite(n) && n > 0 ? n : 5 * 60 * 1000; };
  const sweepHibernated = (): void => {
    const ttl = hibernateTtlMs();
    const nowMs = Date.now();
    for (const s of store.listSessions({ limit: Number.MAX_SAFE_INTEGER })) {
      if (s.status === "terminated") continue;
      const rt = readRuntime(s);
      if (!rt.hibernated || !rt.hibernated_at) continue; // only hibernated sessions are TTL-swept
      const hibAt = Date.parse(rt.hibernated_at);
      if (!Number.isFinite(hibAt) || nowMs - hibAt < ttl) continue; // still within TTL (or unparseable → leave)
      log.info("session.hibernate_ttl_sweep", { sessionId: s.id, hibernated_at: rt.hibernated_at, ttl_ms: ttl });
      const hadInMemory = live.has(s.id) || hibernated.has(s.id);
      terminateLive(s.id); // terminate FOR REAL (hibernation-aware: drains a carried Set if in the map)
      // Observability parity (Task-4 review 4b): terminateLive only emits session.status_terminated when the
      // session had an in-memory live/hibernated entry (it drains that entry's subscribers). A CROSS-RESTART
      // reconcile-hibernated session has NEITHER (fresh process), so the durable event log would never get a
      // terminal — yet the store flips to terminated (POST → 409). A client polling GET /events would never
      // see closure. Mirror reconcileOnBoot (which appends the terminal for observability): emit it here once
      // for that no-in-memory case (guarded by terminatedSids; emit also covers the redis XADD for relays).
      if (!hadInMemory && !terminatedSids.has(s.id)) {
        terminatedSids.add(s.id);
        emit(s.id, { id: ids("sevt"), type: "session.status_terminated", processed_at: now() });
        metrics.events_emitted++;
      }
      // Remove ONLY the ma-minted transcript dir. Guard: rm iff the persisted config_dir equals the
      // path resolveWorkerConfigDir would have minted — an operator dir differs, inherit is null → both skip.
      if (rt.config_dir && rt.claude_session_id && rt.config_dir === maDerivedConfigDir(rt.claude_session_id)) {
        try { rmSync(rt.config_dir, { recursive: true, force: true }); } catch { /* already gone / racing — ignore */ }
      }
    }
  };
  // Start the periodic sweep only when hibernate is enabled (otherwise nothing ever hibernates). Unref'd
  // so it never holds the process alive; cleared on shutdown. Cadence MA_HIBERNATE_SWEEP_MS (default 5m).
  const sweepTimer = hibernateEnabled()
    ? setInterval(() => { try { sweepHibernated(); } catch (err) { log.error("hibernate.sweep_error", { err: String(err) }); } }, hibernateSweepMs())
    : undefined;
  (sweepTimer as { unref?: () => void } | undefined)?.unref?.();

  // C2: observe shared codex-connection death. The app-server can die under all
  // live codex sessions at once; nothing else notices (reconcile only helps on
  // RESTART, not live death). On death, terminate every live codex session
  // (closes SSE, persists terminal) and close the connection. Then, if an
  // injected `codexConnect` factory is present, AUTO-RESTART: respawn a fresh
  // app-server connection and swap it in so the codex backend is available again
  // for NEW sessions (dead sessions can't resume — codex threadId isn't persisted
  // in the MA SessionObj). Without a factory, stay terminate-only (v1 posture):
  // null the holder so a later create fails fast with the injected-connection
  // guard instead of hitting a closed connection. Re-armed on the fresh client.
  let codexConn = opts.codexConnection ?? null;
  const codexConfigured = !!opts.codexConnection; // was a codex backend ever wired? (distinguishes 400 vs 503)
  let codexShutdown = false;
  let codexRespawns = 0; // monotonic respawn counter (circuit breaker for a crash-looping app-server)
  let codexRespawnEpoch = 0; // supersedes an in-flight respawn if a newer death/shutdown occurs mid-await
  const CODEX_MAX_RESPAWNS = 5; // after this many deaths, stop respawning and require an MA restart
  const CODEX_RESPAWN_BACKOFF_MS = 1_000; // grows linearly with attempt (1s, 2s, …)
  const armCodexDeathWatch = (conn: typeof codexConn) => {
    if (!conn?.client?.exitPromise) return;
    void conn.client.exitPromise.then(() => onCodexDeath(conn));
  };
  const onCodexDeath = async (dead: typeof codexConn) => {
    // stale: already shut down, or a newer connection is live (post-respawn).
    if (codexShutdown || codexConn !== dead) return;
    log.warn("codex connection died; terminating live codex sessions");
    const codexSids = [...live.entries()].filter(([, l]) => l.kind === "codex").map(([sid]) => sid);
    for (const sid of codexSids) terminateLive(sid);
    if (dead?.close) void dead.close().catch(() => {});
    // Null the holder SYNCHRONOUSLY, before any await — so a dispatch whose
    // openThread was in flight when this death fired (and is thus missed by the
    // sweep above, not yet in `live`) sees `codexConn !== conn` on its post-await
    // re-check and 503s instead of registering a zombie session on the dead conn.
    // A successful respawn sets it to the fresh conn below; until then it is null
    // (new sessions 503 during the restart window). `respawnEpoch` supersedes an
    // in-flight respawn if a newer death/shutdown occurs mid-await.
    codexConn = null;
    if (!opts.codexConnect || codexShutdown) return; // terminate-only posture
    // Circuit breaker: a crash-looping app-server must not spin an unbounded
    // respawn loop hammering `codex app-server` spawns. Cap total respawns; on
    // exhaustion, leave the holder null (new sessions 503) and require an MA restart.
    if (codexRespawns >= CODEX_MAX_RESPAWNS) {
      log.error("codex connection respawn budget exhausted; backend unavailable until MA restart", { respawns: codexRespawns });
      return;
    }
    const epoch = ++codexRespawnEpoch;
    // Linear backoff before respawning (unref'd so it can't hold the process up).
    if (codexRespawns > 0) {
      await new Promise<void>((r) => { const t = setTimeout(r, CODEX_RESPAWN_BACKOFF_MS * codexRespawns); (t as { unref?: () => void }).unref?.(); });
      if (codexShutdown || epoch !== codexRespawnEpoch) return; // shutdown/newer death raced the backoff
    }
    codexRespawns++;
    try {
      const fresh = await opts.codexConnect();
      // shutdown or a newer respawn attempt superseded this one mid-await → discard.
      if (codexShutdown || epoch !== codexRespawnEpoch) { void fresh.close?.().catch(() => {}); return; }
      codexConn = fresh;
      log.info("codex connection respawned after death", { respawns: codexRespawns });
      armCodexDeathWatch(fresh);
    } catch (err) {
      // respawn failed → holder stays null (backend unavailable until MA restart / next death)
      log.error("codex connection respawn failed; backend unavailable", { err: String(err), respawns: codexRespawns });
    }
  };
  armCodexDeathWatch(codexConn);

  // Resolve the persistent CLAUDE_CONFIG_DIR for a cloud worker (#4 — the persistent-dir rule that gates
  // S2 reawaken). inherit → undefined (worker uses the server's ~/.claude, inherently persistent).
  // isolated/allowlist → the operator-supplied cfg.config_dir if set, else a STABLE per-session dir keyed
  // by the claude session id under the store dataDir (never os.tmpdir() for a resumable session; a
  // :memory: store with no dataDir falls back to a cwd-anchored root, still stable — never the OS scratch
  // dir the OS may sweep). Created if absent. Resolved at CREATE so ma:runtime persists the value for
  // reawaken to read back (recomputing would drift when process.env changes across a restart).
  const resolveWorkerConfigDir = (mode: WorkerConfigMode, cfg: EnvConfig, claudeSessionId: string): string | undefined => {
    if (mode === "inherit") return undefined;
    const dir = cfg.config_dir ?? join(opts.dataDir ?? join(process.cwd(), ".ma-worker-config"), "worker-config", claudeSessionId);
    try { mkdirSync(dir, { recursive: true }); } catch { /* best-effort; spawn still proceeds */ }
    return dir;
  };

  // Spec A / ADR-040 + skills-for-bridge — the SHARED skills-materialization seam, called by BOTH the cloud
  // spawn (spawnCloudWorker) AND the shared-fs bridge branch, so cloud/bridge skills logic can NEVER drift (a
  // copy-paste would). Materialize the agent's declared `skills` into <configDir>/skills/<directory>/: parse the
  // refs → the live-peer-aware `sharedByLivePeer` manifest-sweep guard → the SYNCHRONOUS materializeSkills write
  // → surface every skip AND the malformed refs.invalid on the durable event log via a `session.notice`
  // (notice="skill"). Load-bearingly SYNCHRONOUS + AWAIT-FREE: both callers invoke this BEFORE session.start()/
  // enqueueWork (the double-spawn guard), and the `live`-map read must not straddle an await (else the "is this
  // dir shared?" answer goes stale — TOCTOU). Materializes into ANY dedicated configDir (the ma-derived per-
  // session dir OR an operator-supplied one, kept leak-free by an ma-managed manifest inside materializeSkills);
  // inherit (configDir undefined) writes nothing (materializeSkills emits the single honest not-materialized
  // note). Skills notes are INFORMATIONAL (the session LIVES) → a ma-specific session.notice, NEVER a
  // session.error. Empty `skills` → no writes, no note → byte-equivalent (materializeSkills's declared===0
  // early-return). Nothing is faked or swallowed (never-swallow-errors).
  const materializeSessionSkills = (p: { id: string; configDir: string | undefined; agentSnapshot: SessionAgentSnapshot }): void => {
    const { id, configDir, agentSnapshot } = p;
    const skillRefs = parseSkillRefs(agentSnapshot.skills);
    const skillNote = (reason: string, detail?: object) => {
      emit(id, { ...sessionNotice("skill", detail ? { reason, detail } : { reason }), id: ids("sevt"), processed_at: now() });
    };
    // Live-peer-aware manifest sweep (W3 safety). When THIS dir is SHARED (an operator config_dir can be reused
    // by concurrent sessions), materializeSkills must NOT sweep prior ma dirs — a concurrent live peer may be
    // loading one whose name we can't reliably re-derive (its custom `"latest"` ref may have drifted to a new
    // <directory> after it materialized the old one). Pass a COARSE `sharedByLivePeer` flag, NOT a re-resolved
    // name set: does ANY other live session point at THIS SAME configDir? config_dir is canonicalized (realpath
    // if it exists, else resolve) so a trailing slash / `.` / symlink can't miss a shared peer. `live` is small;
    // the ma-derived per-session dir is never shared → false → normal leak-free sweep. This scan + the
    // materializeSkills call MUST stay AWAIT-FREE (the double-spawn guard — see the header).
    const customResolver = makeCustomResolver(store.skills);
    let sharedByLivePeer = false;
    if (configDir != null) {
      const thisDir = canonicalizeDir(configDir);
      for (const otherId of live.keys()) {
        if (otherId === id) continue; // ourselves doesn't count as a sharing peer
        const other = store.getSession(otherId);
        const otherDir = other ? (readRuntime(other).config_dir ?? undefined) : undefined;
        if (otherDir != null && canonicalizeDir(otherDir) === thisDir) { sharedByLivePeer = true; break; }
      }
    }
    materializeSkills({
      configDir,
      refs: skillRefs,
      resolveAnthropic,
      // Task 2.3 — the store-backed custom resolver: a `{type:"custom",skill_id,version?}` ref materializes the
      // resolved version's stored tree into <configDir>/skills/<directory>/ (same dedicated-dir + guard regime
      // as anthropic). A store miss (unknown skill/version/null latest) → skill-unresolved honest-defer.
      resolveCustom: customResolver,
      sharedByLivePeer,
      onNote: skillNote,
    });
    // refs.invalid is deliberately NOT handled by the writer (it focuses on resolvable refs) — surface the
    // malformed entries here so nothing off the wire is dropped silently (never-swallow-errors).
    if (skillRefs.invalid.length > 0) skillNote("skill-invalid-ref", { count: skillRefs.invalid.length });
  };

  // Spawn a cloud worker: assemble the FULL native config (gated by the worker restriction `mode`), build
  // the argv (buildClaudeArgv with resume:false=create/--session-id or true=reawaken/--resume ALONE),
  // spawn the claude child, register it live (binding onEvent to a sink over the PASSED-IN subscribers Set
  // → SSE continuity; NEVER a fresh Set), track the collision id, and arm idle-reclaim. Extracted from the
  // create handler so S2 reawaken (Task 3) reuses the identical spawn; the create path (resume:false) is
  // BYTE-EQUIVALENT to the pre-extraction inline block. Faces of the resolved config (see S3 Phase 3):
  //  - mcp_servers → a native --mcp-config file (per-session temp file the Session unlinks on teardown).
  //  - model (ALWAYS), system → --append-system-prompt (PINNED by the billed M1 probe), env.config
  //    permission_mode/add_dirs, and --disallowedTools (any mode).
  //  - allowlist mode ONLY: --strict-mcp-config + an explicit --allowedTools (enabled built-ins PLUS the
  //    custom-tool names mcp__acp-custom__<name> so custom tools survive the allowlist, A4c). inherit/
  //    isolated NEVER emit those two (the N1/A5 strip-nothing invariant).
  const spawnCloudWorker = (args: {
    id: string;                       // MA session id
    claudeSessionId: string;          // resolved per-session claude session-id (create) / id to --resume (reawaken)
    agentSnapshot: SessionAgentSnapshot;
    cfg: EnvConfig;                   // narrowed env.config (cwd/permission_mode/add_dirs/config_dir/type)
    mode: WorkerConfigMode;           // resolved by the caller (create: from env; reawaken: from ma:runtime)
    configDir: string | undefined;    // resolved by the caller (persistent dir, or undefined for inherit)
    customTools?: CustomToolDecl[];
    obj: SessionObj;                  // for the ma:sess record
    subscribers: Set<(e: MaEvent, seq: number) => void>; // REUSE this Set (SSE continuity) — never mint fresh
    makeSink: () => (e: MaEvent) => void;                // the caller builds makeSink closing over `subscribers`
    resume: boolean;                  // false = create (--session-id), true = reawaken (--resume)
    captureStderr?: boolean;          // S2 A3f: only the reawaken spawn pipes stderr (to match a --resume miss)
    onResumeMiss?: () => void;        // S2 A3f: reawaken passes the fresh-fallback hook (see reawaken)
    spawnDepth?: number;              // the peer's own derived depth (persisted in ma:runtime; no longer a child env)
    // S5 P2 — callback capability (F3, atomic). callbackCapable gates the `ma-peers` --mcp-config merge, the
    // allowlist `mcp__ma-peers__*` grant, the identity system-prompt line, AND the credential env below.
    callbackCapable?: boolean;
    maPeerSession?: string;           // transparent-id: the worker's OWN ma id → MA_MCP_SESSION (non-secret, was workerToken)
    parent?: string;                  // S5 P2: the spawning caller's id or the `operator` marker → MA_PARENT_SESSION_ID
  }): void => {
    const { id, claudeSessionId, agentSnapshot, cfg, mode, configDir, customTools, obj, subscribers, makeSink, resume } = args;
    // Spec A / ADR-040 — materialize the agent's declared `skills` into <configDir>/skills/<directory>/,
    // SYNCHRONOUSLY, at the TOP of the spawn (this whole region runs to session.start() BEFORE any await — the
    // double-spawn guard — so materializeSkills is mkdirSync/cpSync only, never async). This single seam covers
    // ALL THREE spawn sites (create, --resume reawaken, A3f fresh-fallback), so a reawaken that finds
    // `<configDir>/skills/` purged re-creates it idempotently (SK2). Extracted into the shared
    // `materializeSessionSkills` helper (buildServer scope) so the bridge branch reuses the IDENTICAL logic —
    // see its header for the full contract (dedicated-dir materialize, live-peer share-gate, honest notes,
    // refs.invalid surfacing, empty-skills byte-equivalence). BYTE-EQUIVALENT to the prior inline block.
    materializeSessionSkills({ id, configDir, agentSnapshot });
    const mcpDir = opts.dataDir ?? tmpdir();
    const built = buildMcpConfig(agentSnapshot.mcp_servers, args.callbackCapable);
    const mcpConfigPath = built ? built.toFile(mcpDir) : undefined;
    const toolFlags = resolveToolFlags(agentSnapshot.tools);
    // allowlist-only tool narrowing: enabled built-ins + custom-tool names survive; empty → omit. S5 P2: a
    // callback-capable peer ALSO gets `mcp__ma-peers__*` (parallel to the acp-custom survival) — else the
    // `ma-peers` server loads but its tools are disallowed and the A7m /mcp-only fallback breaks.
    const allowedTools = mode === "allowlist"
      ? [
          ...(toolFlags.allowedTools ?? []),
          ...((customTools ?? []).map((t: CustomToolDecl) => `mcp__acp-custom__${t.name}`)),
          ...(args.callbackCapable ? ["mcp__ma-peers__*"] : []),
        ]
      : undefined;
    // S5 P2 (#8) — the factual identity system-prompt line, CONCATENATED onto the agent's own prompt (a
    // single --append-system-prompt; no flag-arity change). Emitted ONLY for a callback-capable peer, even
    // when the agent declared no system prompt. Factual only — no fabricated relationships.
    const identityLine = args.callbackCapable
      ? `[managed-agents identity] You are managed-agents session ${id}. Your parent is ${args.parent ?? "operator"}. You can call the mcp__ma-peers__* tools to drive your peer tree and spawn sub-peers (bounded by depth and quota); you are a member of this project's intercom mesh.`
      : undefined;
    const systemText = agentSnapshot.system != null
      ? (identityLine ? `${agentSnapshot.system}\n\n${identityLine}` : agentSnapshot.system)
      : identityLine; // null agent prompt + callback-capable → the identity line alone; else undefined
    // --model is REQUIRED (always emitted). config is always defined (at minimum { model }).
    const config: ClaudeConfig = {
      model: agentSnapshot.model.id,
      ...(systemText != null ? { systemPrompt: { flag: "--append-system-prompt" as const, text: systemText } } : {}),
      ...(cfg.permission_mode ? { permissionMode: cfg.permission_mode } : {}),
      ...(cfg.add_dirs ? { addDirs: cfg.add_dirs } : {}),
      ...(mcpConfigPath !== undefined ? { mcpConfigPath } : {}),
      ...(toolFlags.disallowedTools ? { disallowedTools: toolFlags.disallowedTools } : {}),
      // allowlist mode ONLY (N1/A5): --strict-mcp-config + --allowedTools. Never in inherit/isolated.
      ...(mode === "allowlist" ? { strictMcpConfig: true, ...(allowedTools && allowedTools.length > 0 ? { allowedTools } : {}) } : {}),
    };
    // Inject the resolved claude session-id into the argv and spawn the child in the env-configured cwd.
    // resume:false → --session-id (create); resume:true → --resume ALONE (reawaken). spawn_mode is
    // persisted (ma:runtime) but NOT emitted as a CLI flag — `--spawn` is unverified for a plain
    // `claude --print` worker, so emitting it is deferred (ADR-035), not guessed.
    const argv = buildClaudeArgv(opts.claudeArgv, { sessionId: claudeSessionId, resume, config });
    const onTeardown = mcpConfigPath !== undefined
      ? () => { try { unlinkSync(mcpConfigPath); } catch { /* already gone — no double-unlink crash */ } }
      : undefined;
    const session = new Session({ id, argv, cwd: cfg.cwd, idGen: ids, now, onEvent: makeSink(), customTools, identity: { sessionId: claudeSessionId, environmentType: cfg.type ?? "cloud" }, configDir, onTeardown, captureStderr: args.captureStderr, onResumeMiss: args.onResumeMiss, spawnDepth: args.spawnDepth, callbackCapable: args.callbackCapable, maPeerSession: args.maPeerSession, mcpUrl: args.callbackCapable ? mcpBaseUrl : undefined, parent: args.parent });
    session.start();
    live.set(id, { kind: "cloud", session, subscribers });
    claudeIdBySession.set(id, claudeSessionId); // track the live claude id for the collision guard
    if (redisOn()) { void markLive(id); void writeSessRecord(id, sessRecord(obj, "cloud")); } // owner marks live (relay gate) + ma:sess mirror
    armIdle(id); // start the idle-reclaim clock for this cloud session (P1-4)
  };

  // One event sink for a session: persist, advance status, fan out to SSE subscribers. Factored out of
  // the create handler so BOTH create and S2 reawaken bind their session's onEvent to the identical sink
  // over the SAME captured `subscribers` Set (SSE continuity). Captures the per-session id/Set/obj/kind;
  // everything else is buildServer scope. Behaviour is byte-equivalent to the pre-extraction inline closure.
  const sinkFor = (id: string, subscribers: Set<(e: MaEvent, seq: number) => void>, obj: SessionObj, kind: string) => (e: MaEvent) => {
    const terminal = e.type === "session.status_terminated";
    if (terminal && terminatedSids.has(id)) return; // duplicate terminal (raced terminateLive) — drop
    if (terminal) terminatedSids.add(id);
    const seq = emit(id, e); // archive (assigns seq) + (redis) XADD Stream + PUBLISH wake
    metrics.events_emitted++;
    // Persist status transitions to the durable catalog too (not just the event log), so a
    // restart's reconciliation sees the real last-known status — a cleanly-terminated session
    // reloads as terminated (reconcile skips it, no duplicate terminal event) rather than as its
    // stale create-time "idle". `obj` is the cached reference, so putSession is a cheap upsert.
    if (e.type === "session.status_running") { obj.status = "running"; store.putSession(obj); }
    // A requires_action is a status_idle sub-state (the session is blocked, not running); the
    // catalog status stays "idle" — the distinction lives in the event's stop_reason.
    if (e.type === "session.status_idle") { obj.status = "idle"; store.putSession(obj); }
    if (terminal) { obj.status = "terminated"; store.putSession(obj); live.delete(id); claudeIdBySession.delete(id); if (redisOn()) void unmarkLive(id); mcpFace.onSessionTerminal(id); }
    if (redisOn()) void writeSessRecord(id, sessRecord(obj, kind)); // ma:sess mirror (additive, observability)
    // Deliver locally when: no-redis (in-proc fanout is the delivery), OR terminal (the captured
    // `subscribers` Set survives live.delete, so this closes local streams immediately without
    // waiting on the pump — which can't reach a just-deleted live entry). Redis non-terminal events
    // are delivered by the pump (produce→XADD→wake→pump→local Set), incl. same-replica.
    if (terminal || !redisOn()) for (const s of subscribers) s(e, seq);
    if (terminal) clearIdle(id); else armIdle(id); // idle-reclaim: any event resets, terminal clears
  };

  // Lazy reawaken (S2 #2): re-spawn a hibernated (or reconcile-resumable) cloud session via `claude
  // --resume`, SYNCHRONOUSLY at the POST-events `!l` guard (before any await → two concurrent inbounds
  // can't double-spawn). Uses the PERSISTED config_dir+mode (readRuntime — NOT resolveWorker* which
  // re-read process.env and drift), reuses the carried subscribers Set (from the `hibernated` map, or a
  // fresh Set for the cross-restart reconcile path — see the guard note below), clears the hibernate flag
  // (markAwake), and re-checks the live cap (child-bearing count) → 503 honestly rather than over-fork.
  // Returns the fresh Live entry, or a 503 Response at the cap. The caller falls through to deliver.
  const reawaken = (id: string, obj: SessionObj, hib: { subscribers: Set<(e: MaEvent, seq: number) => void>; claudeSessionId: string } | undefined): Live | Response => {
    if (live.size >= LIMITS.maxSessions) return ERR(503, "overloaded_error", `live session limit (${LIMITS.maxSessions}) reached`);
    const rt = readRuntime(obj);
    const claudeSessionId = (hib?.claudeSessionId ?? rt.claude_session_id)!; // guarded by the caller (hibernated or resumable)
    const env = store.getEnv(obj.environment_id);
    const cfg = (env?.config ?? {}) as EnvConfig;
    const mode = (rt.mode as WorkerConfigMode) || "inherit"; // PERSISTED at create (never recompute from env)
    const configDir = rt.config_dir ?? undefined; // PERSISTED resolved dir (null in inherit → undefined)
    const subscribers = hib?.subscribers ?? new Set<(e: MaEvent, seq: number) => void>(); // reuse the carried Set (SSE continuity)
    const awake = markAwake(obj); // clear the hibernate marker; the re-spawned sink persists from this obj
    // S5 P2 (F5/F6) — callback-capable reawaken. A callback-capable peer persisted the {parent, depth,
    // tree_id} tuple (tree_id present ⟺ callback-capable). Transparent-id: the callback credential is the
    // session's OWN ma id — inherently STABLE across a reawaken (no re-mint). BOTH reawaken spawn sites (the
    // --resume spawn AND the A3f fresh-fallback) re-thread the SAME id + depth/parent + re-write the `ma-peers`
    // config (callbackCapable:true → the buildMcpConfig merge + the env).
    const reawakenCallbackCapable = rt.tree_id != null;
    const cbFields = () => reawakenCallbackCapable
      ? {
          callbackCapable: true,
          maPeerSession: id, // stable across reawaken — it IS the session id (no re-mint)
          parent: rt.parent ?? "operator",
          spawnDepth: rt.depth, // the peer's own depth (persisted in ma:runtime)
        }
      : {};
    // A3f (#4b) fresh-fallback: if the `--resume` child dies with the "No conversation found" signature
    // (the transcript was purged/lost), we must NOT silently pretend continuity. Re-spawn FRESH under
    // the SAME MA + claude session id (resume:false → `--session-id <same id>`, a NEW transcript) reusing
    // the SAME subscribers Set, and emit an observable session.reawaken_fresh so a client sees continuity
    // was lost. Fired from the resume child's watchExit (captureStderr path). Any OTHER nonzero exit →
    // normal session.error. NOTE: the inbound that triggered this reawaken was delivered to the (now dead)
    // resume child and is NOT replayed to the fresh worker — the reawaken_fresh signal tells the client to
    // resend (a rare purged-transcript edge; honest over a silent partial continuity).
    const onResumeMiss = () => {
      const dead = live.get(id); // the dead --resume Session — stop() fires its teardown (unlink mcp temp)
      if (dead?.kind === "cloud") { try { dead.session.stop(); } catch { /* best-effort */ } }
      log.warn("session.reawaken_fresh", { sessionId: id, claude_session_id: claudeSessionId });
      const ev: MaEvent = { id: ids("sevt"), type: "session.reawaken_fresh", processed_at: now() };
      const seq = emit(id, ev); // archive + (redis) XADD + PUBLISH so subscribers observe the lost continuity
      metrics.events_emitted++;
      if (!redisOn()) for (const sub of subscribers) sub(ev, seq); // redis: the pump delivers (incl. cross-replica)
      spawnCloudWorker({
        id, claudeSessionId, agentSnapshot: awake.agent, cfg, mode, configDir,
        customTools: opts.customTools, obj: awake, subscribers,
        makeSink: () => sinkFor(id, subscribers, awake, "cloud"), resume: false, // FRESH: --session-id <same id>
        ...cbFields(), // S5 P2: re-mint + re-inject on the fresh-fallback path too (else ${VAR} dangles)
      });
    };
    spawnCloudWorker({
      id, claudeSessionId, agentSnapshot: awake.agent, cfg, mode, configDir,
      customTools: opts.customTools, obj: awake, subscribers,
      makeSink: () => sinkFor(id, subscribers, awake, "cloud"), resume: true, // --resume <claude_session_id>
      captureStderr: true, onResumeMiss, // A3f: pipe stderr so a resume-miss is caught + handled fresh
      ...cbFields(), // S5 P2: re-mint a fresh token + re-inject token/depth/parent + re-write the ma-peers config
    });
    store.putSession(awake);
    hibernated.delete(id);
    log.info("session.reawaken", { sessionId: id, resume: claudeSessionId });
    return live.get(id)!; // spawnCloudWorker set it
  };

  // Mint + persist an agent from a request body (the shared POST /v1/agents store path). Reused by the
  // MCP `create_agent`/`spawn_peer` tools so the store write is NOT duplicated. Normalizes `model` (bare
  // string OR { id, speed }) to the SDK's object shape; a tool that omits `model` gets DEFAULT_AGENT_MODEL
  // (permissive default — a self-serving peer shouldn't have to name a model). The /v1 route keeps its own
  // 400 name/model validation BEFORE calling this (the HTTP contract is unchanged).
  const DEFAULT_AGENT_MODEL = "claude-opus-4-8";
  const mintAgent = (b: any): AgentObj => {
    const rawModel = b?.model ?? DEFAULT_AGENT_MODEL;
    const model = typeof rawModel === "string"
      ? { id: rawModel, speed: "standard" as const }
      : { id: rawModel.id, speed: rawModel.speed ?? "standard" };
    // Max-20 skills fidelity (spec A §5 SK8). Enforced HERE — the SHARED mint path — so BOTH the /v1/agents
    // route AND the MCP create_agent/spawn_peer tools reject uniformly (a route-only check would let an MCP
    // peer declaring 25 skills bypass it — review J2). Throw a typed ApiError the /v1 route maps to ERR(400)
    // and the MCP tool's try/catch surfaces as tool-error text. Only counts a real array (a non-array `skills`
    // has no length to bound; it falls through to the `?? []` default below).
    const skills = b?.skills ?? [];
    if (Array.isArray(skills) && skills.length > MAX_SKILLS) {
      throw new ApiError(400, "invalid_request_error", `skills exceeds the maximum of ${MAX_SKILLS} (got ${skills.length})`);
    }
    const obj: AgentObj = {
      type: "agent",
      id: ids("agent"),
      name: b?.name ?? "agent",
      model,
      version: 1,
      description: b?.description ?? null,
      system: b?.system ?? null,
      tools: b?.tools ?? [],
      skills,
      mcp_servers: b?.mcp_servers ?? [],
      metadata: b?.metadata ?? {},
      multiagent: b?.multiagent ?? null,
      created_at: now(),
      updated_at: now(),
      archived_at: null,
    };
    store.putAgent(obj);
    return obj;
  };

  // Mint + persist an environment from a request body (the shared POST /v1/environments store path).
  // Reused by the MCP `create_environment`/`spawn_peer` tools. No required fields (the /v1 route has
  // none either) — an absent `config` defaults to a cloud env (byte-equivalent to the inline default).
  const mintEnvironment = (b: any): EnvObj => {
    const obj: EnvObj = {
      type: "environment",
      id: ids("env"),
      name: b?.name ?? "environment",
      config: b?.config ?? { type: "cloud", networking: { type: "unrestricted" }, packages: {} },
      description: b?.description ?? "",
      metadata: b?.metadata ?? {},
      created_at: now(),
      updated_at: now(),
      archived_at: null,
    };
    store.putEnv(obj);
    return obj;
  };

  // createSessionInternal (F6) — the shared session-create ENGINE, extracted verbatim from the POST
  // /v1/sessions inline block so BOTH `/v1/sessions` and the MCP `spawn_peer` tool drive one code path.
  // Behaviour-preserving (NOT a byte copy): the ≥9 inline `Response` return points become discriminated
  // `{ ok:false, status, type, message }` results; the success becomes `{ ok:true, session }`. `/v1`
  // re-wraps them into the EXACT same HTTP envelopes it produced before. It reads the LIVE mutable
  // `codexConn` holder (a `let` reassigned on codex death/respawn) — NEVER a captured snapshot — because
  // it's defined in buildServer scope, so `const conn = codexConn` re-reads the current binding each call.
  const createSessionInternal = async (b: any, sopts?: { callbackCapable?: boolean; callerIdentity?: Caller }): Promise<CreateSessionResult> => {
    if (!b?.agent || !b?.environment_id) return { ok: false, status: 400, type: "invalid_request_error", message: "agent and environment_id are required" };
    // Cap concurrent live sessions (each cloud session spawns a real claude child) to bound fork/DoS.
    if (live.size >= LIMITS.maxSessions) return { ok: false, status: 503, type: "overloaded_error", message: `live session limit (${LIMITS.maxSessions}) reached` };
    // Referential integrity (ADR-013): a session must reference resources that actually exist.
    const env = store.getEnv(b.environment_id);
    if (!env) return { ok: false, status: 404, type: "not_found_error", message: "environment not found" };
    // The client sends `agent` as a bare id string OR `{ type, id, version }`. Resolve the id, look up
    // the created agent, and embed a SNAPSHOT built from it (the SDK's session.agent is a snapshot).
    const resolvedId: string = typeof b.agent === "string" ? b.agent : b.agent.id;
    const found = store.getAgent(resolvedId);
    if (!found) return { ok: false, status: 404, type: "not_found_error", message: "agent not found" };
    // S1 Phase 3: per-session runtime identity is CLOUD-ONLY. Read the env config once and resolve the
    // claude session-id (caller-supplied or minted) up front, so a duplicate is rejected BEFORE any side
    // effect (no id-counter bump, no persisted stub).
    const cfg = (env.config ?? {}) as EnvConfig;
    const isCloud = cfg.type !== "bridge" && cfg.type !== "codex";
    // S5 B (§4.1) — a CALLBACK-CAPABLE bridge peer (spawn_peer backend:"bridge" → trusted sopts.callbackCapable)
    // mints identity through THIS SAME chokepoint as cloud. A /v1 bridge create (no sopts) stays non-callback.
    // Do NOT flip `isCloud`: it drives THREE distinct concerns (§4.1). claude-child-only concerns (the
    // claudeIdBySession collision guard + the in-proc --resume reawaken) stay cloud-only below; identity +
    // config-dir EXTEND to `callbackCapableBridge`.
    const callbackCapableBridge = cfg.type === "bridge" && sopts?.callbackCapable === true;
    // S5 P3 (F1) — DEPTH AT THE CHOKEPOINT. Derive the peer's own depth from the TRUSTED `callerIdentity`
    // (supplied ONLY by the MCP tool handler via sopts; the /v1 route OMITS it → operator). A client-supplied
    // `b.spawn_depth` is STRIPPED/IGNORED entirely — an untrusted /v1 body can NEVER forge its depth. An
    // operator spawn roots a NEW tree at depth 0; a worker at depth D spawns a peer at depth D+1. The
    // MA_MCP_MAX_DEPTH ceiling is enforced HERE for BOTH /mcp spawn_peer and /v1 (a worker whose child would
    // exceed the max is rejected before any mint). Modeled via the pure depthCheck: incoming = the PARENT's
    // depth (the worker's own; an operator = -1 → childDepth 0), childDepth = the peer's own derived depth.
    const callerIdentity = sopts?.callerIdentity;
    const incomingDepth = callerIdentity?.kind === "worker" ? callerIdentity.depth : -1;
    const depthDecision = depthCheck(incomingDepth, resolveMaxDepth());
    if (!depthDecision.ok) return { ok: false, status: 429, type: "rate_limit_error", message: `max spawn depth ${depthDecision.max} exceeded (MA_MCP_MAX_DEPTH)` };
    const peerDepth = depthDecision.childDepth; // 0 for an operator-rooted peer; caller.depth+1 for a worker's
    let claudeSessionId: string | undefined;
    let workerMode: WorkerConfigMode | undefined;
    let workerConfigDir: string | undefined;
    if (isCloud) {
      claudeSessionId = (typeof b.claude_session_id === "string" && b.claude_session_id) || crypto.randomUUID();
      // Reject a claude_session_id already held by a LIVE session (a terminated session's id is reusable).
      for (const held of claudeIdBySession.values()) {
        if (held === claudeSessionId) return { ok: false, status: 409, type: "invalid_request_error", message: "claude_session_id already in use" };
      }
      // S2 #3: resolve the worker restriction mode + persistent CLAUDE_CONFIG_DIR NOW (before the obj), so
      // ma:runtime persists the RESOLVED values (reawaken reads them back rather than recomputing).
      workerMode = resolveWorkerConfigMode();
      workerConfigDir = resolveWorkerConfigDir(workerMode, cfg, claudeSessionId!);
    }
    // Both referential-integrity checks have passed; only now mint the session id.
    const id = ids("session");
    // S5 B (§4.1a) — a callback-capable bridge peer ALWAYS runs ISOLATED config-mode: a persistent per-session
    // CLAUDE_CONFIG_DIR (for intercom-mesh membership + no permissive-inherit wedge), NO allowlist flags (the
    // data-plane gate is handled by bypassPermissions, not an allowlist). Pinned UNCONDITIONALLY, IGNORING the
    // cloud-worker MA_WORKER_CONFIG_MODE knob (which governs in-proc cloud workers — an orthogonal concern), so
    // a default deployment's `spawn_peer {backend:"bridge"}` just works without flipping a global switch that
    // would also change cloud behaviour. An explicit per-env `config_dir` is still honoured by
    // resolveWorkerConfigDir. Keyed on the ma `id` — the bridge worker self-assigns its own claude sid
    // data-plane-side, so there is no claude sid to key on at create. Resolved AFTER id-mint (cloud's dir was
    // keyed pre-id above).
    if (callbackCapableBridge) {
      workerMode = "isolated";
      workerConfigDir = resolveWorkerConfigDir(workerMode, cfg, id); // id-keyed (bridge has no claude sid yet)
    }
    // S5 P2/P3 — CALLBACK CAPABILITY (F3, single source of truth). A callback-capable spawn is a cloud peer
    // for which a worker token is minted = a /mcp-spawn_peer-origin cloud peer (the tool passes callbackCapable
    // via the TRUSTED `sopts`, never the wire body — a /v1 create omits it → NOT callback-capable, F3). When
    // callback-capable: the callback credential is the peer's OWN ma id (transparent-id, spec §3.1/§3.2 — NOT
    // a minted secret token), threaded as MA_MCP_SESSION + MA_MCP_URL + parent into the spawn (env + `ma-peers`
    // config), and persist the NON-SECRET {parent, tree_id} tuple in ma:runtime. S5 P3 tree_id INHERITANCE: a
    // worker caller INHERITS its tree_id (same tree); an operator caller mints a FRESH tree_id (a new tree root
    // = this session). parent = the honest spawning worker's id, or the `operator` marker (A7h).
    const callbackCapable = callbackCapableBridge || (isCloud && sopts?.callbackCapable === true);
    let maPeerSession: string | undefined;
    let treeId: string | undefined;
    let parent: string | undefined;
    if (callbackCapable) {
      treeId = callerIdentity?.kind === "worker" ? callerIdentity.treeId : crypto.randomUUID(); // inherit W's tree, or root a fresh one
      parent = callerIdentity?.kind === "worker" ? callerIdentity.sessionId : "operator"; // A7h: honest parent or the operator marker
      maPeerSession = id; // the callback credential IS this session's own ma id (non-secret, stable across reawaken)
    }
    // spawnDepth is the peer's own derived depth, persisted in ma:runtime + used at its next-hop chokepoint.
    // (No longer injected as a child env — MA_MCP_SPAWN_DEPTH was write-only/never-read and is retired.)
    const spawnDepth = callbackCapable ? peerDepth : undefined;
    const agentSnapshot: SessionAgentSnapshot = {
      type: "agent",
      id: found.id,
      name: found.name,
      model: found.model,
      version: found.version,
      description: found.description,
      system: found.system,
      tools: found.tools,
      skills: found.skills,
      mcp_servers: found.mcp_servers,
      multiagent: null,
    };
    const obj: SessionObj = {
      type: "session",
      id,
      title: b.title ?? null,
      status: "idle",
      created_at: now(),
      updated_at: now(),
      archived_at: null,
      environment_id: b.environment_id,
      agent: agentSnapshot,
      resources: [],
      outcome_evaluations: [],
      stats: {},
      usage: {},
      vault_ids: b.vault_ids ?? [],
      // Cloud sessions persist per-session runtime facts under the reserved ma:runtime key (a JSON STRING
      // so the wire stays SDK-faithful; server value wins over caller metadata). A callback-capable BRIDGE
      // peer persists the SAME tuple (§4.2), with claude_session_id null at create (reconciled later, §4.2a).
      // Non-cloud + non-callback-bridge (a /v1 bridge/codex create) → caller metadata verbatim (no tuple).
      metadata: isCloud || callbackCapableBridge
        ? { ...(b.metadata ?? {}), "ma:runtime": JSON.stringify({ claude_session_id: claudeSessionId ?? null, cwd: cfg.cwd ?? null, spawn_mode: cfg.spawn_mode ?? null, config_dir: workerConfigDir ?? null, mode: workerMode,
            // S5 B (§4.2) — the peer's spawn permission_mode (a bridge peer's bypassPermissions rides here so
            // the dispatch can thread it onto the work item; a cloud peer records its own mode too).
            permission_mode: cfg.permission_mode ?? null,
            // S5 P3 (F1) — the peer's OWN derived depth, persisted for EVERY cloud session (client spawn_depth
            // stripped). A /v1 operator create → depth 0. Load-bearing for the next-hop chokepoint on reawaken.
            depth: peerDepth,
            // S5 P2/P3 — the non-secret callback-identity tuple (ONLY for a callback-capable peer; token NEVER
            // here). Both reawaken sites re-read + re-mint from it. `tree_id` present ⟺ callback-capable.
            ...(callbackCapable ? { parent, tree_id: treeId } : {}) })
          }
        : (b.metadata ?? {}),
    };
    store.putSession(obj);
    metrics.sessions_created++;
    log.info("session.create", { sessionId: id, kind: ((env.config as { type?: string } | null)?.type === "bridge" ? "bridge" : (env.config as { type?: string } | null)?.type === "codex" ? "codex" : "cloud"), environment_id: b.environment_id });
    const subscribers = new Set<(e: MaEvent, seq: number) => void>();
    const envTypeForKind = (env.config as { type?: string } | null)?.type;
    const kind = envTypeForKind === "bridge" ? "bridge" : envTypeForKind === "codex" ? "codex" : "cloud"; // for ma:sess + dispatch
    // One event sink for both drivers (persist, advance status, fan out to SSE): the buildServer-scope
    // `sinkFor` factory, bound to this session's id/subscribers/obj/kind. S2 reawaken binds the same.
    const makeSink = () => sinkFor(id, subscribers, obj, kind);
    // Dispatch the execution backend by environment type (ADR-004). The session response (`obj`) is
    // identical for both paths; only where the turn actually runs differs.
    const envType = (env.config as { type?: string } | null)?.type;
    if (envType === "bridge") {
      if (!opts.engine) return { ok: false, status: 400, type: "invalid_request_error", message: "bridge environment requires an injected rc-bridge engine" };
      // Spec skills-for-bridge (SHARED-FS slice) — materialize the agent's declared `skills` for the bridge
      // data-plane worker, SYNCHRONOUSLY BEFORE driver.start()/enqueueWork (mirroring cloud's pre-session.start
      // invariant, so the worker sees skills the moment it polls; no await straddles the live-map read). B Task
      // 3.2 threads `workerConfigDir` onto the work item → the worker's CLAUDE_CONFIG_DIR, so materializing into
      // that same ma-derived isolated dir is visible to the worker IFF the operator asserts the data-plane
      // shares ma-api's filesystem. MA cannot INFER that (it only sees a local path) → it is an explicit
      // operator-asserted posture `MA_BRIDGE_SHARED_FS`, default OFF. PURE-ADDITIVE — touches neither B's token
      // mint / ma:runtime / identity nor driver.start. Phase 2 (NOT-SHARED-FS tree-shipping) is DEFERRED.
      if (bridgeSharedFs() && workerConfigDir != null) {
        // Asserted shared-fs + an ma-derived config_dir → materialize identically to cloud (same helper).
        materializeSessionSkills({ id, configDir: workerConfigDir, agentSnapshot });
      } else {
        // Not asserted (or no config_dir) — do NOT write to a maybe-invisible dir. Honest-defer: iff the agent
        // DECLARED ≥1 (anthropic+custom) skill, surface the ONLY producer that detects the not-shared/not-
        // asserted case (making the honest-defer REAL + testable). Gate on a non-empty parseSkillRefs set
        // (mirroring materializeSkills's declared===0 early-return) so an EMPTY-skills bridge session stays
        // byte-equivalent — no spurious notice where today it is silent.
        const bridgeSkillRefs = parseSkillRefs(agentSnapshot.skills);
        if (bridgeSkillRefs.anthropic.length + bridgeSkillRefs.custom.length > 0) {
          emit(id, {
            ...sessionNotice("skill", {
              reason: "bridge-skills-not-materialized",
              detail: { reason: "shared-fs not asserted (set MA_BRIDGE_SHARED_FS) or use Phase-2 shipping", count: bridgeSkillRefs.anthropic.length + bridgeSkillRefs.custom.length },
            }),
            id: ids("sevt"),
            processed_at: now(),
          });
        }
      }
      const driver = createBridgeDriver({ engine: opts.engine, onEvent: makeSink(), idGen: ids, now, sendToWorker: opts.sendToWorker });
      // S5 B (§4.3) — a CALLBACK-CAPABLE bridge peer rides the ma-peers identity payload on its work item so
      // rc-bridge's /work/poll (spawnFieldsFor) + the orchestrator thread it into the out-of-process worker's
      // spawn (loopback mcp url + isolated config-dir + bypass + the ma-peers --mcp-config). Transparent-id: the
      // callback credential is the base `sessionId` (this session's own ma id, passed via driver.start below) —
      // NOT a secret token; `callbackCapable:true` is the EXPLICIT peer discriminator (rc-bridge keys `isPeer`
      // off it, replacing the retired workerToken-presence signal). Field names MUST match rc-bridge's
      // IDENTITY_FIELDS end-to-end (migrated in the bridge cross-repo task). `mcpConfig` is the CONTENT (JSON
      // with literal ${VAR} placeholders — the orchestrator writes+unlinks a scratch file, §4.7). A /v1
      // non-callback bridge create passes NO identity → a bare {id, sessionId} item (BP7).
      const identity = callbackCapable
        ? {
            mcpUrl: mcpBaseUrl,
            parent,
            treeId,
            depth: peerDepth,
            cwd: cfg.cwd,
            configDir: workerConfigDir,
            permissionMode: cfg.permission_mode ?? "bypassPermissions",
            mcpConfig: buildMcpConfig(agentSnapshot.mcp_servers, true)?.json,
            callbackCapable: true, // explicit peer flag (was implicit via workerToken presence)
          }
        : undefined;
      // If the enqueue throws (e.g. a redis RPUSH failure) BEFORE the session goes live, rethrow so spawn_peer's
      // catch rolls back the quota reservation. Transparent-id: no token to revoke (the credential is the stable
      // session id — nothing to orphan in a registry).
      try {
        await driver.start({ sessionId: id, identity }); // await: work must be enqueued (redis: RPUSH resolved) before create returns
      } catch (e) {
        throw e;
      }
      live.set(id, { kind: "bridge", subscribers, driver });
      if (redisOn()) { void markLive(id); void writeSessRecord(id, sessRecord(obj, kind)); } // owner marks live (relay gate) + ma:sess mirror
      return { ok: true, session: obj };
    }
    if (envType === "codex") {
      // codex env requires a live shared CodexConnection. Read the CURRENT holder (a post-death respawn
      // swaps it — hence createSessionInternal must close over the live binding, not a snapshot). Distinguish
      // never-configured (400 misconfig) from configured-but-down (transient 503).
      const conn = codexConn;
      if (!conn) {
        return codexConfigured
          ? { ok: false, status: 503, type: "overloaded_error", message: "codex backend is unavailable (restarting or down); retry shortly" }
          : { ok: false, status: 400, type: "invalid_request_error", message: "codex environment requires an injected codex connection" };
      }
      const driver = createCodexDriver({ connection: conn, onEvent: makeSink(), idGen: ids, now });
      await driver.start({ sessionId: id }); // await: the thread must be open before create returns
      // A death may have swapped the connection while openThread was in flight → this thread is on the DEAD
      // conn. Detach it and 503 rather than register a zombie live session bound to a dead transport.
      if (codexConn !== conn) { try { driver.stop(id); } catch { /* best-effort */ } return { ok: false, status: 503, type: "overloaded_error", message: "codex backend restarted mid-open; retry" }; }
      live.set(id, { kind: "codex", subscribers, driver });
      if (redisOn()) { void markLive(id); void writeSessRecord(id, sessRecord(obj, kind)); }
      armIdle(id); // idle-reclaim clock (a codex thread holds a remote resource)
      return { ok: true, session: obj };
    }
    // custom_tools may be declared per session (the Form C client's tools) or server-wide.
    const customTools = (Array.isArray(b.custom_tools) ? b.custom_tools : undefined) ?? opts.customTools;
    // Spawn the cloud worker (extracted so S2 reawaken reuses the identical spawn): assemble the native
    // config + argv, spawn claude, register live (reusing the SAME subscribers Set → SSE continuity), arm
    // idle-reclaim. Create passes resume:false (--session-id) + the mode/configDir resolved above.
    spawnCloudWorker({ id, claudeSessionId: claudeSessionId!, agentSnapshot, cfg, mode: workerMode!, configDir: workerConfigDir, customTools, obj, subscribers, makeSink, resume: false, spawnDepth, callbackCapable, maPeerSession, parent });
    return { ok: true, session: obj };
  };

  async function readJson(req: Request): Promise<any> {
    try { return await req.json(); } catch { return null; }
  }

  // The CURRENT SSE subscribers Set for a session — the live entry's, or (during hibernation) the carried
  // Set in the `hibernated` map. Resolved AT CALL time so awaitIdleText attaches to the Set the reawaken
  // in sendTurnInternal just minted (F14 — reawaken mints a fresh Set), never a stale one.
  const subsFor = (sessionId: string): Set<Subscriber> | undefined =>
    live.get(sessionId)?.subscribers ?? hibernated.get(sessionId)?.subscribers;

  // subscribeWithBackfill (F2) — the SINGLE copy of the race-free attach→buffer→backfill→flush→seq-dedup
  // dance, shared by the SSE `/events/stream` handler AND awaitIdleText. It ATTACHES the buffered `push`
  // to the live subscribers Set FIRST, so any event emitted during the (possibly async) backfill is
  // BUFFERED not lost; backfill then replays the gap (from the durable log / redis Stream — the caller
  // supplies the source via `backfill`); `ready` flips and the buffer flushes; every write dedups by
  // monotonic seq (`setFloor` seeds the floor — the redis cursor isn't known until pump.watch runs).
  // A naive post-hoc subscribe would race the turn's events fanned out synchronously between the send
  // and the attach (sinkFor has NO replay) → a silent timeout. Attach-first + backfill closes that gap.
  const subscribeWithBackfill = async (
    subs: Set<Subscriber>,
    args: {
      fromSeq: number;                                                    // initial dedup floor (overridable via setFloor)
      onEvent: Subscriber;                                                // the wire/collector writer
      backfill?: (deliver: Subscriber, setFloor: (n: number) => void) => Promise<void> | void;
      isClosed?: () => boolean;                                           // stop delivering once the consumer is done/closed
    },
  ): Promise<() => void> => {
    let ready = false;
    const buf: Array<[MaEvent, number]> = [];
    let deliveredUpTo = args.fromSeq;
    const setFloor = (n: number) => { deliveredUpTo = n; };
    const send: Subscriber = (e, seq) => {
      if (args.isClosed?.()) return;
      if (seq !== undefined && seq <= deliveredUpTo) return; // dedup: never re-send a seq already delivered
      args.onEvent(e, seq);
      if (seq !== undefined) deliveredUpTo = seq;
    };
    const push: Subscriber = (e, seq) => {
      if (args.isClosed?.()) return;
      if (!ready) buf.push([e, seq]); else send(e, seq);
    };
    subs.add(push); // attach FIRST so live events buffer during the (possibly async) backfill
    if (args.backfill) await args.backfill(send, setFloor);
    ready = true;
    for (const [e, seq] of buf.splice(0)) send(e, seq); // flush buffered live events (seq-guard dedups)
    return () => { subs.delete(push); };
  };

  // Extract the assistant text of an agent.message event (the fake emits `echo:<sentText>`), or undefined
  // for any other event. INDEPENDENT ORACLE: cloud-driver/translate.ts maps a claude assistant text block
  // to `{ type:"agent.message", content:[{type:"text",text}] }` — this reads that ACTUAL emitted shape
  // (NOT a guessed field), so send_and_wait's returned text is the AGENT's emission, not the user echo.
  const agentMessageText = (e: MaEvent): string | undefined => {
    if (e.type !== "agent.message") return undefined;
    const blocks = (e as { content?: unknown }).content;
    if (!Array.isArray(blocks)) return undefined;
    return blocks.filter((b: any) => b?.type === "text").map((b: any) => String(b?.text ?? "")).join("");
  };

  // awaitIdleText (P3) — block a driven turn until it reaches the RIGHT idle sub-state, NEVER a silent
  // empty. Subscribes via subscribeWithBackfill to the CURRENT Set (attach-first + backfill from the send
  // cursor, so a turn that completed synchronously between the send and this call is still seen — the F2
  // race fix). Accumulates agent.message text; resolves ONLY on status_idle{end_turn} (F1), surfaces a
  // status_idle{requires_action} as a permission gate (event_ids → respond), a mid-turn terminal or the
  // deadline as an explicit timeout carrying the partial. sinceSeq is captured by the caller BEFORE the send.
  const awaitIdleText = async (sessionId: string, sinceSeq: number, timeoutMs: number): Promise<IdleWaitResult> => {
    const subs = subsFor(sessionId);
    if (!subs) return { kind: "timeout", text: "" }; // no live/hibernated entry (already terminated) — nothing to await
    let acc = "";
    let result: IdleWaitResult | undefined;
    let settle!: () => void;
    const done = new Promise<void>((r) => { settle = r; });
    const onEvent: Subscriber = (e) => {
      if (result) return;
      const t = agentMessageText(e);
      if (t !== undefined) acc += t;
      if (e.type === "session.status_idle") {
        const sr = (e as { stop_reason?: { type?: string; event_ids?: string[] } }).stop_reason;
        if (sr?.type === "end_turn") { result = { kind: "idle", text: acc }; settle(); }
        else if (sr?.type === "requires_action") { result = { kind: "requires_action", text: acc, event_ids: sr.event_ids ?? [] }; settle(); }
        // any other stop_reason (e.g. retries_exhausted): keep waiting for a definitive end/gate or the deadline
      } else if (e.type === "session.status_terminated") {
        result = { kind: "timeout", text: acc }; settle(); // turn died before end_turn — surface the partial, never hang
      }
    };
    const unsub = await subscribeWithBackfill(subs, {
      fromSeq: sinceSeq,
      onEvent,
      isClosed: () => result !== undefined,
      backfill: async (deliver) => {
        // Redis mode: sinkFor does NOT locally fan non-terminal events — the pump's drain delivers them, but
        // ONLY for WATCHED cursors. Seed the cursor here (mirror the SSE handler) so a dropped best-effort
        // wake PUBLISH doesn't silently time out this wait; a real SSE consumer self-heals via its own watch().
        // watch() BEFORE the store read so the pump tail meets the backfill with no gap (attach-first + seq
        // dedup absorbs any overlap). No-op when no-redis / no-pump — the local fanout is the delivery there.
        if (redisOn() && pump) await pump.watch(sessionId);
        for (const { seq, event } of store.listEventsSince(sessionId, sinceSeq, SSE_BACKFILL_CAP)) deliver(event, seq);
      },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([done, new Promise<void>((r) => { timer = setTimeout(r, timeoutMs); (timer as { unref?: () => void }).unref?.(); })]);
    } finally {
      if (timer) clearTimeout(timer);
      unsub();
      // Mirror the SSE cleanup: release the pump cursor iff no other subscriber (an SSE consumer) is still
      // watching this session — otherwise unwatching here would stall that consumer's live tail.
      if (redisOn() && pump && subs.size === 0) pump.unwatch(sessionId);
    }
    return result ?? { kind: "timeout", text: acc };
  };

  // sendTurnInternal (F5) — the shared turn-drive ENGINE, extracted from the POST /v1/sessions/{id}/events
  // inline block so BOTH `/v1/.../events` AND the MCP drive tools (send/send_and_wait/respond/interrupt)
  // route through ONE path. Preserves, in order: the terminated 409 guard; the SYNCHRONOUS reawaken guard
  // (before any await → two concurrent inbounds can't double-spawn a hibernated session); the relay 404;
  // whole-batch validation BEFORE any mutation (an invalid event late in the batch applies none); echo+emit
  // + per-driver dispatch (NEVER `l.session.send` directly — that bypasses reawaken/echo/validation/armIdle);
  // armIdle. `/v1` re-wraps the discriminated result into today's EXACT envelopes (409/404/400/{data}).
  const sendTurnInternal = async (sessionId: string, events: InboundEvent[]): Promise<SendTurnResult> => {
    const s = store.getSession(sessionId);
    // Terminated/archived sessions answer 409 from the durable catalog even after their live entry was reclaimed.
    if (s?.status === "terminated") return { ok: false, status: 409, type: "invalid_request_error", message: "session is terminated" };
    let l = live.get(sessionId);
    // S2 reawaken: no live entry but the session is HIBERNATED (in-memory map) or reconcile-resumable
    // (persisted hibernated flag + claude_session_id, cross-restart) → re-spawn via `claude --resume` RIGHT
    // HERE, SYNCHRONOUSLY (before any await), so two concurrent inbounds can't double-spawn; then fall through.
    if (!l && s) {
      const hib = hibernated.get(sessionId);
      const rt = readRuntime(s);
      const reconcileResumable = !!rt.hibernated && !!rt.claude_session_id; // s.status !== "terminated" already checked above
      if (hib || reconcileResumable) {
        const awoken = reawaken(sessionId, s, hib);
        if (awoken instanceof Response) return { ok: false, status: 503, type: "overloaded_error", message: `live session limit (${LIMITS.maxSessions}) reached` };
        l = awoken;
      }
    }
    if (!l) return { ok: false, status: 404, type: "not_found_error", message: "session not found" };
    // A relay entry only mirrors a session owned elsewhere — it can't drive it; the client must reach the owner.
    if (l.kind === "relay") return { ok: false, status: 404, type: "not_found_error", message: "session not owned by this replica" };
    if (events.length > LIMITS.eventBatch) return { ok: false, status: 400, type: "invalid_request_error", message: `event batch exceeds ${LIMITS.eventBatch} events` };
    // Validate the WHOLE batch before mutating/echoing/sending anything, so an invalid event late in the batch cannot partially apply earlier ones.
    for (const ev of events) {
      if (!["user.message", "user.interrupt", "interrupt", "user.tool_confirmation", "user.custom_tool_result"].includes((ev as { type?: string })?.type as string))
        return { ok: false, status: 400, type: "invalid_request_error", message: `unsupported event type: ${(ev as { type?: string })?.type}` };
    }
    const echoedEvents: MaEvent[] = [];
    for (const ev of events) {
      const echoed: MaEvent = { id: ids("sevt"), processed_at: now(), ...ev } as MaEvent;
      const echoSeq = emit(sessionId, echoed);
      echoedEvents.push(echoed);
      if (!redisOn()) for (const sub of l.subscribers) sub(echoed, echoSeq); // redis: the pump delivers (incl. cross-replica)
      // Deliver the inbound turn to the executor: cloud → its in-proc Session; bridge/codex → the driver.
      if (l.kind === "cloud") await l.session.send(ev);
      else if (l.kind === "codex") await l.driver.send(sessionId, ev);
      else await l.driver.send(sessionId, ev);
    }
    armIdle(sessionId); // inbound activity resets the idle-reclaim clock (P1-4)
    return { ok: true, events: echoedEvents };
  };

  // The request boundary: mint/propagate a correlation id, run the route inside its context, time
  // it, log one line per request, and convert any unexpected throw into a 500 envelope (so a
  // handler bug never crashes the listener or leaks a stack to the client).
  async function handle(req: Request, server?: Bun.Server): Promise<Response> {
    const reqId = req.headers.get("x-request-id") || newRequestId();
    return reqCtx.run({ reqId }, async () => {
      const url = new URL(req.url);
      const started = Date.now();
      try {
        const res = await route(req, server);
        log.info("request", { reqId, method: req.method, path: url.pathname, status: res.status, ms: Date.now() - started });
        // F9 (ADV-4): a STREAMING MCP Response (from the WebStandard transport) may carry IMMUTABLE headers,
        // so `res.headers.set(...)` throws → the old code dropped the stamp on ALL /mcp responses to avoid
        // that throw, losing x-request-id on non-streaming /mcp errors (401/403/404/413/503/202) too. Guard
        // the set instead: it stamps every mutable response (incl. those errors) and silently no-ops on an
        // immutable streaming Response — so /v1 is unchanged and non-streaming /mcp errors keep the id.
        try { res.headers.set("x-request-id", reqId); } catch { /* immutable streaming Response — leave as-is */ }
        return res;
      } catch (err) {
        log.error("request.error", { reqId, method: req.method, path: url.pathname, ms: Date.now() - started, error: String(err && (err as Error).stack || err) });
        const res = ERR(500, "api_error", "internal error");
        res.headers.set("x-request-id", reqId);
        return res;
      }
    });
  }

  async function route(req: Request, server?: Bun.Server): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    const m = req.method;

    // Liveness (process up) — decoupled from readiness on purpose (ADR-017). Always ok if serving.
    if (m === "GET" && p === "/healthz") {
      return Response.json({ status: "ok", uptime_ms: Date.now() - startedAt, live_sessions: live.size, ...metrics });
    }
    // Readiness: can the backend actually serve a turn? claude resolvable on PATH + (when persisting)
    // the data dir writable. Non-2xx when not ready so an orchestrator probe can act (P1-7).
    if (m === "GET" && p === "/readyz") {
      const bin = opts.claudeArgv[0];
      const claude = !!bin && (bin.includes("/") ? existsSync(bin) : Bun.which(bin) !== null);
      let data_dir = true;
      if (opts.dataDir) { try { accessSync(opts.dataDir, constants.W_OK); } catch { data_dir = false; } }
      const ready = claude && data_dir;
      return Response.json(
        { status: ready ? "ok" : "not_ready", checks: { claude, data_dir }, uptime_ms: Date.now() - startedAt, live_sessions: live.size, ...metrics },
        { status: ready ? 200 : 503 },
      );
    }

    // Body-size guard: reject oversized payloads up front (cheap, by content-length) so a hostile
    // body never gets buffered into memory. A guard, not a guarantee — an absent or chunked
    // content-length intentionally falls through to normal buffering. Bodyless methods are exempt.
    // /mcp uses its own larger cap (a later-phase spawn_peer carries a big config); the /v1/skills upload
    // POSTs (create + add-version) use the skills cap (a real skill tree with binary assets exceeds 1 MiB).
    if (m !== "GET" && m !== "HEAD") {
      const cl = Number(req.headers.get("content-length"));
      const isSkillUpload = p === "/v1/skills" || /^\/v1\/skills\/[^/]+\/versions$/.test(p);
      const cap = p === MCP_PATH ? LIMITS.mcpBodyBytes : isSkillUpload ? LIMITS.skillsBodyBytes : LIMITS.bodyBytes;
      if (Number.isFinite(cl) && cl > cap) return ERR(413, "invalid_request_error", `request body exceeds ${cap} bytes`);
    }

    // S4 — the HTTP MCP face. Mounted AFTER the content-length guard (so it's body-limited) and
    // BEFORE the /v1 routes. handle()'s x-request-id stamp is a guarded try/catch (ADV-4), so a
    // streaming MCP Response with immutable headers is left as-is while non-streaming /mcp errors
    // still carry the id. Handles all methods (POST initialize/calls, GET SSE, DELETE terminate) —
    // the transport dispatches internally.
    if (p === MCP_PATH) {
      // Transparent-id (spec §3.2 m4): the /mcp gate exempts a LOOPBACK-ORIGIN request, judged by the REAL
      // transport peer (Bun's server.requestIP — never a spoofable Host/Origin/X-Forwarded-For header).
      // Fail-closed: a null/unresolvable peer (in-process app.fetch, unix socket) is treated non-loopback →
      // still requires the token when the gate is set.
      const peerIsLoopback = isLoopbackPeer(server?.requestIP(req)?.address ?? null);
      return mcpFace.handleMcpRequest(req, peerIsLoopback);
    }

    if (m === "POST" && p === "/v1/agents") {
      const b = await readJson(req);
      if (!b?.name || !b?.model) return ERR(400, "invalid_request_error", "name and model are required");
      // The client may send `model` as a bare string OR as a `{ id, speed }` object; mintAgent normalizes.
      // mintAgent throws a typed ApiError on a validation breach (e.g. >20 skills — the SHARED check, review
      // J2); map it to the same ERR envelope. A non-ApiError propagates to the top-level 500 handler.
      try {
        return Response.json(mintAgent(b));
      } catch (e) {
        if (e instanceof ApiError) return ERR(e.status, e.type, e.message);
        throw e;
      }
    }

    let mm = p.match(/^\/v1\/agents\/([^/]+)$/);
    if (m === "GET" && mm) {
      const a = store.getAgent(mm[1]);
      return a ? Response.json(a) : ERR(404, "not_found_error", "agent not found");
    }

    if (m === "GET" && p === "/v1/agents") {
      const pg = paging(url, 100);
      return Response.json(listEnvelope(store.listAgents(pg), pg.limit));
    }

    if (m === "POST" && p === "/v1/environments") {
      const b = (await readJson(req)) ?? {};
      return Response.json(mintEnvironment(b));
    }

    mm = p.match(/^\/v1\/environments\/([^/]+)$/);
    if (m === "GET" && mm) {
      const e = store.getEnv(mm[1]);
      return e ? Response.json(e) : ERR(404, "not_found_error", "environment not found");
    }

    if (m === "POST" && p === "/v1/sessions") {
      // The create logic lives in the shared engine fn (F6); re-wrap its discriminated result into the
      // EXACT same HTTP envelopes this route produced inline before (ok → the session object; !ok → ERR).
      const b = await readJson(req);
      const r = await createSessionInternal(b);
      return r.ok ? Response.json(r.session) : ERR(r.status, r.type, r.message);
    }

    mm = p.match(/^\/v1\/sessions\/([^/]+)$/);
    if (m === "GET" && mm) {
      const s = store.getSession(mm[1]);
      return s ? Response.json(s) : ERR(404, "not_found_error", "session not found");
    }

    if (m === "GET" && p === "/v1/sessions") {
      const pg = paging(url, 100);
      return Response.json(listEnvelope(store.listSessions(pg), pg.limit));
    }

    mm = p.match(/^\/v1\/sessions\/([^/]+)\/archive$/);
    if (m === "POST" && mm) {
      if (!store.getSession(mm[1])) return ERR(404, "not_found_error", "session not found");
      // Terminate cleanly: drain SSE subscribers (P1-8), stop the child, free the live slot + idle timer, persist.
      return Response.json(terminateLive(mm[1]));
    }

    mm = p.match(/^\/v1\/sessions\/([^/]+)\/events\/stream$/);
    if (m === "GET" && mm) {
      const sid = mm[1]; // capture: `mm` is a reassigned `let`, so narrowing is lost inside the async stream closure
      let l = live.get(sid);
      // Bind this stream to a `subscribers` Set + an `isRelay` flag rather than the `Live` entry directly:
      // a HIBERNATED session (S2) is OUT of `live`, so its Set lives in the `hibernated` map — attaching
      // there (not 404) means a client connecting DURING hibernation isn't lost, and the reawaken reuses
      // the SAME Set object so this stream keeps receiving post-reawaken events.
      let subs: Set<(e: MaEvent, seq: number) => void>;
      let isRelay = false;
      if (l) {
        subs = l.subscribers;
        isRelay = l.kind === "relay";
      } else if (hibernated.has(sid)) {
        subs = hibernated.get(sid)!.subscribers; // attach to the carried Set (SSE continuity through hibernation)
      } else if (redisOn() && pump && (await isMarkedLive(sid))) {
        // Cross-replica subscribe: this replica doesn't own the session, but if it's marked live in
        // Redis, serve as a relay — the pump will feed its Stream events into these subscribers.
        const relay: Live = { kind: "relay", subscribers: new Set() }; live.set(sid, relay); subs = relay.subscribers; isRelay = true;
      } else {
        return ERR(404, "not_found_error", "session not found");
      }
      // Cap concurrent SSE subscribers to bound timer/connection pressure.
      if (metrics.sse_subscribers >= LIMITS.maxSse) return ERR(503, "overloaded_error", `SSE connection limit (${LIMITS.maxSse}) reached`);
      const stream = new ReadableStream({
        async start(ctrl) {
          const enc = new TextEncoder();
          let closed = false;
          let hb: ReturnType<typeof setInterval> | undefined;
          let unsub: (() => void) | undefined;
          // Prime the stream so the client's fetch() resolves and this subscriber is registered before any subsequent POST drives session events. Without an immediate first byte, Bun's loopback fetch() never resolves the response promise, so the caller would block before it can register.
          ctrl.enqueue(enc.encode(heartbeat()));

          const releaseWatch = () => {
            if (pump && subs.size === 0) pump.unwatch(sid); // stop reading a session nobody's listening to
            if (isRelay && subs.size === 0) live.delete(sid); // GC the relay entry (non-owner has no other reason to keep it)
          };
          const cleanup = () => {
            if (closed) return;
            closed = true;
            if (hb) clearInterval(hb);
            unsub?.(); // detach this stream's buffered sink (NO-OP if backfill hasn't returned yet → `unsub` still
                       // undefined; the post-await abort guard re-detaches + releases in that abort-mid-backfill case)
            metrics.sse_subscribers--;
            releaseWatch();
            try { ctrl.close(); } catch {}
          };
          // The wire writer: encode + enqueue one event, then close on the terminal. subscribeWithBackfill
          // owns the attach-first → buffer → backfill → flush → seq-dedup dance (the single copy of it);
          // this stream supplies only the transport concerns (encoding, terminal-close, heartbeat, metrics).
          const onEvent: Subscriber = (e, seq) => {
            try { ctrl.enqueue(enc.encode(formatSse(e.type, e, seq))); } catch {}
            if (e.type === "session.status_terminated") cleanup();
          };
          req.signal.addEventListener("abort", cleanup);
          metrics.sse_subscribers++;

          // Reconnect: EventSource echoes the last `id:` line as the Last-Event-ID header (also accept a
          // query param for non-EventSource clients). Backfill the gap, then flush. The backfill SOURCE
          // differs by mode (redis Stream via the pump cursor, else the durable log) and seeds the dedup
          // floor via setFloor — the redis cursor isn't known until pump.watch runs.
          const lastEventId = parseLastEventId(req, url);
          unsub = await subscribeWithBackfill(subs, {
            fromSeq: lastEventId ?? store.maxSeq(sid), // seed; redis overrides via setFloor in backfill
            onEvent,
            isClosed: () => closed,
            backfill: async (deliver, setFloor) => {
              if (redisOn() && pump) {
                // Redis mode: the pump delivers live events; coordinate the cursor so backfill meets the
                // pump's tail with no gap. watch() seeds at the stream end (new watch) and returns its seq.
                const cursorSeq = await pump.watch(sid);
                const from = lastEventId ?? cursorSeq; // reconnect: from client's last-seen; fresh: from pump cursor (future only)
                setFloor(from);
                if (lastEventId !== undefined) for (const { seq, event } of await readStreamRange(sid, from, cursorSeq)) deliver(event, seq);
              } else if (lastEventId !== undefined) {
                setFloor(lastEventId); // no-redis reconnect: backfill the gap from the durable log
                for (const { seq, event } of store.listEventsSince(sid, lastEventId, SSE_BACKFILL_CAP)) deliver(event, seq);
              } else {
                setFloor(store.maxSeq(sid)); // no-redis fresh connect: only strictly-later events
              }
            },
          });
          // Abort DURING the (awaited) backfill: cleanup() already ran with `unsub` still undefined, so this
          // stream's `push` was never detached — subs.size stayed >0, so cleanup's releaseWatch() skipped
          // pump.unwatch + relay-GC, permanently blocking pump.unwatch/relay-GC (a leak in the hot SSE path).
          // Detach now + re-release so the subscriber Set drains to 0 and the watch/relay entry is freed.
          if (closed) { unsub(); releaseWatch(); return; }

          if (!closed) { hb = setInterval(() => { if (!closed) ctrl.enqueue(enc.encode(heartbeat())); }, 15000); }
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
    }

    mm = p.match(/^\/v1\/sessions\/([^/]+)\/events$/);
    if (m === "POST" && mm) {
      // The turn-drive logic lives in the shared engine fn (F5): the terminated 409 guard, the SYNCHRONOUS
      // reawaken guard, the relay 404, whole-batch validation, echo+emit, per-driver dispatch, armIdle. Parse
      // the body, then re-wrap sendTurnInternal's discriminated result into the EXACT same HTTP envelopes this
      // route produced inline before (ok → { data: echoedEvents }; !ok → ERR(status, type, message)).
      const b = await readJson(req);
      const r = await sendTurnInternal(mm[1], b?.events ?? []);
      return r.ok ? Response.json({ data: r.events }) : ERR(r.status, r.type, r.message);
    }

    mm = p.match(/^\/v1\/sessions\/([^/]+)\/events$/);
    if (m === "GET" && mm) {
      const pg = paging(url, 1000);
      // Events use a SEQ cursor, not the id cursor `listEnvelope` builds: `listEventsPage` pages by the indexed
      // `seq` column (O(log n), no json_extract scan) and emits the opaque next_page (last event's seq, or null
      // on a short/empty page) itself — same `{ data, next_page }` wire shape, same PageCursor stop semantics.
      const { events, nextCursor } = store.listEventsPage(mm[1], pg);
      return Response.json({ data: events, next_page: nextCursor });
    }

    // ─────────────── Skills API (SDK `skills-2025-10-02`) — Task 2.2 ───────────────
    // A content-free skill object + its versions (the file tree lives on a version, downloaded as a ZIP).
    // Wire shapes match the SDK `.d.ts` exactly (the SK4 test drives the real client as an independent oracle).
    // Multipart uploads (`req.formData()`) flow through `parseSkillUpload` → `store.skills`; every `ApiError`
    // (parse 400 / unknown-skill 404) maps to `ERR(...)` (the Task 1.1 try/catch pattern), never swallowed.

    // Create a skill = mint the skill metadata + its version 1 from the uploaded tree.
    if (m === "POST" && p === "/v1/skills") {
      try {
        const { files, displayTitle } = await readSkillUpload(req);
        const parsed = parseSkillUpload(files);
        const id = ids("skill");
        const ts = now();
        store.skills.putSkill({ type: "skill", id, display_title: displayTitle, source: "custom", latest_version: null, created_at: ts, updated_at: ts });
        store.skills.addSkillVersion(id, { created_at: ts, directory: parsed.directory, name: parsed.name, description: parsed.description, files: parsed.files });
        return Response.json(store.skills.getSkill(id)!); // latest_version now advanced to the minted version
      } catch (e) {
        if (e instanceof ApiError) return ERR(e.status, e.type, e.message);
        throw e;
      }
    }

    if (m === "GET" && p === "/v1/skills") {
      const pg = paging(url, 100);
      return Response.json(listEnvelope(store.skills.listSkills(pg), pg.limit));
    }

    // Version DOWNLOAD (the SDK's `versions.download` — a distinct `/content` path, NOT the metadata route):
    // rebuild the ZIP from the stored tree (directory prefix re-applied so it round-trips the upload) via fflate.
    mm = p.match(/^\/v1\/skills\/([^/]+)\/versions\/([^/]+)\/content$/);
    if (m === "GET" && mm) {
      const v = store.skills.getSkillVersion(mm[1], mm[2]);
      if (!v) return ERR(404, "not_found_error", "skill version not found");
      const zipInput: Record<string, Uint8Array> = {};
      for (const f of v.files) zipInput[`${v.directory}/${f.relPath}`] = new Uint8Array(Buffer.from(f.base64, "base64"));
      return new Response(zipSync(zipInput), { headers: { "content-type": "application/zip" } });
    }

    // Version retrieve / delete: /v1/skills/{id}/versions/{version}
    mm = p.match(/^\/v1\/skills\/([^/]+)\/versions\/([^/]+)$/);
    if (m === "GET" && mm) {
      const v = store.skills.getSkillVersion(mm[1], mm[2]);
      return v ? Response.json(versionWire(v)) : ERR(404, "not_found_error", "skill version not found");
    }
    if (m === "DELETE" && mm) {
      return store.skills.deleteSkillVersion(mm[1], mm[2])
        ? Response.json({ id: mm[2], type: "skill_version_deleted" })
        : ERR(404, "not_found_error", "skill version not found");
    }

    // Version create / list: /v1/skills/{id}/versions
    mm = p.match(/^\/v1\/skills\/([^/]+)\/versions$/);
    if (m === "POST" && mm) {
      try {
        const { files } = await readSkillUpload(req);
        const parsed = parseSkillUpload(files);
        // addSkillVersion throws ApiError(404) when the skill is unknown → mapped below (never a silent no-op).
        const v = store.skills.addSkillVersion(mm[1], { created_at: now(), directory: parsed.directory, name: parsed.name, description: parsed.description, files: parsed.files });
        return Response.json(versionWire(v));
      } catch (e) {
        if (e instanceof ApiError) return ERR(e.status, e.type, e.message);
        throw e;
      }
    }
    if (m === "GET" && mm) {
      if (!store.skills.getSkill(mm[1])) return ERR(404, "not_found_error", "skill not found");
      // W4: id-cursor page (was a W2 offset slice). The store filters `version.id > ?page` in id order and
      // takes `limit`; versionWire preserves the id so next_page = the last version's id — same PageCursor
      // envelope as the other four routes, now stable under concurrent version add/delete.
      const pg = paging(url, 100);
      const items = store.skills.listSkillVersions(mm[1], pg).map(versionWire);
      return Response.json(listEnvelope(items, pg.limit));
    }

    // Skill retrieve / delete: /v1/skills/{id}
    mm = p.match(/^\/v1\/skills\/([^/]+)$/);
    if (m === "GET" && mm) {
      const s = store.skills.getSkill(mm[1]);
      return s ? Response.json(s) : ERR(404, "not_found_error", "skill not found");
    }
    if (m === "DELETE" && mm) {
      return store.skills.deleteSkill(mm[1])
        ? Response.json({ id: mm[1], type: "skill_deleted" })
        : ERR(404, "not_found_error", "skill not found");
    }

    return ERR(404, "not_found_error", "unknown route");
  }

  // ingestWorkerEvent — the composition (Stage 4.4 / Stage 5) feeds a bridge session's
  // worker outbound batch (as parsed by ccr-ingress) back in, so it surfaces as MA events.
  const ingestWorkerEvent = (sessionId: string, parsed: { events?: Array<{ payload?: { type: string } & Record<string, any> }> }) => {
    const l = live.get(sessionId);
    if (l?.kind !== "bridge") return;
    // S5 B (§4.2a) — reconcile the worker's SELF-ASSIGNED claude session-id (data-plane-side; ma:runtime held
    // null at create) from its `system/init` line into ma:runtime.claude_session_id (BP9). Done HERE (not in
    // the pure bridge-driver) because this seam has the sessionId + store scope. First-non-null wins. The store
    // ALIASES the SessionObj (getSession returns the same ref sinkFor mutates), so writing the reconciled
    // metadata onto that ref in place makes it durable AND visible to sinkFor's later status putSessions.
    for (const ev of parsed?.events ?? []) {
      const p = ev?.payload;
      if (p?.type === "system" && p.subtype === "init" && typeof p.session_id === "string") {
        const obj = store.getSession(sessionId);
        if (obj) {
          const reconciled = reconcileClaudeSessionId(obj, p.session_id);
          if (reconciled !== obj) {
            obj.metadata = reconciled.metadata; store.putSession(obj); // in-place on the shared ref
            // A load-bearing identity event (BP6's mesh cross-check reads this sid) — log the first-write so a
            // later cross-check failure is diagnosable (did reconcile fire, with what sid?). Fires once (guarded).
            log.info("session.reconcile_sid", { sessionId, claude_session_id: p.session_id });
          }
        }
        break; // first init in the batch wins
      }
    }
    l.driver.handleWorkerEvent(parsed);
  };

  // Graceful-shutdown hook: stop in-proc cloud Sessions (kills their claude child) and close SSE
  // streams. Bridge sessions are NOT torn down here — the orchestrator-spawned worker self-exits on
  // transport close and the lease-reclaim queue handles its work item (ADR-013); reaching across to
  // kill it would defeat reclaim. Catalog is persisted synchronously, so no flush is needed.
  const shutdown = async () => {
    codexShutdown = true; // stop any in-flight/future respawn (a death after this must not restart)
    if (sweepTimer) clearInterval(sweepTimer); // stop the hibernation TTL sweep
    for (const l of live.values()) {
      if (l.kind === "cloud") { try { l.session.stop(); } catch { /* best-effort */ } }
      // SSE subscribers are not closed here: each stream's own abort/terminate listener runs cleanup.
    }
    // Close the shared codex connection — this is what actually kills the
    // app-server child (closeThread was only a local detach). Idempotent.
    // NOTE: closing resolves client.exitPromise, so the C2 death handler above
    // fires once more; the codexShutdown flag makes it a no-op (no respawn), and
    // reconcile-on-boot is the durable backstop. Close the CURRENT connection
    // (a post-death respawn may have swapped it), falling back to the original.
    const conn = codexConn ?? opts.codexConnection;
    if (conn?.close) { try { await conn.close(); } catch { /* best-effort */ } }
    stopBeat?.();
    if (pump) await pump.stop();
    if (redisOn()) { await delNode(replicaId); await closeRedis(); }
  };

  return { fetch: handle, store, ingestWorkerEvent, shutdown, mcp: mcpFace, createSession: createSessionInternal };
}
