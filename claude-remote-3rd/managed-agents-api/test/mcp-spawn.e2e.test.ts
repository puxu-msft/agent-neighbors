import { test, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdirSync } from "node:fs";
import { buildServer } from "../routes/server";

// S4 P2 — the spawn_peer / create_agent / create_environment tools driven by an INDEPENDENT sdk MCP
// Client through the REAL buildServer /mcp co-mount, against the $0 fake-claude fixture. The oracle is
// external: the tool result JSON + the engine's own store (app.store) + the accounting seams
// (app.mcp.ownership / app.mcp.quota). No sdk↔sdk self-consistency — every assertion checks the tool's
// EFFECT on real engine state, not the tool's own echo.

async function startBackend(salt: string) {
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

/** Call a tool and parse its single JSON text-content block (the tools return JSON text). */
async function callJson(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as any;
  const t = res.content?.[0]?.text as string;
  return JSON.parse(t);
}

test("spawn_peer (no args) spawns a real cloud session that exists in the store — A6 spawn half", async () => {
  const { app, server, base } = await startBackend("p2-spawn");
  const { client, transport } = await connect(base, "spawner");
  try {
    const out = await callJson(client, "spawn_peer");
    const id = out.session_id as string;
    expect(typeof id).toBe("string");
    // The oracle: the engine's own store has a real session at that id (a cloud worker was spawned).
    const sess = app.store.getSession(id);
    expect(sess).toBeDefined();
    expect(sess!.type).toBe("session");
    // list_sessions (the P1 tool) also reflects it — engine state, end to end.
    const listed = await callJson(client, "list_sessions");
    expect(listed.data.map((s: any) => s.id)).toContain(id);
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("spawn_peer {cwd} threads the cwd into the created environment's config.cwd — A6c", async () => {
  const { app, server, base } = await startBackend("p2-cwd");
  const { client } = await connect(base, "spawner");
  try {
    const dir = "/tmp/ma-p2-cwd-fixture";
    mkdirSync(dir, { recursive: true }); // the cloud worker spawns claude with cwd=dir → it must exist
    const out = await callJson(client, "spawn_peer", { cwd: dir });
    const id = out.session_id as string;
    const sess = app.store.getSession(id)!;
    const env = app.store.getEnv(sess.environment_id)!;
    expect((env.config as any).cwd).toBe(dir);
    // permissive default: permission_mode is bypassPermissions unless overridden
    expect((env.config as any).permission_mode).toBe("bypassPermissions");
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("spawn_peer default permission_mode is bypassPermissions; an explicit mode overrides", async () => {
  const { app, server, base } = await startBackend("p2-perm");
  const { client } = await connect(base, "spawner");
  try {
    const out = await callJson(client, "spawn_peer", { permission_mode: "acceptEdits" });
    const sess = app.store.getSession(out.session_id)!;
    const env = app.store.getEnv(sess.environment_id)!;
    expect((env.config as any).permission_mode).toBe("acceptEdits");
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("spawn_peer {config:{type:'bridge'}} still mints a CLOUD peer — the cloud pin overrides a caller's config.type (ADV-5)", async () => {
  const { app, server, base } = await startBackend("p2-cloudpin");
  const { client } = await connect(base, "spawner");
  try {
    // A caller passing config.type:"bridge" must NOT flip the spawned peer to a bridge env (which would need
    // an injected rc-bridge engine and, absent one, 400). spawn_peer always mints a cloud peer.
    const out = await callJson(client, "spawn_peer", { config: { type: "bridge" } });
    const id = out.session_id as string;
    expect(typeof id).toBe("string");
    const sess = app.store.getSession(id)!;
    const env = app.store.getEnv(sess.environment_id)!;
    expect((env.config as any).type).toBe("cloud"); // the pin wins over the caller's bridge
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("spawn_peer records ownership (this connection) + reserves a quota slot; terminal releases both", async () => {
  const { app, server, base } = await startBackend("p2-acct");
  const { client, transport } = await connect(base, "spawner");
  try {
    const out = await callJson(client, "spawn_peer");
    const id = out.session_id as string;
    const mcpSid = transport.sessionId as string;
    // Ownership: the map records id → THIS connection's operator-conn model (S4 per-connection). A
    // tokenless (operator) spawner → operator-conn keyed by its mcp-session-id.
    expect(app.mcp.ownership.has(id)).toBe(true);
    expect(app.mcp.ownership.ownerOf(id)).toEqual({ model: "operator-conn", mcpSessionId: mcpSid });
    // Quota: the spawned session reserved (committed) a slot.
    expect(app.mcp.quota.mcpSpawned.has(id)).toBe(true);
    const before = app.mcp.quota.count();
    expect(before).toBeGreaterThanOrEqual(1);
    // Drive a terminate (archive) → the terminal-release hook fires → the slot + ownership are released.
    const archived = await app.fetch(new Request(`${base}/v1/sessions/${id}/archive`, { method: "POST" }));
    expect(archived.status).toBe(200);
    expect(app.mcp.quota.mcpSpawned.has(id)).toBe(false);
    expect(app.mcp.ownership.has(id)).toBe(false);
    expect(app.mcp.quota.count()).toBe(before - 1);
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("create_agent + create_environment mint ids usable by a subsequent explicit session create", async () => {
  const { app, server, base } = await startBackend("p2-mint");
  const { client } = await connect(base, "minter");
  try {
    const agent = await callJson(client, "create_agent", { model: "claude-opus-4-8", system: "be helpful" });
    mkdirSync("/tmp/ma-p2-mint", { recursive: true }); // the cloud worker spawns claude with this cwd
    const env = await callJson(client, "create_environment", { config: { type: "cloud", cwd: "/tmp/ma-p2-mint" } });
    expect(typeof agent.id).toBe("string");
    expect(typeof env.id).toBe("string");
    // Both are real store objects.
    expect(app.store.getAgent(agent.id)).toBeDefined();
    expect(app.store.getEnv(env.id)).toBeDefined();
    // And usable by an EXPLICIT /v1 session create (the ids interoperate with the HTTP path).
    const res = await app.fetch(new Request(`${base}/v1/sessions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }));
    expect(res.status).toBe(200);
    const created = await res.json();
    expect(created.agent.id).toBe(agent.id);
    expect(created.environment_id).toBe(env.id);
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("two connections spawn distinct peers; ownership attributes each to its own connection", async () => {
  const { app, server, base } = await startBackend("p2-own2");
  const a = await connect(base, "peer-a");
  const b = await connect(base, "peer-b");
  try {
    const outA = await callJson(a.client, "spawn_peer");
    const outB = await callJson(b.client, "spawn_peer");
    expect(outA.session_id).not.toBe(outB.session_id);
    expect(app.mcp.ownership.ownerOf(outA.session_id)).toEqual({ model: "operator-conn", mcpSessionId: a.transport.sessionId });
    expect(app.mcp.ownership.ownerOf(outB.session_id)).toEqual({ model: "operator-conn", mcpSessionId: b.transport.sessionId });
    expect(a.transport.sessionId).not.toBe(b.transport.sessionId);
  } finally {
    await a.client.close();
    await b.client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);
