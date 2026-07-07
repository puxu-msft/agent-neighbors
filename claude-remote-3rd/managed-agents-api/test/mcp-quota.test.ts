import { test, expect, afterEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";
import { createQuota } from "../mcp/quota";

// S4 P4 — LAYERED spawn-quota enforcement (A6q, F3/#2). Two caps: a global backend ceiling
// (MA_MCP_SPAWN_QUOTA, churn-proof) and a per-connection sub-cap (MA_MCP_SPAWN_QUOTA_PER_CONN). reserve()
// returns which cap was hit; spawn_peer surfaces it loudly. Oracle: the tool's EFFECT on the store +
// accounting seams (never sdk↔sdk self-consistency).

const ENV_KEYS = ["MA_MCP_SPAWN_QUOTA", "MA_MCP_SPAWN_QUOTA_PER_CONN"] as const;
const saved: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) saved[k] = process.env[k];
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function startBackend(salt: string) {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  return { app, server, base: `http://localhost:${server.port}` };
}
async function connect(base: string, name: string) {
  const client = new Client({ name, version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  await client.connect(transport);
  return { client, transport };
}
async function spawn(client: Client) {
  const res = (await client.callTool({ name: "spawn_peer", arguments: {} })) as any;
  return res.content?.[0]?.text as string;
}

// ─────────────────────────── unit: layered reserve() ───────────────────────────

test("reserve: per-conn sub-cap rejects the N+1 for that conn while another conn still has budget", () => {
  process.env.MA_MCP_SPAWN_QUOTA = "100"; // global out of the way
  process.env.MA_MCP_SPAWN_QUOTA_PER_CONN = "2";
  const q = createQuota();
  expect(q.reserve("conn_a").ok).toBe(true); q.commit("s1", "conn_a");
  expect(q.reserve("conn_a").ok).toBe(true); q.commit("s2", "conn_a");
  const over = q.reserve("conn_a"); // conn_a at its budget of 2
  expect(over.ok).toBe(false);
  if (!over.ok) expect(over.which).toBe("per_conn");
  // a DIFFERENT conn is unaffected (its own tally is 0)
  expect(q.reserve("conn_b").ok).toBe(true);
});

test("reserve: global cap rejects even when each conn is under its per-conn budget (churn-proof)", () => {
  process.env.MA_MCP_SPAWN_QUOTA = "2";
  process.env.MA_MCP_SPAWN_QUOTA_PER_CONN = "8"; // per-conn generous — the global ceiling must bite
  const q = createQuota();
  expect(q.reserve("conn_a").ok).toBe(true); q.commit("s1", "conn_a");
  expect(q.reserve("conn_b").ok).toBe(true); q.commit("s2", "conn_b");
  // conn_c is fresh (per-conn tally 0) yet the GLOBAL cap (2 committed) rejects it.
  const over = q.reserve("conn_c");
  expect(over.ok).toBe(false);
  if (!over.ok) expect(over.which).toBe("global");
  // a re-initialize churn (yet another fresh conn) STILL hits the global cap.
  const churn = q.reserve("conn_d_churn");
  expect(churn.ok).toBe(false);
  if (!churn.ok) expect(churn.which).toBe("global");
});

test("reserve: release frees both the global count and the owning conn's tally", () => {
  process.env.MA_MCP_SPAWN_QUOTA = "100";
  process.env.MA_MCP_SPAWN_QUOTA_PER_CONN = "1";
  const q = createQuota();
  q.reserve("conn_a"); q.commit("s1", "conn_a");
  expect(q.reserve("conn_a").ok).toBe(false); // at budget
  q.release("s1"); // terminal
  expect(q.perConnCount("conn_a")).toBe(0);
  expect(q.reserve("conn_a").ok).toBe(true); // budget freed
});

test("reserve: an explicit MA_MCP_SPAWN_QUOTA=0 is HONORED as forbid-all (not a silent fallback to 32)", () => {
  process.env.MA_MCP_SPAWN_QUOTA = "0";
  delete process.env.MA_MCP_SPAWN_QUOTA_PER_CONN;
  const q = createQuota();
  const r = q.reserve("conn_a");
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.which).toBe("global");
});

// ─────────────────────────── e2e: through spawn_peer ───────────────────────────

test("per-conn N+1: the N+1 spawn_peer on one connection is rejected with the per_conn message", async () => {
  process.env.MA_MCP_SPAWN_QUOTA = "100";
  process.env.MA_MCP_SPAWN_QUOTA_PER_CONN = "2";
  const { app, server, base } = startBackend("p4q-perconn");
  const { client } = await connect(base, "greedy");
  try {
    expect(JSON.parse(await spawn(client)).session_id).toBeDefined();
    expect(JSON.parse(await spawn(client)).session_id).toBeDefined();
    const denied = await spawn(client); // the 3rd — over this conn's budget of 2
    expect(denied).toContain("[spawn_peer denied]");
    expect(denied).toContain("per-connection");
    // the two accepted spawns really exist; the denied one minted nothing (count stayed at 2).
    expect(app.mcp.quota.mcpSpawned.size).toBe(2);
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 20000);

test("global cap: spawns across SEVERAL connections past the global cap are rejected with the global message (each under its per-conn budget)", async () => {
  process.env.MA_MCP_SPAWN_QUOTA = "2";
  process.env.MA_MCP_SPAWN_QUOTA_PER_CONN = "8"; // generous per-conn → only the global ceiling can bite
  const { app, server, base } = startBackend("p4q-global");
  const a = await connect(base, "ga");
  const b = await connect(base, "gb");
  const c = await connect(base, "gc");
  try {
    expect(JSON.parse(await spawn(a.client)).session_id).toBeDefined();
    expect(JSON.parse(await spawn(b.client)).session_id).toBeDefined();
    // c is a distinct connection under its own per-conn budget, but the GLOBAL cap (2) is full.
    const denied = await spawn(c.client);
    expect(denied).toContain("[spawn_peer denied]");
    expect(denied).toContain("global");
    expect(app.mcp.quota.mcpSpawned.size).toBe(2);
  } finally {
    await a.client.close(); await b.client.close(); await c.client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 20000);
