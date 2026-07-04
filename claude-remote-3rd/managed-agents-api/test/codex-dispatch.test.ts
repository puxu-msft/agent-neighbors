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

test("shutdown closes the shared codex connection (kills the app-server child)", async () => {
  const connection = makeFakeCodexConnection();
  const app = buildServer({ claudeArgv: [], codexConnection: connection });
  await seed(app, { type: "codex" });
  await app.shutdown();
  expect(connection.closed).toBe(true);
});
