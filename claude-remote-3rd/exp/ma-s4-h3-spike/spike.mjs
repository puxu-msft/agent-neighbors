// H3 transport feasibility spike for S4 (ma-api HTTP MCP face).
//
// Question (load-bearing, must be PROVEN not assumed): can an independent MCP
// client complete initialize + tools/list + tools/call against a `/mcp`
// endpoint co-mounted inside a Bun `fetch`-handler (the way ma-api's main.ts
// serves via Bun.serve({fetch})), using the sdk's WebStandardStreamableHTTP
// transport? That is acceptance A6t.
//
// This spike is $0 — it stands up a trivial `echo` tool, NO real claude, NO
// billing. It proves the *transport plumbing*, which the spec (§5) flagged as
// the actual risk (the tool logic is engine-reuse).
//
// Runtime shape mirrors production: STATEFUL multi-session (sessionIdGenerator
// mints a per-connection MCP session id; a map routes subsequent requests by
// the `mcp-session-id` header) — this is exactly what S4's inverted topology
// needs for per-client session scoping (A6a/A6q). If stateful passes, stateless
// (a strictly simpler path) trivially passes too.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";

const PORT = 8799;

// --- server side: co-mount /mcp into a Bun fetch handler ---------------------
/** @type {Map<string, WebStandardStreamableHTTPServerTransport>} */
const transports = new Map();

function newSessionTransport() {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => crypto.randomUUID(),
    onsessioninitialized: (sid) => {
      transports.set(sid, transport);
    },
  });
  transport.onclose = () => {
    if (transport.sessionId) transports.delete(transport.sessionId);
  };
  const server = new McpServer({ name: "ma-s4-spike", version: "0.0.0" });
  server.registerTool(
    "echo",
    {
      description: "Echo back the given text (spike stand-in for a real tool).",
      inputSchema: { text: z.string() },
    },
    async ({ text }) => ({ content: [{ type: "text", text: `echo:${text}` }] }),
  );
  return { transport, server };
}

async function handleMcp(req) {
  const sessionId = req.headers.get("mcp-session-id");
  let transport = sessionId ? transports.get(sessionId) : undefined;
  if (!transport) {
    // No session yet: this must be the initialize request. A real server would
    // reject a non-initialize request with no/unknown session id (400/404); the
    // WebStandard transport enforces that internally.
    const created = newSessionTransport();
    transport = created.transport;
    await created.server.connect(transport);
  }
  return transport.handleRequest(req);
}

const server = Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/mcp") return handleMcp(req);
    return new Response("not found", { status: 404 });
  },
});

// --- client side: an INDEPENDENT sdk MCP client (the oracle) ------------------
let failures = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log(`  PASS  ${name}`);
  } else {
    failures++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

try {
  const client = new Client({ name: "spike-oracle", version: "0.0.0" });
  const clientTransport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${PORT}/mcp`),
  );

  // (1) initialize handshake
  await client.connect(clientTransport);
  check("initialize handshake completes", true);
  check(
    "server minted an mcp-session-id (stateful)",
    typeof clientTransport.sessionId === "string" && clientTransport.sessionId.length > 0,
    `sessionId=${clientTransport.sessionId}`,
  );

  // (2) tools/list
  const listed = await client.listTools();
  const names = listed.tools.map((t) => t.name);
  check("tools/list returns echo", names.includes("echo"), `got ${JSON.stringify(names)}`);

  // (3) tools/call
  const called = await client.callTool({ name: "echo", arguments: { text: "S4-A6t" } });
  const outText = called.content?.[0]?.text;
  check("tools/call round-trips the arg", outText === "echo:S4-A6t", `got ${JSON.stringify(outText)}`);

  await client.close();
} catch (err) {
  failures++;
  console.log(`  FAIL  spike threw — ${err?.stack || err}`);
} finally {
  server.stop(true);
}

console.log(failures === 0 ? "\nA6t SPIKE: PASS" : `\nA6t SPIKE: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
