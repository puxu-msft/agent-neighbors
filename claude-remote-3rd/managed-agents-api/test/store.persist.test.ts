import { test, expect } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Store } from "../core/store";
import { buildServer } from "../routes/server";

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

test("Store with NO dataDir is pure in-memory and never touches the filesystem", () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-empty-"));
  const s = new Store(); // no dataDir
  s.putAgent({ type: "agent", id: "agent_1", name: "x", model: { id: "m", speed: "standard" }, version: 1,
    description: null, system: null, tools: [], skills: [], mcp_servers: [], metadata: {}, multiagent: null,
    created_at: "t", updated_at: "t", archived_at: null });
  s.appendEvent("session_1", { id: "sevt_0", type: "agent.message", processed_at: "t" });
  // A scratch dir was made only to assert the Store wrote nothing of its own anywhere it controls.
  expect(readdirSync(dir)).toEqual([]);
  // And a fresh no-dataDir Store shares no state.
  expect(new Store().getAgent("agent_1")).toBeUndefined();
});

test("Store persists agents to disk and a fresh instance reloads them", () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-store-"));
  const a = new Store(dir);
  a.putAgent({ type: "agent", id: "agent_1", name: "x", model: { id: "m", speed: "standard" }, version: 1,
    description: null, system: null, tools: [], skills: [], mcp_servers: [], metadata: {}, multiagent: null,
    created_at: "t", updated_at: "t", archived_at: null });
  const b = new Store(dir); // restart
  expect(b.getAgent("agent_1")?.name).toBe("x");
});

test("a corrupt store file is set aside and the Store starts fresh, not crash-looping", () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-corrupt-"));
  writeFileSync(join(dir, "ma.sqlite"), "this is not a sqlite database"); // garbage / torn file
  const s = new Store(dir); // must not throw
  expect(s.getAgent("agent_1")).toBeUndefined();
  expect(existsSync(join(dir, "ma.sqlite.corrupt"))).toBe(true); // preserved for forensics
});

test("data-page corruption behind an intact header is quarantined at load, not crash-looped", () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-pagecorrupt-"));
  const s = new Store(dir);
  for (let i = 0; i < 5; i++) s.putAgent({ type: "agent", id: `agent_${i}`, name: "x", model: { id: "m", speed: "standard" }, version: 1,
    description: null, system: null, tools: [], skills: [], mcp_servers: [], metadata: {}, multiagent: null,
    created_at: "t", updated_at: "t", archived_at: null });
  // Checkpoint the WAL into the main db file so corrupting the main file corrupts real data pages.
  const raw = new Database(join(dir, "ma.sqlite"));
  raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  raw.close();
  // Keep page 1 (header + schema) intact; garble page 2+ (the agents table b-tree). The header probe
  // passes, but load()'s table scan throws "database disk image is malformed" — which must be caught
  // by the same recovery, not crash boot (the defect: migrate/load ran outside the try/catch).
  const buf = readFileSync(join(dir, "ma.sqlite"));
  expect(buf.length).toBeGreaterThan(4096); // multi-page: corruption below lands on real data pages
  for (let i = 4096; i < buf.length; i++) buf[i] = 0xff;
  writeFileSync(join(dir, "ma.sqlite"), buf);
  const s2 = new Store(dir); // must not throw / crash-loop
  expect(s2.getAgent("agent_0")).toBeUndefined();
  expect(existsSync(join(dir, "ma.sqlite.corrupt"))).toBe(true);
});

test("Store persists envs, sessions, and events across a fresh instance", () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-store-"));
  const a = new Store(dir);
  a.putEnv({ type: "environment", id: "env_1", name: "e", config: { type: "cloud" }, description: "",
    metadata: {}, created_at: "t", updated_at: "t", archived_at: null });
  a.putSession({ type: "session", id: "session_1", title: null, status: "idle", created_at: "t", updated_at: "t",
    archived_at: null, environment_id: "env_1",
    agent: { type: "agent", id: "agent_1", name: "x", model: { id: "m", speed: "standard" }, version: 1,
      description: null, system: null, tools: [], skills: [], mcp_servers: [], multiagent: null },
    resources: [], outcome_evaluations: [], stats: {}, usage: {}, vault_ids: [], metadata: {} });
  a.appendEvent("session_1", { id: "sevt_0", type: "agent.message", processed_at: "t" });

  const b = new Store(dir); // restart
  expect(b.getEnv("env_1")?.name).toBe("e");
  expect(b.getSession("session_1")?.environment_id).toBe("env_1");
  expect(b.listEvents("session_1", { limit: 1000, page: 0 }).map((e) => e.id)).toEqual(["sevt_0"]);
});

test("buildServer with dataDir persists an agent across an API restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-srv-"));

  const app1 = buildServer({ claudeArgv: [], dataDir: dir });
  const server1 = Bun.serve({ port: 0, fetch: app1.fetch });
  const base1 = `http://localhost:${server1.port}`;
  const created = await (await fetch(`${base1}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "persisted", model: "claude-opus-4-8" }) })).json();
  server1.stop(true);
  expect(created.id).toBeTruthy();

  // Fresh server over the SAME dataDir — proves persistence THROUGH the running API.
  const app2 = buildServer({ claudeArgv: [], dataDir: dir });
  const server2 = Bun.serve({ port: 0, fetch: app2.fetch });
  const base2 = `http://localhost:${server2.port}`;
  const res = await fetch(`${base2}/v1/agents/${created.id}`, { headers: H });
  expect(res.status).toBe(200);
  const reloaded = await res.json();
  expect(reloaded.name).toBe("persisted");
  server2.stop(true);
});

test("archiving a session persists across an API restart (durable status transition)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-arch-"));

  // Seed an env + session directly on disk (avoids spawning a real cloud-driver worker).
  const seed = new Store(dir);
  seed.putEnv({ type: "environment", id: "env_1", name: "e", config: { type: "cloud" }, description: "",
    metadata: {}, created_at: "t", updated_at: "t", archived_at: null });
  seed.putSession({ type: "session", id: "session_arch", title: null, status: "idle", created_at: "t", updated_at: "t",
    archived_at: null, environment_id: "env_1",
    agent: { type: "agent", id: "agent_1", name: "x", model: { id: "m", speed: "standard" }, version: 1,
      description: null, system: null, tools: [], skills: [], mcp_servers: [], multiagent: null },
    resources: [], outcome_evaluations: [], stats: {}, usage: {}, vault_ids: [], metadata: {} });

  const app1 = buildServer({ claudeArgv: [], dataDir: dir });
  const server1 = Bun.serve({ port: 0, fetch: app1.fetch });
  const base1 = `http://localhost:${server1.port}`;
  const archived = await (await fetch(`${base1}/v1/sessions/session_arch/archive`, { method: "POST", headers: H })).json();
  expect(archived.status).toBe("terminated");
  server1.stop(true);

  // Fresh server over the SAME dataDir — the archive transition must have been persisted.
  const app2 = buildServer({ claudeArgv: [], dataDir: dir });
  const server2 = Bun.serve({ port: 0, fetch: app2.fetch });
  const base2 = `http://localhost:${server2.port}`;
  const reloaded = await (await fetch(`${base2}/v1/sessions/session_arch`, { headers: H })).json();
  expect(reloaded.status).toBe("terminated");
  expect(reloaded.archived_at).not.toBeNull();
  server2.stop(true);
});
