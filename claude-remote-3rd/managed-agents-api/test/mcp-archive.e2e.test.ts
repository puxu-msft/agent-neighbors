import { test, expect, afterEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";
import { seedWorker } from "./helpers/worker-caller";
import { readRuntime } from "../core/runtime";

// A6 — the ownership-checked `archive` MCP tool. The clean lifecycle-close counterpart to spawn_peer: a
// caller can deterministically tear down a peer it owns (frees the child + releases the quota slot + drops
// ownership + emits the terminal), instead of waiting for idle/hibernate-TTL or reaching the ownership-
// UNchecked /v1 archive. Mirrors interrupt's shape (ownershipDenied guard → ctx.archiveSession). Driven by
// an INDEPENDENT sdk MCP Client through the REAL buildServer /mcp co-mount against the $0 fake-claude
// fixture. Oracles are external: the engine's own store status + the accounting seams (quota/ownership).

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
async function callText(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as any;
  return res.content?.[0]?.text as string;
}

// ─────────────────────────── operator per-connection archive ───────────────────────────

test("an operator archives its own peer: the session reaches terminal + its quota slot is freed + ownership dropped", async () => {
  const { app, server, base } = startBackend("a6-op-archive");
  const { client } = await connect(base, "owner");
  try {
    const id = (await callJson(client, "spawn_peer")).session_id as string;
    expect(app.store.getSession(id)!.status).not.toBe("terminated");
    expect(app.mcp.quota.mcpSpawned.has(id)).toBe(true);
    expect(app.mcp.ownership.has(id)).toBe(true);
    const before = app.mcp.quota.count();

    const r = await callJson(client, "archive", { session_id: id });
    expect(r.status).toBe("archived");
    expect(r.session_id).toBe(id);

    // The peer is terminated (child freed), its quota slot released, its ownership dropped.
    expect(app.store.getSession(id)!.status).toBe("terminated");
    expect(app.mcp.quota.mcpSpawned.has(id)).toBe(false);
    expect(app.mcp.quota.count()).toBe(before - 1);
    expect(app.mcp.ownership.has(id)).toBe(false);
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("archive is ownership-checked: a cross-connection archive → not_found, with NO effect on the target", async () => {
  const { app, server, base } = startBackend("a6-cross");
  const a = await connect(base, "owner-a");
  const b = await connect(base, "intruder-b");
  try {
    const idA = (await callJson(a.client, "spawn_peer")).session_id as string;

    // B (which did NOT spawn idA) is rejected with the uniform not_found (no existence leak) — and idA is untouched.
    expect(await callText(b.client, "archive", { session_id: idA })).toContain("not_found");
    expect(app.store.getSession(idA)!.status).not.toBe("terminated");
    expect(app.mcp.ownership.has(idA)).toBe(true);
    expect(app.mcp.quota.mcpSpawned.has(idA)).toBe(true);

    // An unknown session id (never existed) → the SAME not_found (the ownership guard covers absence too).
    expect(await callText(a.client, "archive", { session_id: "session_does_not_exist" })).toContain("not_found");

    // The real owner CAN archive it.
    const ok = await callJson(a.client, "archive", { session_id: idA });
    expect(ok.status).toBe("archived");
    expect(app.store.getSession(idA)!.status).toBe("terminated");
  } finally {
    await a.client.close();
    await b.client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

// ─────────────────────────── worker per-tree archive (dual model) ───────────────────────────

test("per-tree archive: a worker archives a tree sibling it owns-by-tree (allowed); a cross-tree peer → not_found", async () => {
  const { app, server, base } = startBackend("a6-tree");
  const op = await connect(base, "operator"); // tokenless → operator
  try {
    // Operator spawns R → roots a FRESH tree T at depth 0.
    const R = (await callJson(op.client, "spawn_peer")).session_id as string;
    const T = readRuntime(app.store.getSession(R)!).tree_id as string;
    expect(typeof T).toBe("string");

    // Simulate a worker A in tree T (a child of R) calling back; A spawns B → B INHERITS tree T.
    seedWorker(app, "worker-A", T, 1);
    const a = await connect(base, "worker-A", "worker-A");
    const B = (await callJson(a.client, "spawn_peer")).session_id as string;
    expect(readRuntime(app.store.getSession(B)!).tree_id).toBe(T);

    // Operator spawns C → a DIFFERENT tree U.
    const C = (await callJson(op.client, "spawn_peer")).session_id as string;
    const U = readRuntime(app.store.getSession(C)!).tree_id as string;
    expect(U).not.toBe(T);

    // A archives its in-tree sibling B (allowed — per-tree scope), which terminates B + frees its slot.
    const okB = await callJson(a.client, "archive", { session_id: B });
    expect(okB.status).toBe("archived");
    expect(app.store.getSession(B)!.status).toBe("terminated");
    expect(app.mcp.quota.mcpSpawned.has(B)).toBe(false);

    // A archives the cross-tree C → uniform not_found (no existence leak), C untouched.
    expect(await callText(a.client, "archive", { session_id: C })).toContain("not_found");
    expect(app.store.getSession(C)!.status).not.toBe("terminated");

    // A archives its ancestor/root R (same tree, though operator-conn owned) → allowed (per-tree overrides per-conn).
    const okR = await callJson(a.client, "archive", { session_id: R });
    expect(okR.status).toBe("archived");
    expect(app.store.getSession(R)!.status).toBe("terminated");

    await a.client.close();
  } finally {
    await op.client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 20000);
