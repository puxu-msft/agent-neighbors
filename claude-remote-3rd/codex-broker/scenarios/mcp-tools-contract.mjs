/**
 * mcp-tools-contract — no-billing scenario for the MCP face's handle manager
 * (src/mcp/manager.mjs) + tool formatting (src/mcp/tools.mjs). Drives a REAL
 * CodexConnection over injected fake clients (so openThread/closeThread/close
 * are the real code paths) and asserts the load-bearing manager invariants at $0:
 *
 *   - codex_start lazily spawns the app-server ONCE (auth precheck first), opens
 *     a task-scoped thread, returns a stable handle id
 *   - two concurrent handles are ISOLATED (no cross-handle events/gates)  [#4]
 *   - codex_stop closes ONLY that thread (closeThread) and does NOT touch the
 *     client; the app-server child SURVIVES; a second codex_start reuses the
 *     SAME child (no re-spawn)  [criterion #6]
 *   - app-server death -> connectionDead flag; send/answer/interrupt fail LOUD
 *     (never hang); poll still drains + notes death; next codex_start respawns
 *   - teardown (disconnect) reaps the app-server child (connection.close)  [#5]
 *   - auth precheck fails LOUD before any spawn
 *
 * Run: bun scenarios/mcp-tools-contract.mjs
 */
import { McpCodexManager, makeAuthCheck } from "../src/mcp/manager.mjs";
import { codexTools } from "../src/mcp/tools.mjs";
import { METHOD, SERVER_REQUEST } from "../src/codex/protocol.mjs";
import { FakeCodexClient, lastSent } from "./_lib.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

// A connectFn that mints a fresh fake client per spawn (each = a distinct
// app-server child), recording every client + spawn count.
function fakeConnector() {
  const clients = [];
  let threadSeq = 0;
  const connectFn = async () => {
    const client = new FakeCodexClient({
      pid: 1000 + clients.length,
      responses: {
        [METHOD.THREAD_START]: () => ({ thread: { id: `thr_${++threadSeq}` } }),
        [METHOD.TURN_START]: () => ({ turn: { id: "turn_x", status: "inProgress" } }),
        [METHOD.TURN_STEER]: (p) => ({ turn: { id: p.expectedTurnId } }),
        [METHOD.TURN_INTERRUPT]: () => ({})
      }
    });
    clients.push(client);
    return client;
  };
  return { connectFn, clients };
}

// A connector whose TURN_START auto-drives the turn to completion: it emits an
// assistant message (+ optional gate) then turn/completed, so codex_spawn's
// blocking waitForIdle resolves. `emitGate` exercises the gate-yield path (pin + surface).
function delegatingConnector({ answer = "the answer", emitGate = false, emitError = false } = {}) {
  const clients = [];
  let threadSeq = 0;
  const connectFn = async () => {
    const client = new FakeCodexClient({
      responses: {
        [METHOD.THREAD_START]: () => ({ thread: { id: `thr_${++threadSeq}` } }),
        [METHOD.TURN_START]: (p) => {
          const turnId = "turn_d";
          // Emit on a macrotask (setTimeout) so the turn/start RESPONSE is fully
          // processed first (activeTurnId set) — mirrors the real wire, where
          // turn/completed always arrives AFTER the turn/start response.
          setTimeout(() => {
            if (emitGate) client.emitServerRequest(900, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { threadId: p.threadId, path: "z.ts" });
            if (emitError) client.emitNotification("error", { threadId: p.threadId, error: { message: "codex hiccup" } });
            client.emitNotification("item/completed", { threadId: p.threadId, item: { type: "agentMessage", text: answer } });
            client.emitNotification("turn/completed", { threadId: p.threadId, turn: { id: turnId } });
          }, 0);
          return { turn: { id: turnId } };
        },
        [METHOD.TURN_INTERRUPT]: () => ({})
      }
    });
    clients.push(client);
    return client;
  };
  return { connectFn, clients };
}

async function run() {
  // ---- start: lazy single spawn + auth precheck + stable handle ----
  {
    const { connectFn, clients } = fakeConnector();
    let authCalls = 0;
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => { authCalls++; } });
    check("no app-server spawned before first codex_start", clients.length === 0);
    const r1 = await mgr.start({});
    check("codex_start spawns exactly one app-server", clients.length === 1);
    check("auth precheck ran before spawn", authCalls === 1);
    check("codex_start returns a stable handle id", typeof r1.handle === "string" && r1.handle.length > 0);
    const r2 = await mgr.start({});
    check("second codex_start reuses the SAME app-server child (lazy, no re-spawn)", clients.length === 1);
    check("two starts yield distinct handles", r1.handle !== r2.handle);
  }

  // ---- isolation: two handles don't see each other's events/gates ----
  {
    const { connectFn, clients } = fakeConnector();
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    const a = await mgr.start({});
    const b = await mgr.start({});
    const client = clients[0];
    // event routed to handle A's thread only
    client.emitNotification("item/completed", { threadId: "thr_1", item: { type: "agentMessage", text: "for-A" } });
    const aEvents = mgr.poll(a.handle);
    const bEvents = mgr.poll(b.handle);
    check("event reaches the owning handle", aEvents.some((e) => e.kind === "message" && e.text === "for-A"));
    check("event does NOT cross to the other handle", !bEvents.some((e) => e.kind === "message"));
    // gate routed to handle B's thread only
    client.emitServerRequest(50, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { threadId: "thr_2", path: "b.ts" });
    check("gate reaches only the owning handle", mgr.poll(b.handle).some((e) => e.kind === "requires-action") && !mgr.poll(a.handle).some((e) => e.kind === "requires-action"));
  }

  // ---- criterion #6: codex_stop detaches the thread; child survives; reuse ----
  {
    const { connectFn, clients } = fakeConnector();
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    const a = await mgr.start({});
    const client = clients[0];
    const connection = mgr.connection;
    check("thread registered on the connection", connection.getSession("thr_1") != null);
    await mgr.stop(a.handle);
    check("codex_stop detaches the thread (closeThread)", connection.getSession("thr_1") == null);
    check("codex_stop does NOT close the app-server client (child survives)", client.closed === false);
    const b = await mgr.start({});
    check("a later codex_start reuses the SAME child (no re-spawn)", clients.length === 1);
    check("reused child opened a fresh thread", connection.getSession(mgr.handles.get(b.handle).threadId) != null);
  }

  // ---- death: fail LOUD (not hang) on send/answer/interrupt; poll notes it; respawn ----
  {
    const { connectFn, clients } = fakeConnector();
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    const a = await mgr.start({});
    clients[0].simulateExit(); // app-server child dies
    await Promise.resolve(); // let the exitPromise.then flip connectionDead
    let threw = false;
    const r = await mgr.send(a.handle, "hi").catch(() => { threw = true; return null; });
    check("post-death codex_send fails loud (status error, not a hang/throw-swallow)", (r && r.status === "error") || threw);
    let answerThrew = false;
    try { mgr.answer(a.handle, "g1", "approve"); } catch { answerThrew = true; }
    check("post-death codex_answer fails loud", answerThrew);
    const pollEvents = mgr.poll(a.handle);
    check("post-death codex_poll still returns + notes the death", pollEvents.some((e) => e.kind === "connection-dead"));
    const b = await mgr.start({}); // respawn
    check("codex_start after death respawns a fresh app-server child", clients.length === 2);
    check("respawn clears the dead flag (new handle usable)", mgr.connectionDead === false && typeof b.handle === "string");
  }

  // ---- teardown reaps the child (criterion #5 mechanism) ----
  {
    const { connectFn, clients } = fakeConnector();
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    await mgr.start({});
    await mgr.teardown();
    check("teardown closes the app-server client (child reaped)", clients[0].closed === true);
    check("teardown clears handles", mgr.handles.size === 0);
  }

  // ---- auth fails LOUD before any spawn ----
  {
    const { connectFn, clients } = fakeConnector();
    const mgr = new McpCodexManager({
      cwd: "/repo",
      connectFn,
      authCheck: () => { throw new Error("codex is not authenticated — run `codex login` first."); }
    });
    let msg = "";
    try { await mgr.start({}); } catch (e) { msg = String(e.message); }
    check("unauth codex_start fails loud with a clear message", /not authenticated|codex login/i.test(msg));
    check("unauth codex_start spawns nothing", clients.length === 0);
  }

  // ---- codex_list: enumerate handles with gate-first status (observability / abort recovery) ----
  {
    const { connectFn, clients } = fakeConnector();
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    const idle = await mgr.start({ label: "idle-one" });        // thr_1, no turn
    const running = await mgr.start({ label: "running-one" });  // thr_2
    await mgr.send(running.handle, "go");                       // running: activeTurnId set
    const gated = await mgr.start({ label: "gated-one" });      // thr_3
    await mgr.send(gated.handle, "go");
    clients[0].emitServerRequest(77, SERVER_REQUEST.FILE_CHANGE_APPROVAL, { threadId: "thr_3", path: "x.ts" });
    const rows = mgr.list();
    check("codex_list returns one row per open handle", rows.length === 3);
    const byId = Object.fromEntries(rows.map((r) => [r.handle, r]));
    check("idle handle reports status idle", byId["idle-one"].status === "idle");
    check("running handle reports status running", byId["running-one"].status === "running");
    check("gated handle reports status gated (gate-first, not running)", byId["gated-one"].status === "gated" && byId["gated-one"].open_gates === 1);
    check("list rows carry thread_id", byId["idle-one"].thread_id === "thr_1");
  }

  // ---- codex_spawn (interim blocking): returns final message; gate-yield (never auto-declines); stops (S1-1) ----
  {
    const { connectFn } = delegatingConnector({ answer: "42 is the answer" });
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    const r = await mgr.spawn({ prompt: "what is the answer" });
    check("codex_spawn returns codex's assistant final message", r.text.includes("42 is the answer"));
    check("codex_spawn reports completed status", r.status === "completed");
    check("codex_spawn is one-shot (stops the handle)", mgr.handles.size === 0);
  }
  {
    // Gate-yield (§2.4): codex_spawn NEVER auto-declines. The fake connector emits the gate
    // then completion on the same turn, so the (interim) blocking spawn still returns — but the
    // gate is PINNED + surfaced, never declined. (Full gate-yield behavior: gate-yield-contract.)
    const { connectFn } = delegatingConnector({ answer: "done", emitGate: true });
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    const r = await mgr.spawn({ prompt: "do it", approval_policy: "never" });
    check("codex_spawn does NOT auto-decline a gate (gate-yield: never declined)", r.gates_declined === undefined);
    check("codex_spawn still completes + stops (connector drives completion regardless of the pinned gate)", (r.status === "completed" || r.status === "completed-with-errors") && mgr.handles.size === 0);
  }
  {
    // codex emits an error mid-turn -> surfaced (not swallowed), turn still completes.
    const { connectFn } = delegatingConnector({ answer: "ok", emitError: true });
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    const r = await mgr.spawn({ prompt: "risky" });
    check("codex_spawn surfaces a codex error (never swallowed)", Array.isArray(r.errors) && r.errors.some((m) => /hiccup/.test(String(m))));
    check("codex_spawn flags completed-with-errors", r.status === "completed-with-errors");
  }
  {
    // no completion emitted -> waitForIdle times out -> status timeout, still stops.
    const { connectFn, clients } = fakeConnector();
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    const r = await mgr.spawn({ prompt: "hang", timeout_ms: 5 });
    check("codex_spawn times out cleanly (bounded, not a hang)", r.status === "timeout");
    check("codex_spawn stops the handle even on timeout", mgr.handles.size === 0);
    void clients;
  }
  {
    const { connectFn } = fakeConnector();
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    let missing = false;
    try { await mgr.spawn({}); } catch { missing = true; }
    check("codex_spawn requires a prompt", missing);
  }

  // ---- codex_resume: durable reattach by thread_id + double-attach guard (S1-4) ----
  {
    const { connectFn } = fakeConnector();
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    const r = await mgr.resume({ thread_id: "thr_persisted", label: "resumed" });
    check("codex_resume attaches a persisted thread as a handle", r.handle === "resumed" && r.thread_id === "thr_persisted");
    check("resumed thread is registered on the connection", mgr.connection.getSession("thr_persisted") != null);
    check("resumed handle is drivable by its label", mgr.handles.has("resumed"));
    let dup = false;
    try { await mgr.resume({ thread_id: "thr_persisted" }); } catch { dup = true; }
    check("double-attach of an already-attached thread is refused", dup);
    let missing = false;
    try { await mgr.resume({}); } catch { missing = true; }
    check("codex_resume requires a thread_id", missing);
  }

  // ---- codex_start capability surface: sandbox wire fix + identity + thread_options + merged validation ----
  {
    const { connectFn, clients } = fakeConnector();
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    // S0-1: sandbox goes on the wire as `sandbox` (SandboxMode enum), NOT `sandboxPolicy`.
    await mgr.start({ sandbox: "read-only" });
    const p1 = lastSent(clients[0], METHOD.THREAD_START).params;
    check("sandbox is sent as thread-level `sandbox` (not sandboxPolicy)", p1.sandbox === "read-only" && !("sandboxPolicy" in p1));
    // S0-2: identity first-class params map snake_case -> camelCase wire fields.
    await mgr.start({ base_instructions: "BE-X", developer_instructions: "DEV-Y", personality: "pragmatic", model_provider: "openai", service_tier: "flex" });
    const p2 = lastSent(clients[0], METHOD.THREAD_START).params;
    check("identity params map to camelCase wire fields",
      p2.baseInstructions === "BE-X" && p2.developerInstructions === "DEV-Y" && p2.personality === "pragmatic" && p2.modelProvider === "openai" && p2.serviceTier === "flex");
    // S0-3: thread_options passthrough — long-tail forwarded, denylist dropped, first-class overrides.
    await mgr.start({ model: "M", thread_options: { runtimeWorkspaceRoots: ["/abs"], experimentalRawEvents: true, model: "OVERRIDDEN" } });
    const p3 = lastSent(clients[0], METHOD.THREAD_START).params;
    check("thread_options forwards long-tail native fields", Array.isArray(p3.runtimeWorkspaceRoots) && p3.runtimeWorkspaceRoots[0] === "/abs");
    check("thread_options denylist drops internal/test fields", !("experimentalRawEvents" in p3));
    check("first-class param overrides thread_options", p3.model === "M");
    // S0-4: validation runs on the MERGED object (thread_options can't smuggle past it).
    let mutex = false;
    try { await mgr.start({ sandbox: "read-only", thread_options: { permissions: "prof" } }); } catch { mutex = true; }
    check("permissions+sandbox is rejected even when smuggled via thread_options (merged validation)", mutex);
    let badPers = false;
    try { await mgr.start({ personality: "bogus" }); } catch { badPers = true; }
    check("an invalid personality is rejected", badPers);
    let relPath = false;
    try { await mgr.start({ thread_options: { runtimeWorkspaceRoots: ["rel/path"] } }); } catch { relPath = true; }
    check("relative runtimeWorkspaceRoots is rejected (must be absolute)", relPath);
  }

  // ---- client-supplied handle label (predictable id for abort recovery / re-dispatch) ----
  {
    const { connectFn, clients } = fakeConnector();
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    const r = await mgr.start({ label: "my-task" });
    check("labeled start returns the client label as the handle id", r.handle === "my-task");
    check("labeled handle is drivable by its label", mgr.handles.has("my-task"));
    let dup = false;
    try { await mgr.start({ label: "my-task" }); } catch { dup = true; }
    check("a duplicate label is rejected (fails loud)", dup);
    check("the rejected duplicate did NOT spawn a second app-server", clients.length === 1);
    let bad = false;
    try { await mgr.start({ label: "  " }); } catch { bad = true; }
    check("a blank label is rejected", bad);
    let ctrl = false;
    try { await mgr.start({ label: "a\nb" }); } catch { ctrl = true; }
    check("a label with control chars is rejected", ctrl);
    const auto = await mgr.start({});
    check("an unlabeled start still auto-mints codex_N", /^codex_\d+$/.test(auto.handle));
    // auto-mint must SKIP a client label that collides with the codex_N pattern
    const mgr2Ctx = fakeConnector();
    const mgr2 = new McpCodexManager({ cwd: "/repo", connectFn: mgr2Ctx.connectFn, authCheck: () => {} });
    await mgr2.start({ label: "codex_1" });        // squat the first auto id
    const skipped = await mgr2.start({});           // auto-mint must skip codex_1
    check("auto-mint skips a client label that took the codex_N slot", skipped.handle === "codex_2");
  }

  // ---- idle-GC reap (opt-in, keepAlive-exempt — S0-6) ----
  {
    const { connectFn } = fakeConnector();
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {}, reapIdle: true, idleStaleMs: 1000 });
    const keep = await mgr.start({ label: "keep", keep_alive: true });
    const drop = await mgr.start({ label: "drop" });
    check("keep_alive flows to the handle", mgr.handles.get(keep.handle).keepAlive === true);
    check("a plain handle is not keepAlive", mgr.handles.get(drop.handle).keepAlive === false);
    mgr._watchdogTick(Date.now() + 60_000); // both idle; advance past idleStaleMs
    await new Promise((r) => setTimeout(r, 0)); // let the async reap stop() run
    check("idle-reap stops a plain idle handle (frees the slot)", !mgr.handles.has("drop"));
    check("idle-reap EXEMPTS a keepAlive handle", mgr.handles.has("keep"));
  }
  {
    // reap OFF (default) — an idle handle is NOT auto-stopped.
    const { connectFn } = fakeConnector();
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {}, idleStaleMs: 1000 });
    await mgr.start({ label: "keep-default" });
    mgr._watchdogTick(Date.now() + 60_000);
    await new Promise((r) => setTimeout(r, 0));
    check("idle-reap OFF by default — idle handle survives (notice-only)", mgr.handles.has("keep-default"));
  }

  // ---- makeAuthCheck: success-only TTL cache + codex-not-on-PATH (review P6) ----
  {
    // TTL: a success is cached; a reconnect within the window does NOT re-spawn.
    let spawnCalls = 0;
    const clock = { t: 0 };
    const okSpawn = () => { spawnCalls++; return { status: 0, stdout: "Logged in" }; };
    const authOk = makeAuthCheck({ spawn: okSpawn, now: () => clock.t, ttlMs: 1000 });
    authOk();
    authOk(); // within TTL
    check("auth TTL: a cached success skips the re-spawn", spawnCalls === 1);
    clock.t += 1500; // past TTL
    authOk();
    check("auth TTL: past the window it re-checks", spawnCalls === 2);

    // ENOENT: codex not on PATH -> a clear PATH error, NOT the misleading "not authenticated".
    const enoentSpawn = () => ({ error: { code: "ENOENT" }, status: null });
    const authPath = makeAuthCheck({ spawn: enoentSpawn, now: () => 0 });
    let pathMsg = "";
    try { authPath(); } catch (e) { pathMsg = String(e.message); }
    check("auth ENOENT: reports codex-not-on-PATH (not 'not authenticated')", /not found on PATH/i.test(pathMsg) && !/not authenticated/i.test(pathMsg));

    // Failure is NEVER cached: a `codex login` between calls must take effect immediately.
    let failSpawns = 0;
    const failSpawn = () => { failSpawns++; return { status: 1, stdout: "not logged in" }; };
    const authFail = makeAuthCheck({ spawn: failSpawn, now: () => 0, ttlMs: 10_000 });
    try { authFail(); } catch { /* expected */ }
    try { authFail(); } catch { /* expected */ }
    check("auth failure is never cached (re-spawns every call until login succeeds)", failSpawns === 2);
  }

  // ---- watchdog: _watchdogTick is a NO-OP on a dead connection (would-hang RPC skipped) ----
  {
    const { connectFn, clients } = fakeConnector();
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    const a = await mgr.start({});
    let ticks = 0;
    mgr.handles.get(a.handle).watchdogTick = () => { ticks++; }; // spy
    mgr.connectionDead = true;
    mgr._watchdogTick(Date.now());
    check("watchdog skips the scan while the connection is dead", ticks === 0);
    mgr.connectionDead = false;
    mgr._watchdogTick(Date.now());
    check("watchdog scans handles when the connection is live", ticks === 1);
  }

  // ---- push per-handle opt-in: schema exposure (M-1) + manager passthrough (nullish-safe) ----
  {
    const { connectFn } = fakeConnector();
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    const tools = codexTools(mgr);
    const startTool = tools.find((t) => t.name === "codex_start");
    const resumeTool = tools.find((t) => t.name === "codex_resume");
    // schema: codex_start / codex_resume expose an OPTIONAL boolean `push` (the model-
    // facing per-handle nudge switch — was an internal-only seam, zod-stripped before).
    check("codex_start schema exposes push (boolean, not required)",
      startTool.params.push?.type === "boolean" && startTool.params.push.required !== true);
    check("codex_resume schema exposes push (boolean, not required)",
      resumeTool.params.push?.type === "boolean" && resumeTool.params.push.required !== true);
    // passthrough: start honors per-handle push over the manager default; false must NOT
    // fall back to the (truthy) default — the `??` in the manager keeps false as false.
    const s0 = await mgr.start({ push: false });
    check("start({push:false}) -> handle emitPush false (false not coerced to the default)",
      mgr.handles.get(s0.handle).emitPush === false);
    const s1 = await mgr.start({ push: true });
    check("start({push:true}) -> handle emitPush true", mgr.handles.get(s1.handle).emitPush === true);
    const s2 = await mgr.start({});
    check("start({}) -> handle emitPush takes the manager pushNudges default",
      mgr.handles.get(s2.handle).emitPush === mgr.pushNudges);
    // resume honors push too (symmetry — a resumed handle is also inline direct-drivable).
    const r0 = await mgr.resume({ thread_id: "thr_r0", push: false });
    check("resume({push:false}) -> handle emitPush false", mgr.handles.get(r0.handle).emitPush === false);
    const r1 = await mgr.resume({ thread_id: "thr_r1", push: true });
    check("resume({push:true}) -> handle emitPush true", mgr.handles.get(r1.handle).emitPush === true);
    const r2 = await mgr.resume({ thread_id: "thr_r2" });
    check("resume({}) -> handle emitPush takes the manager pushNudges default",
      mgr.handles.get(r2.handle).emitPush === mgr.pushNudges);
  }

  // ---- tools.mjs: 10 tools registered; a handler formats manager output as text ----
  {
    const { connectFn } = fakeConnector();
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    const tools = codexTools(mgr);
    const names = tools.map((t) => t.name).sort();
    check("exactly the 10 codex_* tools are exposed", names.join(",") === "codex_answer,codex_await,codex_interrupt,codex_list,codex_poll,codex_resume,codex_send,codex_spawn,codex_start,codex_stop");
    const startTool = tools.find((t) => t.name === "codex_start");
    const res = await startTool.handler({});
    check("a tool handler returns MCP content text", Array.isArray(res.content) && res.content[0]?.type === "text" && typeof res.content[0].text === "string");
  }

  console.log(failures === 0 ? "\nSELF-CONSISTENCY: PASS (fake connector, real CodexConnection)" : `\nFAIL: ${failures} check(s)`);
  if (failures > 0) process.exit(1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
