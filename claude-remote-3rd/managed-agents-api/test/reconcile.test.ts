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
