import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../core/store";
import { reconcileOnBoot } from "../core/reconcile";
import { makeIdGen } from "../core/ids";
import { buildServer } from "../routes/server";

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

function seedEnv(store: Store, id: string, type: "cloud" | "bridge") {
  store.putEnv({ type: "environment", id, name: "e", config: { type }, description: "",
    metadata: {}, created_at: "t", updated_at: "t", archived_at: null });
}
function seedSession(store: Store, id: string, environment_id: string, status: "running" | "idle" | "terminated") {
  store.putSession({ type: "session", id, title: null, status, created_at: "t", updated_at: "t",
    archived_at: null, environment_id,
    agent: { type: "agent", id: "agent_1", name: "x", model: { id: "m", speed: "standard" }, version: 1,
      description: null, system: null, tools: [], skills: [], mcp_servers: [], multiagent: null },
    resources: [], outcome_evaluations: [], stats: {}, usage: {}, vault_ids: [], metadata: {} });
}
const recOpts = { now: () => "t", idGen: makeIdGen("rec") };

test("reconcile terminates an orphaned cloud session and records a terminal event", () => {
  const s = new Store(mkdtempSync(join(tmpdir(), "rec-")));
  seedEnv(s, "env_1", "cloud");
  seedSession(s, "session_1", "env_1", "running");
  reconcileOnBoot(s, recOpts);
  expect(s.getSession("session_1")?.status).toBe("terminated");
  expect(s.getSession("session_1")?.archived_at).not.toBeNull();
  expect(s.listEvents("session_1", { limit: 10, page: 0 }).map((e) => e.type)).toContain("session.status_terminated");
});

test("reconcile leaves a bridge session untouched (lease-reclaim owns it)", () => {
  const s = new Store(mkdtempSync(join(tmpdir(), "rec-")));
  seedEnv(s, "env_b", "bridge");
  seedSession(s, "session_b", "env_b", "running");
  reconcileOnBoot(s, recOpts);
  expect(s.getSession("session_b")?.status).toBe("running");
  expect(s.listEvents("session_b", { limit: 10, page: 0 }).length).toBe(0);
});

test("reconcile terminates a session whose env is missing (safe default), never throws", () => {
  const s = new Store(mkdtempSync(join(tmpdir(), "rec-")));
  seedSession(s, "session_x", "env_gone", "idle");
  reconcileOnBoot(s, recOpts);
  expect(s.getSession("session_x")?.status).toBe("terminated");
});

test("reconcile skips already-terminated sessions (no duplicate terminal event)", () => {
  const s = new Store(mkdtempSync(join(tmpdir(), "rec-")));
  seedEnv(s, "env_1", "cloud");
  seedSession(s, "session_t", "env_1", "terminated");
  reconcileOnBoot(s, recOpts);
  expect(s.listEvents("session_t", { limit: 10, page: 0 }).length).toBe(0);
});

const jsonOf = (r: Response) => r.json() as Promise<any>;

// P0-3 + fix: a cleanly-terminated session must PERSIST as terminated (makeSink writes the catalog,
// not just the event log), so a restart's reconcile SKIPS it — otherwise reconcile would re-terminate
// a session whose durable status was still the stale create-time "idle", appending a duplicate event.
test("a cleanly-terminated session persists as terminated: restart does not re-terminate it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rec-term-"));
  process.env.CCM_FAKE_CRASH = "1"; // fake-claude exits on the first turn → child dies → terminate()
  try {
    const app1 = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "term", dataDir: dir });
    const agent = await jsonOf(await app1.fetch(new Request("http://x/v1/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })));
    const env = await jsonOf(await app1.fetch(new Request("http://x/v1/environments", { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })));
    const session = await jsonOf(await app1.fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })));
    await app1.fetch(new Request(`http://x/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] }) }));
    // Wait for the async child-exit → terminate to land.
    for (let i = 0; i < 100; i++) {
      const st = (await jsonOf(await app1.fetch(new Request(`http://x/v1/sessions/${session.id}`, { headers: H })))).status;
      if (st === "terminated") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const ev1 = await jsonOf(await app1.fetch(new Request(`http://x/v1/sessions/${session.id}/events`, { headers: H })));
    expect(ev1.data.filter((e: { type: string }) => e.type === "session.status_terminated").length).toBe(1);

    // Restart: reconcile must see the persisted "terminated" and SKIP — not append a 2nd terminal event.
    const app2 = buildServer({ claudeArgv: [], salt: "term2", dataDir: dir });
    expect((await jsonOf(await app2.fetch(new Request(`http://x/v1/sessions/${session.id}`, { headers: H })))).status).toBe("terminated");
    const ev2 = await jsonOf(await app2.fetch(new Request(`http://x/v1/sessions/${session.id}/events`, { headers: H })));
    expect(ev2.data.filter((e: { type: string }) => e.type === "session.status_terminated").length).toBe(1); // still 1, not 2
  } finally {
    delete process.env.CCM_FAKE_CRASH;
  }
});

// P0-3 through the running API: a reloaded cloud session answers 409 (terminated), not a bare 404.
test("a reloaded cloud session is honest-terminal through the API (409, not 404)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rec-srv-"));
  const seed = new Store(dir);
  seedEnv(seed, "env_1", "cloud");
  seedSession(seed, "session_1", "env_1", "running");

  const app = buildServer({ claudeArgv: [], dataDir: dir }); // reconcile runs at boot
  const get = await app.fetch(new Request("http://x/v1/sessions/session_1", { headers: H }));
  expect(get.status).toBe(200);
  expect((await get.json()).status).toBe("terminated");

  const post = await app.fetch(new Request("http://x/v1/sessions/session_1/events", {
    method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: "hi" }] }) }));
  expect(post.status).toBe(409); // terminated → 409, not a bare 404

  const evs = await app.fetch(new Request("http://x/v1/sessions/session_1/events", { headers: H }));
  expect((await evs.json()).data.map((e: { type: string }) => e.type)).toContain("session.status_terminated");
});
