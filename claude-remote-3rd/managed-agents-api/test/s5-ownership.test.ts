import { test, expect, afterEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { buildServer } from "../routes/server";
import { readRuntime } from "../core/runtime";
import { seedWorker } from "./helpers/worker-caller";

// S5 P3 — the OWNERSHIP SEMANTICS: per-tree drive scope (D1), live depth derived at the chokepoint with the
// client `spawn_depth` STRIPPED (F1), tree_id inheritance (operator=fresh root, worker=inherit), and the
// reap respec (a worker-tree peer is EXEMPT from connection-close reap, F7/D4). Driven through the REAL
// buildServer /mcp co-mount against the $0 fake-claude echo fixture. Oracles are external: the engine's own
// store (ma:runtime depth/tree_id), the ownership map, and the fake's `echo:<text>` assistant emission.
//
// A "worker caller" is simulated (transparent-id) by SEEDING a store session whose ma:runtime carries the
// desired {tree_id, depth} (seedWorker) and connecting an sdk Client presenting that sid in the
// X-MA-Peer-Session header — resolveCaller then classifies the connection as that worker identity (resolved
// against the server's own runtime, never mcp-session-id-derived).

const ENV_KEYS = ["MA_MCP_MAX_DEPTH", "MA_MCP_TOKEN", "MA_BIND"] as const;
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
async function callText(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as any;
  return res.content?.[0]?.text as string;
}
const treeIdOf = (app: any, id: string) => readRuntime(app.store.getSession(id)!).tree_id;
const depthOf = (app: any, id: string) => readRuntime(app.store.getSession(id)!).depth;

// ─────────────────────────── per-tree drive scope (D1) ───────────────────────────

test("per-tree drive: a worker drives its in-tree descendant AND ancestor/root (allowed); a cross-tree session → 404; list_sessions shows the whole tree, not the cross-tree one", async () => {
  const { app, server, base } = startBackend("p3-tree-drive");
  const op = await connect(base, "operator"); // tokenless → operator
  try {
    // Operator spawns R → roots a FRESH tree T at depth 0.
    const R = (await callJson(op.client, "spawn_peer")).session_id as string;
    const T = treeIdOf(app, R) as string;
    expect(typeof T).toBe("string");
    expect(depthOf(app, R)).toBe(0);

    // Simulate a worker A in tree T at depth 1 (a child of R) calling back.
    seedWorker(app, "worker-A", T, 1);
    const a = await connect(base, "worker-A", "worker-A");
    // A spawns B → B INHERITS tree T at depth 2.
    const B = (await callJson(a.client, "spawn_peer")).session_id as string;
    expect(treeIdOf(app, B)).toBe(T);
    expect(depthOf(app, B)).toBe(2);

    // A drives B (its descendant, same tree) → allowed.
    const okB = await callJson(a.client, "send_and_wait", { session_id: B, text: "hi-b" });
    expect(okB.status).toBe("idle");
    expect(okB.text).toBe("echo:hi-b");
    // A drives R (its ancestor/root, same tree) → allowed even though R is operator-conn owned (per-tree
    // scope overrides per-connection for a worker).
    const okR = await callJson(a.client, "send_and_wait", { session_id: R, text: "hi-r" });
    expect(okR.status).toBe("idle");
    expect(okR.text).toBe("echo:hi-r");

    // Operator spawns C → a DIFFERENT tree U.
    const C = (await callJson(op.client, "spawn_peer")).session_id as string;
    const U = treeIdOf(app, C) as string;
    expect(U).not.toBe(T);
    // A driving C (cross-tree) → uniform not_found (no existence leak) on every drive/poll tool.
    expect(await callText(a.client, "send", { session_id: C, text: "x" })).toContain("not_found");
    expect(await callText(a.client, "tail_events", { session_id: C })).toContain("not_found");

    // list_sessions: A sees its WHOLE tree (R + B), NOT the cross-tree C.
    const idsA = (await callJson(a.client, "list_sessions")).data.map((s: any) => s.id);
    expect(idsA).toContain(R);
    expect(idsA).toContain(B);
    expect(idsA).not.toContain(C);

    await a.client.close();
  } finally {
    await op.client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 20000);

// ─────────────────────────── tree_id inheritance (operator=fresh, worker=inherit) ───────────────────────────

test("tree_id inheritance: an operator spawn mints a FRESH tree_id per peer; a worker spawn INHERITS the caller's tree_id", async () => {
  const { app, server, base } = startBackend("p3-tree-inherit");
  const op = await connect(base, "operator");
  try {
    // Two operator spawns → two DISTINCT fresh tree roots.
    const R1 = (await callJson(op.client, "spawn_peer")).session_id as string;
    const R2 = (await callJson(op.client, "spawn_peer")).session_id as string;
    const T1 = treeIdOf(app, R1) as string;
    const T2 = treeIdOf(app, R2) as string;
    expect(typeof T1).toBe("string");
    expect(T1).not.toBe(T2); // fresh per operator-spawned root

    // A worker in tree "TREE-X" spawns → the peer INHERITS "TREE-X" (not a fresh id).
    seedWorker(app, "worker-inh", "TREE-X", 0);
    const w = await connect(base, "worker-inh", "worker-inh");
    const child = (await callJson(w.client, "spawn_peer")).session_id as string;
    expect(treeIdOf(app, child)).toBe("TREE-X");
    await w.client.close();
  } finally {
    await op.client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 20000);

// ─────────────────────────── depth live + chokepoint + /v1 strip (F1) ───────────────────────────

test("depth live: a worker at depth D spawns a peer at depth D+1 (derived from the trusted identity, persisted in ma:runtime)", async () => {
  const { app, server, base } = startBackend("p3-depth-live");
  seedWorker(app, "w-D", "tree-D", 1);
  const w = await connect(base, "w-D", "w-D");
  try {
    const child = (await callJson(w.client, "spawn_peer")).session_id as string;
    expect(depthOf(app, child)).toBe(2); // caller depth 1 + 1
    await w.client.close();
  } finally {
    await app.shutdown();
    server.stop(true);
  }
}, 20000);

test("depth ceiling AT the chokepoint: a DIRECT createSessionInternal with a worker identity whose child would exceed MA_MCP_MAX_DEPTH is rejected (no client spawn_depth involved)", async () => {
  process.env.MA_MCP_MAX_DEPTH = "3";
  const { app, server, base } = startBackend("p3-depth-choke");
  try {
    const agent = await (await app.fetch(new Request(`${base}/v1/agents`, { method: "POST", body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }))).json();
    const env = await (await app.fetch(new Request(`${base}/v1/environments`, { method: "POST", body: JSON.stringify({ config: { type: "cloud" } }) }))).json();
    // A worker at depth 3 → child depth 4 > MAX 3 → rejected at the chokepoint, BEFORE any mint.
    const r = await app.createSession(
      { agent: agent.id, environment_id: env.id },
      { callbackCapable: true, callerIdentity: { kind: "worker", sessionId: "w3", depth: 3, treeId: "t3" } },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("max spawn depth");
    // A worker at depth 2 → child depth 3 == MAX 3 → allowed (boundary).
    const ok = await app.createSession(
      { agent: agent.id, environment_id: env.id },
      { callbackCapable: true, callerIdentity: { kind: "worker", sessionId: "w2", depth: 2, treeId: "t2" } },
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(depthOf(app, ok.session.id)).toBe(3);
  } finally {
    await app.shutdown();
    server.stop(true);
  }
}, 20000);

test("/v1 spawn_depth STRIP (F1): a POST /v1/sessions carrying a client spawn_depth is IGNORED — the created session is depth 0 (operator root)", async () => {
  const { app, server, base } = startBackend("p3-v1-strip");
  try {
    const agent = await (await app.fetch(new Request(`${base}/v1/agents`, { method: "POST", body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }))).json();
    const env = await (await app.fetch(new Request(`${base}/v1/environments`, { method: "POST", body: JSON.stringify({ config: { type: "cloud" } }) }))).json();
    // The client tries to inject spawn_depth:5 — it MUST be stripped (an untrusted body can't forge depth).
    const sess = await (await app.fetch(new Request(`${base}/v1/sessions`, { method: "POST", body: JSON.stringify({ agent: agent.id, environment_id: env.id, spawn_depth: 5 }) }))).json();
    const rt = JSON.parse(sess.metadata["ma:runtime"]);
    expect(rt.depth).toBe(0); // /v1 → operator → tree root at depth 0, client's 5 ignored
    // And a /v1 create is NOT callback-capable → no tree_id/parent (F3 regression intact alongside depth).
    expect(rt.tree_id).toBeUndefined();
    expect(rt.parent).toBeUndefined();
  } finally {
    await app.shutdown();
    server.stop(true);
  }
}, 20000);

// ─────────────────────────── reap respec (F7/D4) ───────────────────────────

test("reap respec: a worker's transport drop+reconnect (new mcp-session-id, SAME token/tree) does NOT archive its tree peers", async () => {
  const { app, server, base } = startBackend("p3-reap-exempt");
  seedWorker(app, "w-reap", "tree-reap", 0);
  const c1 = await connect(base, "w-reap-1", "w-reap");
  try {
    const B = (await callJson(c1.client, "spawn_peer")).session_id as string;
    expect(app.store.getSession(B)!.status).not.toBe("terminated");
    // Ownership is the worker-tree model (keyed by tree, not the transport connection).
    expect(app.mcp.ownership.ownerOf(B)).toEqual({ model: "worker-tree", treeId: "tree-reap", workerSessionId: "w-reap" });

    // Transport DROP: DELETE c1's connection → onclose → reapConnection. A worker-tree peer is EXEMPT.
    const sid1 = c1.transport.sessionId as string;
    const del = await fetch(`${base}/mcp`, { method: "DELETE", headers: { "mcp-session-id": sid1, "mcp-protocol-version": SUPPORTED_PROTOCOL_VERSIONS[0], "x-ma-peer-session": "w-reap" } });
    expect(del.status).toBeLessThan(300);
    await new Promise((r) => setTimeout(r, 80)); // let onclose land

    // B is NOT archived (reap respec) and its ownership is still held.
    expect(app.store.getSession(B)!.status).not.toBe("terminated");
    expect(app.mcp.ownership.has(B)).toBe(true);

    // RECONNECT with the SAME token → a NEW mcp-session-id, same tree → B is still driveable.
    const c2 = await connect(base, "w-reap-2", "w-reap");
    expect(c2.transport.sessionId).not.toBe(sid1);
    const ok = await callJson(c2.client, "send_and_wait", { session_id: B, text: "still-here" });
    expect(ok.status).toBe("idle");
    expect(ok.text).toBe("echo:still-here");
    await c2.client.close();
  } finally {
    try { await c1.client.close(); } catch { /* connection already deleted */ }
    await app.shutdown();
    server.stop(true);
  }
}, 20000);
