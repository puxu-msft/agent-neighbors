import { claudeToMa, maToClaudeStdin } from "./translate";
import type { MaEvent, PartialMaEvent, InboundEvent } from "../core/types";
import { sessionError } from "../core/events";

/** A client-implemented (custom) tool declaration, registered with claude as an sdk-type MCP server. */
export type CustomToolDecl = { name: string; description?: string; inputSchema?: unknown };

export type SessionOpts = {
  id: string;
  argv: string[];
  idGen: (p: "sevt") => string;
  now: () => string;
  onEvent: (e: MaEvent) => void;
  /** Working directory to spawn the claude child in. Undefined inherits the parent cwd (unchanged behaviour). */
  cwd?: string;
  /** Client-implemented tools to expose to the agent via a control-channel sdk MCP server (custom_tool). */
  customTools?: CustomToolDecl[];
  /** The child's native worker identity (claude session-id + env config.type). Only injected into the
   *  spawn env when `MA_INJECT_REMOTE_IDENTITY === "1"` (opt-in, default off); otherwise inert. */
  identity?: { sessionId: string; environmentType: string };
  /** Persistent CLAUDE_CONFIG_DIR for the worker (isolated/allowlist modes). When present it's threaded
   *  into the spawn env so the worker reads/writes its config + transcript under this dir (S2 reawaken
   *  depends on it being STABLE — never os.tmpdir()). Undefined (inherit mode) leaves the child on the
   *  server's ~/.claude (no override). Guarded like the identity env: set only when present. */
  configDir?: string;
  /** Run-once teardown callback fired when the session ends (terminate() or stop()). Used by cloud-create
   *  to unlink the per-session --mcp-config temp file — no orphans, no double-unlink (the guard fires it once). */
  onTeardown?: () => void;
  /** Capture the child's stderr instead of inheriting it. When true, the child is spawned with
   *  stderr:"pipe" and its stderr is accumulated into the readable `lastStderr` field, so a caller can
   *  inspect it after a nonzero exit (S2 reawaken / A3f: match "No conversation found with session ID"
   *  on a --resume of a missing transcript). Default/absent → stderr:"inherit" (byte-equivalent create
   *  path — the child's stderr flows to the parent and `lastStderr` stays empty). */
  captureStderr?: boolean;
  /** S2 A3f resume-miss hook. When captureStderr is on AND the child exits NONZERO with the
   *  "No conversation found with session ID" signature (a `claude --resume` of a purged transcript),
   *  watchExit calls THIS instead of the generic fail()/session.error — the reawaken path re-spawns
   *  FRESH (`--session-id <same id>`) + emits an observable session.reawaken_fresh, NEVER silently
   *  pretending continuity. Any OTHER nonzero exit → normal fail(). Absent → all nonzero exits fail(). */
  onResumeMiss?: () => void;
  /** S4 P4 (F15) spawn-depth env seam: when present, injected as `MA_MCP_SPAWN_DEPTH=<n>` into the child's
   *  worker env (guarded like identity/configDir — set only when present). This is the value S5's in-worker
   *  spawn_peer callback reads back + forwards as ITS incoming depth. Inert in S4 (external depth is always
   *  0 → this is always 1, and nothing in-worker reads it yet). Rides in the ENV only — never a SessionObj field. */
  spawnDepth?: number;
  /** S5 P2 — CALLBACK CAPABILITY (F3, atomic gate). When true, this worker is a callback-capable cloud peer:
   *  its spawn env gains the `ma-peers` /mcp callback credential (`MA_MCP_WORKER_TOKEN` + `MA_MCP_URL` +
   *  `MA_PARENT_SESSION_ID`) AND the always-on `CLAUDE_CODE_REMOTE_SESSION_ID` = own MA id — matched by the
   *  `ma-peers` entry the caller merged into its --mcp-config (buildMcpConfig(_, true)). A NON-callback peer
   *  has this false → NONE of the four are injected (so no dangling `${VAR}` in its own mcp_servers). The
   *  three below (`workerToken`/`mcpUrl`/`parent`) are threaded ONLY for a callback-capable spawn.
   *  INVARIANT (welded in the constructor — see below): callbackCapable ⟹ `workerToken` AND `mcpUrl` are
   *  BOTH present; constructing a callbackCapable Session without them THROWS (an atomic gate, not a
   *  per-call-site convention — a desync can never silently drop the env and leave a dangling `${VAR}`). */
  callbackCapable?: boolean;
  /** S5 P2 — the freshly-minted per-worker callback Bearer (F6/F10). Injected as `MA_MCP_WORKER_TOKEN` when
   *  callbackCapable (REQUIRED then — see the callbackCapable invariant); the `ma-peers` config's
   *  `Authorization: Bearer ${MA_MCP_WORKER_TOKEN}` interpolates it from this env. Never persisted
   *  (Role-4) — re-minted fresh on every (re)spawn. */
  workerToken?: string;
  /** S5 P2 — the ma-api callback base URL (e.g. `http://127.0.0.1:8787`). Injected as `MA_MCP_URL` when
   *  callbackCapable (REQUIRED then — see the callbackCapable invariant); the `ma-peers` config's
   *  `${MA_MCP_URL}/mcp` interpolates it. */
  mcpUrl?: string;
  /** S5 P2 — the spawning caller's identity: a worker's own session id, or the `operator` marker when
   *  directly created (A7h — never fabricated). Injected as `MA_PARENT_SESSION_ID` when callbackCapable. */
  parent?: string;
};

/** The stderr signature real claude prints on a `--resume` of a missing/purged transcript (H5-measured:
 *  exit=1, "No conversation found with session ID: <id>"). A3f matches this to distinguish a lost
 *  transcript (→ fresh re-spawn) from a generic worker failure (→ session.error). */
const RESUME_MISS_RE = /No conversation found with session ID/;

/** Cap on retained captured stderr (bytes-ish). claude's resume-miss error is tiny, but the field is
 *  bounded so a chatty child can't grow it unboundedly — we keep the TAIL (the most recent output). */
const STDERR_CAP = 64 * 1024;

/** The sdk-type MCP server name under which client custom tools are registered (D0-proven). */
const CUSTOM_SERVER = "acp-custom";

/** Flatten content blocks (or a bare string) to text — for a custom-tool error message. */
function textOfBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b: any) => b?.type === "text").map((b: any) => b.text ?? "").join("");
  return "";
}

type Pending =
  | { kind: "permission"; requestId: string; input: Record<string, unknown> }
  | { kind: "custom"; requestId: string; jsonRpcId: unknown };

export class Session {
  private child?: ReturnType<typeof Bun.spawn>;
  private stopped = false;
  private terminated = false;
  private tornDown = false;
  /** The stderr pump promise (only set when captureStderr is on). watchExit awaits it before
   *  classifying a nonzero exit, so the full stderr TAIL is drained into `lastStderr` first (the
   *  child's exit and the stderr EOF are separate events — without this the A3f match could race). */
  private stderrDone?: Promise<void>;
  /** The child's captured stderr TAIL (only populated when opts.captureStderr is set; empty otherwise).
   *  A caller inspects it after a nonzero exit to classify the failure (S2 A3f resume-miss match). */
  lastStderr = "";
  /** MA event-id (of the agent.tool_use / agent.custom_tool_use) -> the pending gate to answer. */
  private pending = new Map<string, Pending>();
  /** claude tool_use id (toolu_…) -> MA agent.tool_use event id (sevt_…), for tool_result + requires_action correlation. */
  private toolMap = new Map<string, string>();
  constructor(private opts: SessionOpts) {
    // S5 P2 (F3) — STRUCTURAL weld of the callback-credential invariant. A callback-capable spawn's
    // `ma-peers` --mcp-config entry (gated on callbackCapable ALONE, in core/mcp-config.ts) emits the
    // literal `${MA_MCP_URL}` / `${MA_MCP_WORKER_TOKEN}` placeholders, which claude interpolates from the
    // child env THIS class injects. If callbackCapable were ever true while workerToken/mcpUrl were
    // undefined, the env would be missing while the config still carried the placeholders → a dangling
    // `${VAR}` that makes claude fail to parse the WHOLE --mcp-config (the worker's own mcp_servers break
    // — the exact F3 failure this phase prevents). So the invalid combo is IMPOSSIBLE TO CONSTRUCT: fail
    // LOUD here rather than gate the env behind inner `if`s that would silently swallow a caller desync.
    if (opts.callbackCapable && (!opts.workerToken || !opts.mcpUrl)) {
      throw new Error(
        `Session ${opts.id}: callbackCapable requires both workerToken and mcpUrl (F3 atomic gate) — ` +
        `got workerToken=${opts.workerToken ? "set" : "MISSING"}, mcpUrl=${opts.mcpUrl ? "set" : "MISSING"}`,
      );
    }
  }

  start() {
    // Default off (LOCKED DECISION #4): with MA_INJECT_REMOTE_IDENTITY unset, the spawn env stays
    // byte-equivalent to `{ ...process.env }`. Only when the flag is "1" AND an identity was threaded
    // do we add the three native worker-side signals the real cloud spawner sets (rc-bridge report 05).
    const env = { ...process.env };
    if (process.env.MA_INJECT_REMOTE_IDENTITY === "1" && this.opts.identity) {
      env.CLAUDE_CODE_REMOTE_SESSION_ID = this.opts.identity.sessionId;
      env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE = this.opts.identity.environmentType;
      env.CLAUDE_CODE_REMOTE = "true";
    }
    // CLAUDE_CONFIG_DIR override (isolated/allowlist modes, resolved by the server): thread it in only
    // when present so inherit mode leaves the child on the server's ~/.claude (or an inherited value).
    if (this.opts.configDir) env.CLAUDE_CONFIG_DIR = this.opts.configDir;
    // S4 P4 (F15) spawn-depth: inject the child's depth so S5's in-worker spawn_peer callback can read it
    // back + forward. Guarded like the above — set only when threaded. Inert in S4 (always 1, unread).
    if (this.opts.spawnDepth != null) env.MA_MCP_SPAWN_DEPTH = String(this.opts.spawnDepth);
    // S5 P2 — callback-capable injection (F3, ATOMIC with the `ma-peers` --mcp-config entry the caller
    // merged). Independent of MA_INJECT_REMOTE_IDENTITY: a callback-capable peer ALWAYS gets the always-on
    // `CLAUDE_CODE_REMOTE_SESSION_ID` = its OWN MA id (`opts.id`, per plan §3 — the ma id, not the claude id)
    // and the /mcp callback credential (`MA_MCP_URL`/`MA_MCP_WORKER_TOKEN`/`MA_PARENT_SESSION_ID`). Placed
    // AFTER the MA_INJECT block so the callback-capable remote-id (own ma id) WINS over the identity path's
    // claude-id value when both happen to be on. A NON-callback peer skips this entirely → no dangling
    // `${VAR}` matching the absent `ma-peers` entry.
    if (this.opts.callbackCapable) {
      // The constructor welds the invariant (callbackCapable ⟹ workerToken && mcpUrl both present), so
      // all four are injected ATOMICALLY here — no inner `if` that could silently drop a var and leave the
      // `ma-peers` config's `${VAR}` dangling. The non-null assertions are safe by that construction guard.
      env.CLAUDE_CODE_REMOTE_SESSION_ID = this.opts.id;
      env.MA_MCP_WORKER_TOKEN = this.opts.workerToken!;
      env.MA_MCP_URL = this.opts.mcpUrl!;
      env.MA_PARENT_SESSION_ID = this.opts.parent ?? "operator";
    }
    // stderr: default "inherit" (byte-equivalent create path). captureStderr opts into "pipe" so the
    // reawaken path (Task 4) can read the child's stderr and match a --resume miss after a nonzero exit.
    const stderr: "pipe" | "inherit" = this.opts.captureStderr ? "pipe" : "inherit";
    this.child = Bun.spawn(this.opts.argv, { stdin: "pipe", stdout: "pipe", stderr, cwd: this.opts.cwd, env });
    this.pump().catch((err) => this.fail(String(err)));
    if (this.opts.captureStderr) this.stderrDone = this.pumpStderr().catch(() => { /* best-effort capture; never crash the session */ });
    this.watchExit();
    if (this.opts.customTools?.length) this.registerCustomTools();
  }

  /** Register the client custom tools as an sdk-type MCP server over a stdin control_request (D0-proven). */
  private registerCustomTools(): void {
    this.writeStdin({
      type: "control_request",
      request_id: "acp-custom-register",
      request: { subtype: "mcp_set_servers", servers: { [CUSTOM_SERVER]: { type: "sdk", name: CUSTOM_SERVER } } },
    });
  }

  private writeStdin(obj: unknown): void {
    this.child?.stdin.write(new TextEncoder().encode(JSON.stringify(obj) + "\n"));
    void this.child?.stdin.flush();
  }

  private async watchExit() {
    const code = await this.child!.exited;
    // Drain the full stderr TAIL before classifying: the child's exit and its stderr EOF are distinct
    // events, so without this the A3f resume-miss match could miss a still-buffered final chunk.
    if (this.opts.captureStderr && this.stderrDone) await this.stderrDone;
    if (this.stopped || this.terminated) return;
    if (code !== 0) {
      // A3f (#4b): a captureStderr session that exited nonzero with the resume-miss signature (the
      // `--resume` transcript was purged) is NOT a generic failure — hand it to onResumeMiss so the
      // reawaken path re-spawns FRESH + emits session.reawaken_fresh (never silently pretend
      // continuity). Any other nonzero exit → normal fail()/session.error.
      if (this.opts.captureStderr && this.opts.onResumeMiss && RESUME_MISS_RE.test(this.lastStderr)) {
        this.opts.onResumeMiss();
        return;
      }
      this.fail(`claude exited with code ${code}`);
    } else this.terminate();
  }

  private async pump() {
    const stream = this.child!.stdout as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let parsed: any;
          try { parsed = JSON.parse(line); } catch { continue; }
          this.handleLine(parsed);
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  /** Drain the child's piped stderr into `lastStderr` (only started when opts.captureStderr is set).
   *  Accumulates the tail (bounded by STDERR_CAP) so a caller can match a resume-miss after exit. */
  private async pumpStderr() {
    const stream = this.child!.stderr as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        this.lastStderr = (this.lastStderr + dec.decode(value, { stream: true })).slice(-STDERR_CAP);
      }
    } finally {
      reader.releaseLock();
    }
  }

  async send(event: InboundEvent) {
    if (event.type === "interrupt" || event.type === "user.interrupt") {
      this.child?.kill("SIGINT");
      // Drop any open permission gates — the child is gone, so a later confirmation must not write to a dead pipe.
      this.pending.clear();
      this.toolMap.clear();
      // Interrupt leaves the agent idle and ready for the next user message — semantically an ended turn. `end_turn` is the only stop_reason union member (end_turn | requires_action | retries_exhausted) that fits; there is no "interrupted" member, so we must not invent one.
      this.emit({ type: "session.status_idle", stop_reason: { type: "end_turn" } });
      return;
    }
    if (event.type === "user.tool_confirmation") {
      await this.resolveConfirmation(event);
      return;
    }
    if (event.type === "user.custom_tool_result") {
      this.resolveCustomTool(event);
      return;
    }
    const line = maToClaudeStdin(event);
    if (line == null) return;
    if (!this.child) throw new Error("session not started");
    this.emit({ type: "session.status_running" });
    this.child.stdin.write(new TextEncoder().encode(line));
    await this.child.stdin.flush();
  }

  private emit(partial: PartialMaEvent): string {
    const ev: MaEvent = { id: this.opts.idGen("sevt"), processed_at: this.opts.now(), ...partial };
    this.opts.onEvent(ev);
    return ev.id;
  }

  /** Process one parsed claude stdout line: gate permission control_requests; bridge custom-tool MCP
   *  messages; else translate + correlate ids. */
  private handleLine(parsed: any): void {
    if (parsed?.type === "control_request") {
      const sub = parsed.request?.subtype;
      if (sub === "can_use_tool") { this.handleCanUseTool(parsed); return; }
      if (sub === "mcp_message") { this.handleMcpMessage(parsed); return; }
      return; // other control_requests (initialize, etc.) need no MA projection
    }
    for (const ev of claudeToMa(parsed)) this.emitCorrelated(ev);
  }

  /** Emit a translated event, maintaining the claude-tool-id -> MA-event-id map so tool_result and requires_action reference the agent.tool_use *event* id (the oracle's `tool_use_id`), not the claude toolu_ id. */
  private emitCorrelated(ev: PartialMaEvent): void {
    if (ev.type === "agent.tool_use") {
      const { id: claudeToolId, ...rest } = ev as any; // `id` carries the claude block id (toolu_); strip so emit stamps a sevt_ event id
      // Don't double-emit: a control_request may have already synthesized + mapped this tool (out-of-order arrival).
      if (typeof claudeToolId === "string" && this.toolMap.has(claudeToolId)) return;
      const eventId = this.emit(rest);
      if (typeof claudeToolId === "string") this.toolMap.set(claudeToolId, eventId);
      return;
    }
    if (ev.type === "agent.tool_result") {
      const claudeToolId = (ev as any).tool_use_id;
      this.emit({ ...ev, tool_use_id: this.toolMap.get(claudeToolId) ?? claudeToolId });
      this.toolMap.delete(claudeToolId); // evict after correlation — bounded growth over a long session
      return;
    }
    this.emit(ev);
  }

  /** A control_request{can_use_tool} from claude: surface the gated tool as agent.tool_use (if not already) + a requires_action idle, holding the pending gate keyed by the agent.tool_use event id. */
  private handleCanUseTool(line: any): void {
    const req = line.request ?? {};
    const claudeToolId: string = req.tool_use_id;
    let eventId = this.toolMap.get(claudeToolId);
    if (!eventId) {
      // Defensive: a control_request without a preceding assistant tool_use block — synthesize the event.
      eventId = this.emit({ type: "agent.tool_use", name: req.tool_name, input: req.input });
      this.toolMap.set(claudeToolId, eventId);
    }
    this.pending.set(eventId, { kind: "permission", requestId: line.request_id, input: req.input });
    this.emitRequiresAction();
  }

  /** A custom-tool MCP message from claude. The handshake (initialize/tools/list/notifications) is
   *  answered locally; a `tools/call` is the client-fulfillment point — surfaced as agent.custom_tool_use
   *  + requires_action, resolved by a later user.custom_tool_result. */
  private handleMcpMessage(line: any): void {
    const req = line.request ?? {};
    const msg = req.message ?? {};
    const id = msg.id;
    if (msg.method === "initialize") {
      this.respondMcp(line.request_id, { jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: req.server_name ?? CUSTOM_SERVER, version: "0.0.1" } } });
      return;
    }
    if (msg.method === "tools/list") {
      const tools = (this.opts.customTools ?? []).map((t) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema ?? { type: "object", properties: {} } }));
      this.respondMcp(line.request_id, { jsonrpc: "2.0", id, result: { tools } });
      return;
    }
    if (msg.method === "tools/call") {
      const eventId = this.emit({ type: "agent.custom_tool_use", name: msg.params?.name, input: msg.params?.arguments ?? {} });
      this.pending.set(eventId, { kind: "custom", requestId: line.request_id, jsonRpcId: id });
      this.emitRequiresAction();
      return;
    }
    // notifications/* (no id) and anything else: ack with an empty/no response.
    this.respondMcp(line.request_id, id !== undefined ? { jsonrpc: "2.0", id, result: {} } : null);
  }

  /** Write the control_response carrying an MCP JSON-RPC reply (or null for a notification ack). */
  private respondMcp(requestId: string, mcpResponse: unknown): void {
    this.writeStdin({ type: "control_response", response: { request_id: requestId, subtype: "success", response: { mcp_response: mcpResponse } } });
  }

  private emitRequiresAction(): void {
    this.emit({ type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [...this.pending.keys()] } });
  }

  /** Resolve a permission gate: write the control_response to claude stdin, then re-emit the remaining requires_action or resume the turn. Idempotent: an unknown/already-resolved id is a no-op. */
  private async resolveConfirmation(event: InboundEvent): Promise<void> {
    if (this.terminated || this.stopped || !this.child) return; // child gone — nothing to answer
    const eventId = (event as any).tool_use_id as string;
    const p = this.pending.get(eventId);
    if (!p || p.kind !== "permission") return;
    const allowed = (event as any).result === "allow";
    const inner = allowed
      ? { behavior: "allow", updatedInput: p.input }
      : { behavior: "deny", message: (event as any).deny_message ?? "denied" };
    // control_response envelope (mirrors ccr-ingress/src/protocol.mjs controlResponse, proven by the A0 gate; inner toolUseID is unnecessary — A0 confirmed allow resumes without it).
    this.writeStdin({ type: "control_response", response: { request_id: p.requestId, subtype: "success", response: inner } });
    this.pending.delete(eventId);
    if (this.pending.size > 0) this.emitRequiresAction();
    else this.emit({ type: "session.status_running" });
  }

  /** Resolve a custom-tool gate: reply to the agent's MCP tools/call with the client's result (or error),
   *  then re-emit remaining gates or resume. Idempotent on an unknown/already-resolved id. */
  private resolveCustomTool(event: InboundEvent): void {
    if (this.terminated || this.stopped || !this.child) return;
    const eventId = (event as any).custom_tool_use_id as string;
    const p = this.pending.get(eventId);
    if (!p || p.kind !== "custom") return;
    const content = (event as any).content ?? [];
    const isError = !!(event as any).is_error;
    const mcpResponse = isError
      ? { jsonrpc: "2.0", id: p.jsonRpcId, error: { code: -32000, message: textOfBlocks(content) || "custom tool error" } }
      : { jsonrpc: "2.0", id: p.jsonRpcId, result: { content } };
    this.respondMcp(p.requestId, mcpResponse);
    this.pending.delete(eventId);
    if (this.pending.size > 0) this.emitRequiresAction();
    else this.emit({ type: "session.status_running" });
  }

  private fail(message: string) {
    if (this.terminated || this.stopped) return;
    // A worker hard-failure → terminate() follows → a GENUINE, SDK-faithful session.error (terminal).
    this.emit(sessionError(message));
    this.terminate();
  }

  private terminate() {
    if (this.terminated) return;
    this.terminated = true;
    this.pending.clear();
    this.toolMap.clear();
    this.runTeardown();
    this.emit({ type: "session.status_terminated" });
  }

  stop() { this.stopped = true; this.pending.clear(); this.toolMap.clear(); this.runTeardown(); this.child?.kill(); }

  /** Fire the onTeardown callback exactly once across every teardown path (normal exit -> terminate(),
   *  archive/idle-reclaim -> stop()). The guard makes a terminate()-then-stop() sequence a single call. */
  private runTeardown(): void {
    if (this.tornDown) return;
    this.tornDown = true;
    try { this.opts.onTeardown?.(); } catch { /* best-effort cleanup; never crash teardown */ }
  }
}
