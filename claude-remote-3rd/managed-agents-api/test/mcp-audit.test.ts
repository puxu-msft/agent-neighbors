import { test, expect, afterEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";

// A7 — the production audit-log consumer wired to buildMcpFace's observeToolCalls seam. Every /mcp tool call
// emits ONE structured `mcp.tool_call` info line carrying the tool name + the RESOLVED, NON-SECRET caller
// identity. Driven by an INDEPENDENT sdk MCP Client through the REAL buildServer /mcp co-mount. The oracle is
// the ACTUAL stderr output of the shared logger (createLogger writes one JSON object per line to stderr) —
// captured here — so the assertions check the real production log record, not a test-only observer.
//
// The SECURITY guard is the headline: a worker's raw Bearer token (a 256-bit base64url secret) is passed in
// the Authorization header on every request, but it must NEVER appear in the audit output. The Caller type
// carries only the non-secret {sessionId, depth, treeId}, and the consumer projects only those — this test
// asserts the token string is absent from every `mcp.tool_call` line, end to end.

const ENV_KEYS = ["MA_MCP_TOKEN", "MA_BIND", "MA_MCP_AUDIT"] as const;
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

async function connect(base: string, name: string, bearer?: string) {
  const client = new Client({ name, version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`${base}/mcp`),
    bearer ? { requestInit: { headers: { authorization: `Bearer ${bearer}` } } } : undefined,
  );
  await client.connect(transport);
  return { client, transport };
}

// Capture process.stderr.write for the duration of `fn`, returning the parsed `mcp.tool_call` records the
// shared logger emitted. Still forwards to the real stderr (logs stay visible); restores on completion.
async function captureAudit(fn: () => Promise<void>): Promise<Array<Record<string, any>>> {
  const orig = process.stderr.write.bind(process.stderr);
  const lines: string[] = [];
  (process.stderr as any).write = (chunk: any, ...rest: any[]) => {
    try { lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")); } catch { /* best-effort capture */ }
    return (orig as any)(chunk, ...rest);
  };
  try {
    await fn();
  } finally {
    (process.stderr as any).write = orig;
  }
  const recs: Array<Record<string, any>> = [];
  for (const raw of lines.join("").split("\n")) {
    if (!raw.trim()) continue;
    try { const r = JSON.parse(raw); if (r?.msg === "mcp.tool_call") recs.push(r); } catch { /* non-JSON / other line */ }
  }
  return recs;
}

test("driving a tool through /mcp emits an mcp.tool_call audit line with the resolved worker caller + tool name; NO token appears (security guard)", async () => {
  const { app, server, base } = startBackend("a7-worker");
  const token = app.mcp.workerTokens.mint("ma-worker-audit", 2, "tree-AUDIT");
  try {
    const recs = await captureAudit(async () => {
      const { client } = await connect(base, "worker", token);
      await client.callTool({ name: "list_sessions", arguments: {} });
      await client.close();
    });

    // An audit entry for the driven tool, with the RESOLVED worker identity (non-secret projection).
    const call = recs.find((r) => r.tool === "list_sessions");
    expect(call).toBeDefined();
    expect(call!.caller).toEqual({ kind: "worker", session: "ma-worker-audit", depth: 2, tree: "tree-AUDIT" });

    // SECURITY: the raw Bearer token NEVER appears anywhere in the audit output.
    expect(token.length).toBeGreaterThan(20); // sanity: it's the real 256-bit base64url secret
    for (const r of recs) expect(JSON.stringify(r)).not.toContain(token);
  } finally {
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("an operator (tokenless) caller logs kind:operator (no worker fields, no token)", async () => {
  const { app, server, base } = startBackend("a7-operator");
  try {
    const recs = await captureAudit(async () => {
      const { client } = await connect(base, "operator"); // no Bearer → operator
      await client.callTool({ name: "list_sessions", arguments: {} });
      await client.close();
    });
    const call = recs.find((r) => r.tool === "list_sessions");
    expect(call).toBeDefined();
    expect(call!.caller).toEqual({ kind: "operator" });
    expect(call!.caller.session).toBeUndefined(); // no worker fields leak on an operator line
  } finally {
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("MA_MCP_AUDIT=0 opts out: no mcp.tool_call line is emitted", async () => {
  process.env.MA_MCP_AUDIT = "0";
  const { app, server, base } = startBackend("a7-off");
  try {
    const recs = await captureAudit(async () => {
      const { client } = await connect(base, "operator");
      await client.callTool({ name: "list_sessions", arguments: {} });
      await client.close();
    });
    expect(recs.length).toBe(0);
  } finally {
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("MA_MCP_AUDIT=false also opts out (aligned with the sibling MA_HIBERNATE 0/false convention)", async () => {
  process.env.MA_MCP_AUDIT = "false";
  const { app, server, base } = startBackend("a7-off-false");
  try {
    const recs = await captureAudit(async () => {
      const { client } = await connect(base, "operator");
      await client.callTool({ name: "list_sessions", arguments: {} });
      await client.close();
    });
    expect(recs.length).toBe(0);
  } finally {
    await app.shutdown();
    server.stop(true);
  }
}, 15000);
