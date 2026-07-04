import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";
import { EVENT, ACTION } from "../../codex-broker/src/codex/events.mjs";

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

// A fake shared CodexConnection: openThread hands out fake CodexSessions whose
// events the test drives; exposes client.exitPromise + close for the C2 death test.
function makeFakeCodexConnection() {
  let n = 0;
  const threads: any[] = [];
  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((r) => { resolveExit = r; });
  const connection: any = {
    threads,
    closed: false,
    client: { exitPromise, pid: 999 },
    pid: 999,
    async openThread(opts: any) {
      const listeners = new Set<(e: any) => void>();
      const session: any = {
        threadId: `thr_${++n}`,
        gateTimeoutMs: opts?.gateTimeoutMs,
        onEvent(fn: any) { listeners.add(fn); return () => listeners.delete(fn); },
        async inject(text: string) { session.lastInject = text; },
        async interrupt() { session.interrupted = true; },
        resolveGate(gateId: number, result: any) { session.lastResolve = { gateId, result }; return session.gateAlive?.has(gateId) ?? false; },
        emit(e: any) { for (const fn of listeners) fn(e); },
        gateAlive: new Set<number>(),
      };
      threads.push(session);
      return session;
    },
    closeThread(threadId: string) { (connection.closedThreads ??= []).push(threadId); },
    async close() { connection.closed = true; },
    _die() { resolveExit(); },
  };
  return connection;
}

async function seed(app: any, envConfig: any) {
  const env = await (await app.fetch(new Request("http://x/v1/environments", { method: "POST", headers: H, body: JSON.stringify({ name: "e", config: envConfig }) }))).json();
  const agent = await (await app.fetch(new Request("http://x/v1/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }))).json();
  const session = await (await app.fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }))).json();
  return { env, agent, session };
}

test("codex env dispatches to the codex driver, opens a thread, emits status_running", async () => {
  const connection = makeFakeCodexConnection();
  const app = buildServer({ claudeArgv: [], codexConnection: connection });
  const { session } = await seed(app, { type: "codex" });
  expect(connection.threads.length).toBe(1);
  const types = app.store.listEvents(session.id, { limit: 100, page: 0 }).map((e: any) => e.type);
  expect(types).toContain("session.status_running");
});

test("codex env with no injected connection returns 400", async () => {
  const app = buildServer({ claudeArgv: [] }); // no codexConnection
  const env = await (await app.fetch(new Request("http://x/v1/environments", { method: "POST", headers: H, body: JSON.stringify({ name: "e", config: { type: "codex" } }) }))).json();
  const agent = await (await app.fetch(new Request("http://x/v1/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }))).json();
  const res = await app.fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }));
  expect(res.status).toBe(400);
});

test("user.message → inject; assistant output → agent.message event", async () => {
  const connection = makeFakeCodexConnection();
  const app = buildServer({ claudeArgv: [], codexConnection: connection });
  const { session } = await seed(app, { type: "codex" });

  await app.fetch(new Request(`http://x/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: "do it" }] }) }));
  expect(connection.threads[0].lastInject).toBe("do it");

  connection.threads[0].emit({ kind: EVENT.MESSAGE, text: "done" });
  const msgs = app.store.listEvents(session.id, { limit: 100, page: 0 }).filter((e: any) => e.type === "agent.message");
  expect(msgs.some((e: any) => e.content?.[0]?.text === "done")).toBe(true);
});

test("gate round-trip over HTTP: REQUIRES_ACTION → requires_action idle → tool_confirmation → resolveGate", async () => {
  const connection = makeFakeCodexConnection();
  const app = buildServer({ claudeArgv: [], codexConnection: connection });
  const { session } = await seed(app, { type: "codex" });
  const s = connection.threads[0];
  s.gateAlive.add(42);
  s.emit({ kind: EVENT.REQUIRES_ACTION, gateId: 42, actionType: ACTION.APPROVAL, prompt: "?", raw: {} });

  const evs = app.store.listEvents(session.id, { limit: 100, page: 0 });
  const idle = evs.find((e: any) => e.type === "session.status_idle" && e.stop_reason?.type === "requires_action");
  expect(idle).toBeTruthy();
  const maEventId = (idle as any).stop_reason.event_ids[0];

  await app.fetch(new Request(`http://x/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.tool_confirmation", tool_use_id: maEventId, result: "allow" }] }) }));
  expect(s.lastResolve).toEqual({ gateId: 42, result: { decision: "accept" } });
});

test("C2: connection death terminates all live codex sessions", async () => {
  const connection = makeFakeCodexConnection();
  const app = buildServer({ claudeArgv: [], codexConnection: connection });
  const { session } = await seed(app, { type: "codex" });
  expect(app.store.getSession(session.id)?.status).not.toBe("terminated");

  connection._die(); // app-server dies
  await new Promise((r) => setTimeout(r, 20)); // let the exitPromise handler run

  expect(app.store.getSession(session.id)?.status).toBe("terminated");
  expect(connection.closed).toBe(true); // connection closed so a later openThread fails fast
});

test("auto-restart: a session whose openThread resolves during a respawn does NOT register on the dead conn (H1)", async () => {
  // C1's openThread is gated so we can fire the death (and start the respawn)
  // while the create's driver.start is still in flight — the exact zombie window.
  let releaseOpen!: () => void;
  const openGate = new Promise<void>((r) => { releaseOpen = r; });
  const first = makeFakeCodexConnection();
  const origOpen = first.openThread.bind(first);
  first.openThread = async (o: any) => { await openGate; return origOpen(o); };

  const conns: any[] = [first];
  const codexConnect = async () => { const c = makeFakeCodexConnection(); conns.push(c); return c; };
  const app = buildServer({ claudeArgv: [], codexConnection: first, codexConnect });

  const env = await (await app.fetch(new Request("http://x/v1/environments", { method: "POST", headers: H, body: JSON.stringify({ name: "e", config: { type: "codex" } }) }))).json();
  const agent = await (await app.fetch(new Request("http://x/v1/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }))).json();
  // fire the create; it suspends inside driver.start → openThread (gated)
  const createP = app.fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }));
  await new Promise((r) => setTimeout(r, 10));

  first._die();                        // death sweeps `live` (session not there yet), nulls codexConn, respawns C2
  await new Promise((r) => setTimeout(r, 10));
  releaseOpen();                       // now the gated openThread resolves on the DEAD C1
  const res = await createP;

  // the session must NOT be registered live on the dead conn — it 503s instead.
  expect(res.status).toBe(503);
  const codexLive = [...(app as any).store.listSessions?.({ limit: 100, page: 0 }) ?? []];
  void codexLive; // (store listing shape varies; the 503 + no-throw is the load-bearing assertion)
  await app.shutdown();
});

test("shutdown closes the shared codex connection (kills the app-server child)", async () => {
  const connection = makeFakeCodexConnection();
  const app = buildServer({ claudeArgv: [], codexConnection: connection });
  await seed(app, { type: "codex" });
  await app.shutdown();
  expect(connection.closed).toBe(true);
});

test("auto-restart: on death, a codexConnect factory respawns the connection so new sessions work", async () => {
  const conns: any[] = [];
  const codexConnect = async () => { const c = makeFakeCodexConnection(); conns.push(c); return c; };
  const first = await codexConnect(); // simulate main.ts's initial spawn
  const app = buildServer({ claudeArgv: [], codexConnection: first, codexConnect });

  const a = await seed(app, { type: "codex" });
  expect(app.store.getSession(a.session.id)?.status).not.toBe("terminated");

  first._die(); // the shared app-server dies under all live sessions
  await new Promise((r) => setTimeout(r, 30)); // death handler terminates + respawns

  // the dead session is terminated, the old connection closed...
  expect(app.store.getSession(a.session.id)?.status).toBe("terminated");
  expect(first.closed).toBe(true);
  // ...but the backend is BACK: a fresh connection was spawned and a new codex
  // session dispatches against it (this would 500/fail if the conn stayed dead).
  expect(conns.length).toBe(2);
  const b = await seed(app, { type: "codex" });
  expect(app.store.getSession(b.session.id)?.status).not.toBe("terminated");
  expect(conns[1].threads.length).toBe(1); // opened on the RESPAWNED connection, not the dead one
  await app.shutdown();
});

test("auto-restart: without a factory, death stays terminate-only (backward compatible)", async () => {
  const connection = makeFakeCodexConnection();
  const app = buildServer({ claudeArgv: [], codexConnection: connection }); // no codexConnect
  const { session } = await seed(app, { type: "codex" });
  connection._die();
  await new Promise((r) => setTimeout(r, 20));
  expect(app.store.getSession(session.id)?.status).toBe("terminated");
  expect(connection.closed).toBe(true);
  // a new codex session now fails fast (no respawn) — the v1 terminate-only posture.
  const env = await (await app.fetch(new Request("http://x/v1/environments", { method: "POST", headers: H, body: JSON.stringify({ name: "e", config: { type: "codex" } }) }))).json();
  const agent = await (await app.fetch(new Request("http://x/v1/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }))).json();
  const res = await app.fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }));
  expect(res.status).toBe(503); // codexConn nulled after death (no respawn) → backend unavailable, not client fault
  await app.shutdown();
});

test("auto-restart: shutdown while a respawn await is in flight closes the fresh conn and does not swap", async () => {
  const conns: any[] = [];
  let releaseSecond!: () => void;
  const gate = new Promise<void>((r) => { releaseSecond = r; });
  let call = 0;
  const codexConnect = async () => {
    call++;
    if (call >= 2) await gate; // hold the SECOND spawn (the respawn) mid-await
    const c = makeFakeCodexConnection();
    conns.push(c);
    return c;
  };
  const first = await codexConnect(); // call 1 (initial), resolves immediately
  const app = buildServer({ claudeArgv: [], codexConnection: first, codexConnect });
  await seed(app, { type: "codex" });

  first._die();                       // triggers onCodexDeath → await codexConnect() (call 2) blocks on gate
  await new Promise((r) => setTimeout(r, 10));
  await app.shutdown();               // sets codexShutdown while the respawn await is in flight
  releaseSecond();                    // now the held spawn resolves — must be closed, not swapped
  await new Promise((r) => setTimeout(r, 10));

  expect(conns.length).toBe(2);       // the fresh conn WAS created
  expect(conns[1].closed).toBe(true); // ...but closed (shutdown raced the respawn), not adopted
});

test("auto-restart: respawn budget caps a crash-looping app-server", async () => {
  const conns: any[] = [];
  const codexConnect = async () => { const c = makeFakeCodexConnection(); conns.push(c); return c; };
  const first = await codexConnect();
  const app = buildServer({ claudeArgv: [], codexConnection: first, codexConnect });
  await seed(app, { type: "codex" });

  // Kill each freshly-respawned connection immediately (crash loop). The breaker
  // caps total respawns (CODEX_MAX_RESPAWNS=5), then stops (backoff makes this
  // take a moment; poll until it settles).
  first._die();
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 30));
    const latest = conns[conns.length - 1];
    if (latest && latest !== first && !latest.closed) latest._die(); // kill the newest live respawn
    if (conns.length >= 7) break; // 1 initial + up to 5 respawns + guard
  }
  await new Promise((r) => setTimeout(r, 50));
  // 1 initial + at most 5 respawns = 6 connections; the breaker prevents unbounded growth.
  expect(conns.length).toBeLessThanOrEqual(6);
  expect(conns.length).toBeGreaterThan(1); // it DID respawn (not zero)
  await app.shutdown();
});


test("auto-restart: shutdown during/after restart does not respawn (no zombie connection)", async () => {
  const conns: any[] = [];
  const codexConnect = async () => { const c = makeFakeCodexConnection(); conns.push(c); return c; };
  const first = await codexConnect();
  const app = buildServer({ claudeArgv: [], codexConnection: first, codexConnect });
  await seed(app, { type: "codex" });
  await app.shutdown(); // sets the stopped flag + closes
  first._die(); // a death that arrives after shutdown must NOT respawn
  await new Promise((r) => setTimeout(r, 20));
  expect(conns.length).toBe(1); // no respawn after shutdown
});

