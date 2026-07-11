import { test, expect, afterEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";
import { seedWorker } from "./helpers/worker-caller";
import type { SessionObj, SessionStatus } from "../core/types";

// S5 P3-m2 — list_sessions must owner/tree-filter the FULL status-filtered store set BEFORE paging. The
// store keeps terminated sessions, so the accumulated row count exceeds the 1000 live cap over time; the
// old tool fetched at most the first 1000 store rows THEN applied the owner filter, so a caller's OWNED
// session sitting past store-row 1000 was invisible. This exercises the fix through the REAL buildServer
// /mcp co-mount with a minted worker token (per-tree scope via treeIdOf → ma:runtime tree_id). Sessions are
// injected cheaply with store.putSession (no real spawn); the tree_id is the only scope input that matters.

const ENV_KEYS = ["MA_MCP_TOKEN", "MA_BIND"] as const;
const saved: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) saved[k] = process.env[k];
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function startBackend(salt: string) {
  delete process.env.MA_MCP_TOKEN; // permissive tokenless-loopback default (a worker Bearer still resolves)
  delete process.env.MA_BIND;
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  return { app, server, base: `http://localhost:${server.port}` };
}

async function connect(base: string, name: string, peerSession?: string) {
  const client = new Client({ name, version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`${base}/mcp`),
    peerSession ? { requestInit: { headers: { "x-ma-peer-session": peerSession } } } : undefined,
  );
  await client.connect(transport);
  return { client, transport };
}

async function callJson(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as any;
  return JSON.parse(res.content?.[0]?.text as string);
}

// A minimal store-injectable SessionObj carrying an ma:runtime tree_id (the per-tree scope oracle).
function fakeSession(id: string, treeId: string, status: SessionStatus): SessionObj {
  return {
    type: "session",
    id,
    title: null,
    status,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    archived_at: null,
    environment_id: "env-x",
    agent: { id: "agent-x", model: "claude-opus-4-8" } as any,
    resources: [],
    outcome_evaluations: [],
    stats: {},
    usage: {},
    vault_ids: [],
    metadata: { "ma:runtime": JSON.stringify({ tree_id: treeId }) },
  };
}

test("list_sessions includes a caller's OWNED session past store-row 1000 (owner-filter over the FULL set, then page)", async () => {
  const { app, server, base } = startBackend("p3-m2-fullset");
  const TREE = "tree-owned";
  const OTHER = "tree-other";
  try {
    // 1001 cross-tree filler rows FIRST → they occupy store rows 1..1001 (past the old 1000 fetch cap).
    for (let i = 0; i < 1001; i++) app.store.putSession(fakeSession(`filler-${i}`, OTHER, "idle"));
    // Then the caller's OWNED sessions — all sit at store position > 1000 (the regression window):
    //   OWN_IDLE_A / OWN_IDLE_B (status idle) and OWN_TERM (status terminated, still kept in the store).
    app.store.putSession(fakeSession("OWN_IDLE_A", TREE, "idle"));
    app.store.putSession(fakeSession("OWN_IDLE_B", TREE, "idle"));
    app.store.putSession(fakeSession("OWN_TERM", TREE, "terminated"));

    seedWorker(app, "worker-fullset", TREE, 0);
    const w = await connect(base, "worker-fullset", "worker-fullset");

    // (a) Regression: the worker sees ALL its owned sessions even though every one is past store-row 1000.
    //     Transparent-id: the seeded worker session (worker-fullset, tree TREE, status running) is itself in
    //     its own tree, so it legitimately appears in its own list too.
    const all = (await callJson(w.client, "list_sessions")).data.map((s: any) => s.id).sort();
    expect(all).toEqual(["OWN_IDLE_A", "OWN_IDLE_B", "OWN_TERM", "worker-fullset"]);

    // (b) Scope unchanged: NOT one of the 1001 cross-tree fillers leaks in even though they're now in the
    //     full candidate set the filter runs over.
    expect(all.some((id: string) => id.startsWith("filler-"))).toBe(false);

    // (c) Status filter still applies over the owned set (terminated excluded, both idle included).
    const idle = (await callJson(w.client, "list_sessions", { status: "idle" })).data.map((s: any) => s.id).sort();
    expect(idle).toEqual(["OWN_IDLE_A", "OWN_IDLE_B"]);

    // (d) Paging over the OWNED slice: one idle per page, disjoint, together the whole owned-idle set.
    const p0 = (await callJson(w.client, "list_sessions", { status: "idle", limit: 1, page: 0 })).data.map((s: any) => s.id);
    const p1 = (await callJson(w.client, "list_sessions", { status: "idle", limit: 1, page: 1 })).data.map((s: any) => s.id);
    expect(p0.length).toBe(1);
    expect(p1.length).toBe(1);
    expect(new Set([...p0, ...p1])).toEqual(new Set(["OWN_IDLE_A", "OWN_IDLE_B"]));

    await w.client.close();
  } finally {
    await app.shutdown();
    server.stop(true);
  }
}, 20000);
