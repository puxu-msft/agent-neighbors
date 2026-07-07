import { test, expect, afterEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { buildServer } from "../routes/server";

// S4 P4 — owner-disconnect + idle-TTL reap (NEW-1, §3a). When a connection closes (DELETE / SSE abort /
// idle-TTL evict), the non-terminal peers it spawned are archived (child freed, quota slot released,
// ownership dropped). MA_MCP_KEEP_ORPHANS=1 opts out (peer left resumable, accounting released). Oracle:
// the engine's own store status + the accounting seams.

const ENV_KEYS = ["MA_MCP_KEEP_ORPHANS", "MA_MCP_SESSION_TTL_MS"] as const;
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
  return JSON.parse(res.content?.[0]?.text as string).session_id as string;
}

test("owner disconnect (DELETE): the connection's owned peers are archived + their quota slots freed", async () => {
  delete process.env.MA_MCP_KEEP_ORPHANS;
  const { app, server, base } = startBackend("p4reap-del");
  const { client, transport } = await connect(base, "owner");
  try {
    const id1 = await spawn(client);
    const id2 = await spawn(client);
    const sid = transport.sessionId as string;
    expect(app.mcp.quota.mcpSpawned.size).toBe(2);
    expect(app.store.getSession(id1)!.status).not.toBe("terminated");

    // Explicit DELETE terminates the mcp connection → onclose → reap its owned peers.
    const del = await fetch(`${base}/mcp`, { method: "DELETE", headers: { "mcp-session-id": sid, "mcp-protocol-version": SUPPORTED_PROTOCOL_VERSIONS[0] } });
    expect(del.status).toBeLessThan(300);
    await new Promise((r) => setTimeout(r, 50)); // let onclose + terminateLive land

    // Both owned peers archived (terminated), quota + ownership drained (not spawn-dead — a clean archive).
    expect(app.store.getSession(id1)!.status).toBe("terminated");
    expect(app.store.getSession(id2)!.status).toBe("terminated");
    expect(app.mcp.quota.mcpSpawned.size).toBe(0);
    expect(app.mcp.ownership.has(id1)).toBe(false);
    expect(app.mcp.ownership.has(id2)).toBe(false);
  } finally {
    try { await client.close(); } catch { /* already terminated */ }
    await app.shutdown();
    server.stop(true);
  }
}, 20000);

test("MA_MCP_KEEP_ORPHANS=1: a disconnect does NOT archive the peer, but releases its accounting", async () => {
  process.env.MA_MCP_KEEP_ORPHANS = "1";
  const { app, server, base } = startBackend("p4reap-keep");
  const { client, transport } = await connect(base, "owner-keep");
  try {
    const id = await spawn(client);
    const sid = transport.sessionId as string;
    expect(app.mcp.quota.mcpSpawned.size).toBe(1);

    const del = await fetch(`${base}/mcp`, { method: "DELETE", headers: { "mcp-session-id": sid, "mcp-protocol-version": SUPPORTED_PROTOCOL_VERSIONS[0] } });
    expect(del.status).toBeLessThan(300);
    await new Promise((r) => setTimeout(r, 50));

    // The peer is NOT terminated (left resumable) — but its accounting is released (uncounted + unowned).
    expect(app.store.getSession(id)!.status).not.toBe("terminated");
    expect(app.mcp.quota.mcpSpawned.has(id)).toBe(false);
    expect(app.mcp.ownership.has(id)).toBe(false);
  } finally {
    try { await client.close(); } catch { /* connection already deleted */ }
    await app.shutdown();
    server.stop(true);
  }
}, 20000);

test("idle-TTL eviction runs the same reap: an abandoned owner's peers are archived on next access", async () => {
  delete process.env.MA_MCP_KEEP_ORPHANS;
  const { app, server, base } = startBackend("p4reap-ttl");
  const { client, transport } = await connect(base, "abandoner");
  try {
    const id = await spawn(client);
    const sid = transport.sessionId as string;
    expect(app.mcp.quota.mcpSpawned.size).toBe(1);
    // Age the mcp session well past the TTL, deterministically (no wall-clock race).
    app.mcp.sessions.get(sid)!.lastSeen = 0;
    // A fresh unrelated initialize triggers the lazy sweep → the aged session is evicted AND reaped.
    const fresh = new Client({ name: "ttl-trigger", version: "0.0.0" });
    const t2 = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
    await fresh.connect(t2);
    await new Promise((r) => setTimeout(r, 50)); // let terminateLive land
    expect(app.mcp.sessions.has(sid)).toBe(false); // aged session swept
    expect(app.store.getSession(id)!.status).toBe("terminated"); // its owned peer reaped
    expect(app.mcp.quota.mcpSpawned.size).toBe(0);
    await fresh.close();
  } finally {
    try { await client.close(); } catch { /* transport already reaped */ }
    await app.shutdown();
    server.stop(true);
  }
}, 20000);
