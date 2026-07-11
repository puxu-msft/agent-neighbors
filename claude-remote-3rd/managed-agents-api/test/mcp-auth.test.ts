import { test, expect, afterEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";
import { mcpAuthGuard, constantTimeEqual, isLoopbackPeer } from "../mcp/auth";

// S4 P4 — /mcp auth (A6a) + network posture (F11/F12). Permissive-by-default: a tokenless loopback
// backend keeps working (initialize + tools/list). With MA_MCP_TOKEN set, EVERY request/method (not just
// initialize) must carry a matching Bearer or it's 401 — including a request bearing a valid session id.

// Env vars this suite toggles; always restored so a mis-set value can't leak into a sibling test.
const ENV_KEYS = ["MA_MCP_TOKEN", "MA_BIND", "MA_MCP_ALLOWED_ORIGINS", "MA_MCP_ALLOWED_HOSTS", "MA_MCP_MAX_CONNECTIONS"] as const;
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

// ─────────────────────────── unit: the guard fn ───────────────────────────

test("constantTimeEqual: equal strings match, unequal (incl. different length) do not", () => {
  expect(constantTimeEqual("s3cret", "s3cret")).toBe(true);
  expect(constantTimeEqual("s3cret", "s3creX")).toBe(false);
  expect(constantTimeEqual("s3cret", "s3cre")).toBe(false); // length guard — no throw
  expect(constantTimeEqual("", "")).toBe(true);
});

test("mcpAuthGuard: tokenless loopback passes (permissive default)", () => {
  delete process.env.MA_MCP_TOKEN;
  delete process.env.MA_BIND;
  expect(mcpAuthGuard(new Request("http://localhost/mcp", { method: "POST" }), false)).toBeUndefined();
});

test("mcpAuthGuard: token set + NON-loopback peer → missing/wrong Bearer → 401, correct → pass (every method)", () => {
  process.env.MA_MCP_TOKEN = "tok-abc";
  delete process.env.MA_BIND;
  const mk = (headers?: Record<string, string>, method = "POST") => new Request("http://localhost/mcp", { method, headers });
  expect(mcpAuthGuard(mk(), false)?.status).toBe(401); // no header
  expect(mcpAuthGuard(mk({ authorization: "Bearer wrong" }), false)?.status).toBe(401);
  expect(mcpAuthGuard(mk({ authorization: "Basic tok-abc" }), false)?.status).toBe(401); // wrong scheme
  expect(mcpAuthGuard(mk({ authorization: "Bearer tok-abc" }), false)).toBeUndefined();
  // enforced on GET + DELETE too (not initialize-only)
  expect(mcpAuthGuard(mk(undefined, "GET"), false)?.status).toBe(401);
  expect(mcpAuthGuard(mk({ authorization: "Bearer tok-abc" }, "DELETE"), false)).toBeUndefined();
});

test("mcpAuthGuard: token set + LOOPBACK-origin peer → EXEMPT (transparent-id callbacks are loopback, spec §3.2 m4)", () => {
  process.env.MA_MCP_TOKEN = "tok-abc";
  delete process.env.MA_BIND;
  const mk = (headers?: Record<string, string>) => new Request("http://localhost/mcp", { method: "POST", headers });
  // A loopback-origin request passes the gate WITHOUT presenting the shared admin token — the worker never
  // needs to hold it. (A non-loopback peer still must present it — asserted above.)
  expect(mcpAuthGuard(mk(), true)).toBeUndefined(); // no bearer, loopback → exempt
  expect(mcpAuthGuard(mk({ "x-ma-peer-session": "session_x" }), true)).toBeUndefined();
});

test("mcpAuthGuard: non-loopback bind + no token → 403 refused; a token flips it to the bearer check", () => {
  delete process.env.MA_MCP_TOKEN;
  process.env.MA_BIND = "0.0.0.0";
  expect(mcpAuthGuard(new Request("http://x/mcp", { method: "POST" }), false)?.status).toBe(403);
  // with a token, the non-loopback bind is allowed to serve /mcp — subject to the bearer check
  process.env.MA_MCP_TOKEN = "tok-net";
  expect(mcpAuthGuard(new Request("http://x/mcp", { method: "POST" }), false)?.status).toBe(401); // no bearer → 401 now, not 403
  expect(mcpAuthGuard(new Request("http://x/mcp", { method: "POST", headers: { authorization: "Bearer tok-net" } }), false)).toBeUndefined();
});

test("isLoopbackPeer: null/unresolvable peer is NOT loopback (FAIL-CLOSED — guards the m4 gate); covers IPv6-mapped", () => {
  expect(isLoopbackPeer(null)).toBe(false); // fail-closed: an unresolvable peer must require the token
  expect(isLoopbackPeer("")).toBe(false);
  expect(isLoopbackPeer("127.0.0.1")).toBe(true);
  expect(isLoopbackPeer("127.0.0.5")).toBe(true); // 127.0.0.0/8
  expect(isLoopbackPeer("::1")).toBe(true);
  expect(isLoopbackPeer("::ffff:127.0.0.1")).toBe(true); // IPv6-mapped IPv4 loopback (NOT covered by the bind isLoopback)
  expect(isLoopbackPeer("10.0.0.5")).toBe(false);
  expect(isLoopbackPeer("192.168.1.7")).toBe(false);
});

// ─────────────────────────── e2e: through buildServer /mcp ───────────────────────────

test("tokenless loopback: sdk Client completes initialize + tools/list (permissive default preserved)", async () => {
  delete process.env.MA_MCP_TOKEN;
  delete process.env.MA_BIND;
  const { app, server, base } = startBackend("p4-auth-none");
  const client = new Client({ name: "p4-none", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  try {
    await client.connect(transport);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("list_sessions");
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("token set + LOOPBACK client: EXEMPT end-to-end (m4) — a no-token loopback initialize completes; a correct-token client also works", async () => {
  process.env.MA_MCP_TOKEN = "sekret";
  delete process.env.MA_BIND;
  const { app, server, base } = startBackend("p4-auth-tok");
  try {
    // Transparent-id (§3.2 m4): the client here is loopback (Bun.serve on 127.0.0.1), so the real transport
    // peer is 127.0.0.1 → EXEMPT from the shared-token gate. A no-token loopback initialize COMPLETES (this
    // exercises the real server.requestIP peer-address path, which the unit test can't). The non-loopback
    // 401 path is covered by the unit test (peerIsLoopback=false).
    const noTok = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "0" } } }),
    });
    expect(noTok.status).toBe(200); // loopback → exempt, no token needed
    // A client presenting the correct token (redundant on loopback) also works — full handshake.
    const client = new Client({ name: "p4-tok", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: "Bearer sekret" } } });
    await client.connect(transport);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("list_sessions");
    await client.close();
  } finally {
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("token set + LOOPBACK client: a request bearing a valid mcp-session-id and NO token still passes (loopback exemption, m4)", async () => {
  process.env.MA_MCP_TOKEN = "sekret2";
  delete process.env.MA_BIND;
  const { app, server, base } = startBackend("p4-auth-sid");
  try {
    // Establish a real, valid session (loopback → exempt anyway; presenting the token is harmless).
    const client = new Client({ name: "p4-sid", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: "Bearer sekret2" } } });
    await client.connect(transport);
    const sid = transport.sessionId as string;
    expect(typeof sid).toBe("string");
    // A hand-rolled loopback request bearing that valid session id but NO token → 200 (loopback exemption).
    const noTok = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(noTok.status).toBe(200);
    // Same session id WITH the token → also 200.
    const withTok = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": sid, authorization: "Bearer sekret2" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(withTok.status).toBe(200);
    await client.close();
  } finally {
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("connection-map cap: initialize past MA_MCP_MAX_CONNECTIONS is refused 503 (DoS bound, no peer spawned)", async () => {
  delete process.env.MA_MCP_TOKEN;
  delete process.env.MA_BIND;
  process.env.MA_MCP_MAX_CONNECTIONS = "2";
  const { app, server, base } = startBackend("p4-conncap");
  const clients: Client[] = [];
  try {
    for (let i = 0; i < 2; i++) {
      const client = new Client({ name: `cc-${i}`, version: "0.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
      clients.push(client);
    }
    expect(app.mcp.sessions.size).toBe(2);
    // A 3rd raw initialize → 503 (refused); the map does not grow past the cap.
    const third = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "0" } } }),
    });
    expect(third.status).toBe(503);
    expect(app.mcp.sessions.size).toBe(2); // unchanged — no unbounded growth
  } finally {
    for (const c of clients) { try { await c.close(); } catch { /* best-effort */ } }
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("network posture: MA_BIND=0.0.0.0 + no token → /mcp refused (403); with a token → allowed", async () => {
  process.env.MA_BIND = "0.0.0.0";
  delete process.env.MA_MCP_TOKEN;
  const refused = startBackend("p4-net-refuse");
  try {
    const r = await fetch(`${refused.base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "0" } } }),
    });
    expect(r.status).toBe(403);
  } finally {
    await refused.app.shutdown();
    refused.server.stop(true);
  }
  // Same non-loopback bind, but WITH a token → the client connects fine.
  process.env.MA_MCP_TOKEN = "net-tok";
  const allowed = startBackend("p4-net-allow");
  try {
    const client = new Client({ name: "p4-net", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${allowed.base}/mcp`), { requestInit: { headers: { authorization: "Bearer net-tok" } } });
    await client.connect(transport);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("list_sessions");
    await client.close();
  } finally {
    await allowed.app.shutdown();
    allowed.server.stop(true);
  }
}, 15000);
