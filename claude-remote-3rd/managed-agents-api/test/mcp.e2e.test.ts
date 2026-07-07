import { test, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { buildServer } from "../routes/server";

// S4 P1 — the HTTP MCP face co-mounted at /mcp. Every tier drives the REAL buildServer
// app over a real loopback Bun.serve (NOT a bare serve, NOT ma-api's own fetch caller),
// so the transport passes THROUGH handle()/route() — which is what proves the F9 header
// fix (the x-request-id mutation must not break the streaming MCP Response).

const H = { "content-type": "application/json" };

/** Stand up the real app on a loopback port + seed one session via the /v1 API. Returns
 * the app, the base URL, and the seeded session id so a tier can assert list_sessions
 * actually reflects engine state. */
async function startBackend(salt: string) {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  const agent = (await (await app.fetch(new Request(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }))).json()) as any;
  const env = (await (await app.fetch(new Request(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) }))).json()) as any;
  const session = (await (await app.fetch(new Request(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }))).json()) as any;
  return { app, server, base, sessionId: session.id as string };
}

// ───────────────────────── Tier (a): sdk-client oracle ─────────────────────────
// An INDEPENDENT sdk Client + StreamableHTTPClientTransport is the fidelity oracle:
// if it completes initialize + tools/list + tools/call THROUGH the real wrapper, the
// wire is compatible AND F9 holds (the header mutation didn't break the stream).
test("(a) sdk Client completes initialize + tools/list + tools/call list_sessions through buildServer", async () => {
  const { server, base, sessionId } = await startBackend("mcp-a");
  const client = new Client({ name: "p1-oracle", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  try {
    await client.connect(transport); // initialize handshake
    expect(typeof transport.sessionId).toBe("string");
    expect((transport.sessionId as string).length).toBeGreaterThan(0);

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name);
    expect(names).toContain("list_sessions");

    // S4 P3 (F7): list_sessions is SCOPED to sessions THIS connection spawned. Spawn one via the
    // client so it's owned + visible; the /v1-seeded session (spawned out-of-band, owned by no MCP
    // connection) must NOT appear — proving the scoping, not just that the tool returns something.
    const spawned = (await client.callTool({ name: "spawn_peer", arguments: {} })) as any;
    const ownedId = JSON.parse(spawned.content[0].text).session_id as string;

    const called = (await client.callTool({ name: "list_sessions", arguments: {} })) as any;
    const outText = called.content?.[0]?.text as string;
    // The tool returns the engine's session list as JSON text — assert it reflects the OWNED
    // session (behavior, not a byte-pinned template) and hides the unowned /v1-seeded one.
    const parsed = JSON.parse(outText);
    expect(Array.isArray(parsed.data)).toBe(true);
    expect(parsed.data.map((s: any) => s.id)).toContain(ownedId);
    expect(parsed.data.map((s: any) => s.id)).not.toContain(sessionId); // unowned → not leaked

    // status filter narrows: the owned session is idle → filtering to "terminated" is empty.
    const none = (await client.callTool({ name: "list_sessions", arguments: { status: "terminated" } })) as any;
    expect(JSON.parse(none.content[0].text).data.length).toBe(0);
  } finally {
    await client.close();
    server.stop(true);
  }
}, 15000);

// ───────────────────────── Tier (b): raw JSON-RPC oracle (W1) ─────────────────────────
// A GENUINELY hand-rolled client — our own fetch POST with hand-built JSON-RPC envelopes
// and an SSE event:/data: parse — asserts against MCP-SPEC constants (never sdk↔sdk).

/** Parse an SSE body into the JSON payloads of its `data:` lines. Also returns whether the
 * framing was spec-shaped (had an `event:` line and at least one `data:` line). */
function parseSse(body: string): { events: any[]; framed: boolean } {
  const hasEventLine = /^event:/m.test(body);
  const dataLines = body.split(/\r?\n/).filter((l) => l.startsWith("data:"));
  const events = dataLines.map((l) => JSON.parse(l.slice("data:".length).trim()));
  return { events, framed: hasEventLine && dataLines.length > 0 };
}

async function rawPost(url: string, body: unknown, extra: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...extra },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { res, text };
}

test("(b) hand-rolled JSON-RPC client initializes + lists tools; asserts against MCP-spec constants", async () => {
  const { server, base } = await startBackend("mcp-b");
  try {
    // 1) initialize — no session id yet. The server mints one (header) and streams the result.
    const initReq = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS[0],
        capabilities: {},
        clientInfo: { name: "p1-raw", version: "0.0.0" },
      },
    };
    const { res: initRes, text: initText } = await rawPost(`${base}/mcp`, initReq);
    expect(initRes.status).toBe(200);

    // MCP-spec: an mcp-session-id response header must be present (stateful transport).
    const sid = initRes.headers.get("mcp-session-id");
    expect(typeof sid).toBe("string");
    expect((sid as string).length).toBeGreaterThan(0);

    // SSE framing is spec-shaped (event:/data:), and the negotiated protocolVersion is a
    // version the SPEC (sdk's SUPPORTED_PROTOCOL_VERSIONS) recognizes — an INDEPENDENT oracle.
    const { events, framed } = parseSse(initText);
    expect(framed).toBe(true);
    const initResult = events.find((e) => e.id === 1)?.result;
    expect(initResult).toBeDefined();
    expect(SUPPORTED_PROTOCOL_VERSIONS).toContain(initResult.protocolVersion);
    expect(initResult.serverInfo?.name).toBe("managed-agents-api");

    // 2) notifications/initialized — completes the handshake (202, no body).
    const notifRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sid as string,
        "mcp-protocol-version": initResult.protocolVersion,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notifRes.status).toBe(202);

    // 3) tools/list — bearing the session id + negotiated protocol version.
    const { res: listRes, text: listText } = await rawPost(`${base}/mcp`, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { "mcp-session-id": sid as string, "mcp-protocol-version": initResult.protocolVersion });
    expect(listRes.status).toBe(200);
    const { events: listEvents, framed: listFramed } = parseSse(listText);
    expect(listFramed).toBe(true);
    const tools = listEvents.find((e) => e.id === 2)?.result?.tools ?? [];
    expect(tools.map((t: any) => t.name)).toContain("list_sessions");
  } finally {
    server.stop(true);
  }
}, 15000);

// ───────────────────────── Tier (c): lifecycle ─────────────────────────
test("(c) two concurrent sdk clients get distinct session ids; DELETE/close evicts; unknown id → 404", async () => {
  const { app, server, base } = await startBackend("mcp-c");
  const clientA = new Client({ name: "p1-a", version: "0.0.0" });
  const clientB = new Client({ name: "p1-b", version: "0.0.0" });
  const tA = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  const tB = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  try {
    await clientA.connect(tA);
    await clientB.connect(tB);
    const sidA = tA.sessionId as string;
    const sidB = tB.sessionId as string;
    // distinct per-client mcp session ids (per-client scoping)
    expect(sidA).not.toBe(sidB);
    expect(app.mcp.sessions.has(sidA)).toBe(true);
    expect(app.mcp.sessions.has(sidB)).toBe(true);

    // both can tools/list independently
    expect((await clientA.listTools()).tools.map((t) => t.name)).toContain("list_sessions");
    expect((await clientB.listTools()).tools.map((t) => t.name)).toContain("list_sessions");

    // An explicit DELETE bearing A's session id → the transport terminates the session →
    // onclose → removed from the map (the client-close teardown contract).
    const del = await fetch(`${base}/mcp`, {
      method: "DELETE",
      headers: { "mcp-session-id": sidA, "mcp-protocol-version": SUPPORTED_PROTOCOL_VERSIONS[0] },
    });
    expect(del.status).toBeLessThan(300); // 200/204 — session terminated
    await new Promise((r) => setTimeout(r, 20)); // let onclose land
    expect(app.mcp.sessions.has(sidA)).toBe(false);
    expect(app.mcp.sessions.has(sidB)).toBe(true); // B untouched

    // A POST bearing the now-evicted (unknown) session id → 404, NEVER a silently-minted server.
    const gone = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": sidA },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }),
    });
    expect(gone.status).toBe(404);
  } finally {
    try { await clientA.close(); } catch { /* already terminated */ }
    try { await clientB.close(); } catch { /* already closing */ }
    server.stop(true);
  }
}, 15000);

// Idle-TTL eviction: a session whose lastSeen has aged past MA_MCP_SESSION_TTL_MS is swept
// on the next /mcp access. Aged deterministically via the exposed map (no wall-clock race).
test("(c') idle session past the TTL is evicted on next access", async () => {
  const { app, server, base } = await startBackend("mcp-ttl");
  const client = new Client({ name: "p1-ttl", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  try {
    await client.connect(transport);
    const sid = transport.sessionId as string;
    expect(app.mcp.sessions.has(sid)).toBe(true);
    // Age it well past the default 30m TTL, deterministically.
    app.mcp.sessions.get(sid)!.lastSeen = 0;
    // A fresh unrelated initialize (no session id) triggers the lazy sweep → the aged one is evicted.
    const fresh = new Client({ name: "p1-ttl2", version: "0.0.0" });
    const t2 = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
    await fresh.connect(t2);
    expect(app.mcp.sessions.has(sid)).toBe(false); // aged session swept
    await fresh.close();
  } finally {
    try { await client.close(); } catch { /* transport already reaped by sweep */ }
    server.stop(true);
  }
}, 15000);
