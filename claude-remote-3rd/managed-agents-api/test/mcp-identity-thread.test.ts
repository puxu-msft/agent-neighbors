import { test, expect, afterEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";
import type { Caller } from "../mcp/auth";
import { seedWorker } from "./helpers/worker-caller";

// S5 P1 Deliverable 3 — thread the RESOLVED identity to the tool handler via the sdk `authInfo` seam,
// re-resolved EVERY request from the NON-SECRET X-MA-Peer-Session id against the server's own runtime,
// NEVER `mcp-session-id`-derived. The oracle is a server-side observation of the Caller the handler actually
// saw (`app.mcp.observeToolCalls`), independent of any tool output. Runs tokenless-loopback (MA_MCP_TOKEN
// unset) — the permissive default — so a worker's identity header both passes the access gate AND resolves
// to its worker identity (the #1 decoupling fix, end-to-end).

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
  delete process.env.MA_MCP_TOKEN; // permissive tokenless-loopback default
  delete process.env.MA_BIND;
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  return { app, server, base: `http://localhost:${server.port}` };
}

const connect = async (base: string, peerSession?: string) => {
  const client = new Client({ name: "p1", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`${base}/mcp`),
    peerSession ? { requestInit: { headers: { "x-ma-peer-session": peerSession } } } : undefined,
  );
  await client.connect(transport);
  return { client, transport };
};

// ─────────── e2e: a worker identity header → the handler observes the worker identity (authInfo channel) ───────────

test("$0 e2e: an sdk Client presenting its X-MA-Peer-Session id → the tool handler observes the worker identity", async () => {
  const { app, server, base } = startBackend("p1-e2e");
  seedWorker(app, "ma-worker-e2e", "tree-E2E", 2);
  const seen: Array<{ caller: Caller | undefined; tool: string }> = [];
  app.mcp.observeToolCalls((caller, tool) => seen.push({ caller, tool }));
  const { client } = await connect(base, "ma-worker-e2e");
  try {
    await client.callTool({ name: "list_sessions", arguments: {} });
    const call = seen.find((s) => s.tool === "list_sessions");
    expect(call?.caller).toEqual({ kind: "worker", sessionId: "ma-worker-e2e", depth: 2, treeId: "tree-E2E" });
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("$0 e2e: a headerless (no X-MA-Peer-Session) sdk Client → the handler observes an operator caller", async () => {
  const { app, server, base } = startBackend("p1-e2e-op");
  const seen: Array<{ caller: Caller | undefined; tool: string }> = [];
  app.mcp.observeToolCalls((caller, tool) => seen.push({ caller, tool }));
  const { client } = await connect(base); // no Bearer
  try {
    await client.callTool({ name: "list_sessions", arguments: {} });
    const call = seen.find((s) => s.tool === "list_sessions");
    expect(call?.caller).toEqual({ kind: "operator" });
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

// ─────────── the F2 HIJACK test (POST-INIT): identity is X-MA-Peer-Session-derived, not mcp-session-id-derived ───────────

test("HIJACK (post-init): B presents A's mcp-session-id but B's own X-MA-Peer-Session → the handler resolves to B, not A", async () => {
  const { app, server, base } = startBackend("p1-hijack");
  seedWorker(app, "worker-A", "tree-A", 1);
  seedWorker(app, "worker-B", "tree-B", 2);
  const seen: Array<{ caller: Caller | undefined; tool: string }> = [];
  app.mcp.observeToolCalls((caller, tool) => seen.push({ caller, tool }));

  const a = await connect(base, "worker-A");
  const b = await connect(base, "worker-B");
  const sidA = a.transport.sessionId as string;
  const sidB = b.transport.sessionId as string;
  expect(typeof sidA).toBe("string");
  expect(sidA).not.toBe(sidB);

  try {
    // Sanity: A's own call resolves to worker-A.
    await a.client.callTool({ name: "list_sessions", arguments: {} });
    // THE HIJACK: a hand-rolled POST-INIT tools/call bearing A's VALID mcp-session-id but B's OWN identity id.
    // The request routes to A's transport (valid session id) but identity is re-resolved from the header → B.
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sidA, // A's session id …
        "x-ma-peer-session": "worker-B", // … but B's own identity id
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "list_sessions", arguments: {} } }),
    });
    expect(res.status).toBe(200);
    await res.text(); // drain the (SSE/JSON) response so the handler has run to completion

    // Poll the observation until the hijack call is recorded (SSE resolves headers before the body finishes).
    let hijackCall: { caller: Caller | undefined; tool: string } | undefined;
    for (let i = 0; i < 40 && !hijackCall; i++) {
      hijackCall = seen.filter((s) => s.tool === "list_sessions").at(-1);
      if (seen.filter((s) => s.tool === "list_sessions").length >= 2) break; // A's call + the hijack call
      await new Promise((r) => setTimeout(r, 25));
    }
    const listCalls = seen.filter((s) => s.tool === "list_sessions");
    expect(listCalls.length).toBeGreaterThanOrEqual(2);
    // The LAST list_sessions call (the hijack) resolved to worker-B — header-derived, NOT A (session-id-derived).
    expect(listCalls.at(-1)?.caller).toEqual({ kind: "worker", sessionId: "worker-B", depth: 2, treeId: "tree-B" });
  } finally {
    await a.client.close();
    await b.client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 20000);

// ─────────── status gate: a terminated session's id resolves to operator (rebuilds terminal-revoke) ───────────

test("status gate: after a callback session terminates, a request presenting its id resolves to operator, not the worker", async () => {
  const { app, server, base } = startBackend("p1-revoke");
  seedWorker(app, "ma-worker-rev", "tree-R", 1); // status "running" → resolves as worker
  const seen: Array<{ caller: Caller | undefined; tool: string }> = [];
  app.mcp.observeToolCalls((caller, tool) => seen.push({ caller, tool }));
  try {
    // While running, its id resolves to the worker identity.
    const live = await connect(base, "ma-worker-rev");
    await live.client.callTool({ name: "list_sessions", arguments: {} });
    expect(seen.find((s) => s.tool === "list_sessions")?.caller).toEqual({ kind: "worker", sessionId: "ma-worker-rev", depth: 1, treeId: "tree-R" });
    await live.client.close();
    seen.length = 0;

    // Terminate it (archive forces status="terminated"). The status gate now resolves its id to operator —
    // the transparent-id equivalent of the old terminal-revoke (a dead sid no longer resolves as a worker).
    const dead = app.store.getSession("ma-worker-rev")!;
    app.store.putSession({ ...dead, status: "terminated" });
    const { client } = await connect(base, "ma-worker-rev");
    await client.callTool({ name: "list_sessions", arguments: {} });
    expect(seen.find((s) => s.tool === "list_sessions")?.caller).toEqual({ kind: "operator" });
    await client.close();
  } finally {
    await app.shutdown();
    server.stop(true);
  }
}, 15000);
