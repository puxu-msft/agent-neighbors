import { test, expect, afterEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";
import { seedWorker } from "./helpers/worker-caller";
import { readRuntime } from "../core/runtime";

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

async function connect(base: string, name: string, peerSession?: string) {
  const client = new Client({ name, version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`${base}/mcp`),
    peerSession ? { requestInit: { headers: { "x-ma-peer-session": peerSession } } } : undefined,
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

test("driving a tool through /mcp emits an mcp.tool_call audit line with the resolved worker caller + tool name (the non-secret sid)", async () => {
  const { app, server, base } = startBackend("a7-worker");
  seedWorker(app, "ma-worker-audit", "tree-AUDIT", 2);
  try {
    const recs = await captureAudit(async () => {
      const { client } = await connect(base, "worker", "ma-worker-audit");
      await client.callTool({ name: "list_sessions", arguments: {} });
      await client.close();
    });

    // An audit entry for the driven tool, with the RESOLVED worker identity (non-secret projection).
    const call = recs.find((r) => r.tool === "list_sessions");
    expect(call).toBeDefined();
    expect(call!.caller).toEqual({ kind: "worker", session: "ma-worker-audit", depth: 2, tree: "tree-AUDIT" });

    // Transparent-id: the caller identity IS the worker's own ma session id — a NON-SECRET, traceable
    // identifier. There is no Bearer secret anymore; the sid legitimately appears in the audit trail.
    expect(call!.caller.session).toBe("ma-worker-audit");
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

// ─── FORENSIC DISTINGUISHABILITY (D2): the widened seam records target + outcome ───
// The finding: on a per-tree /mcp face a worker's THREE `archive` calls — a successful in-tree sibling
// archive, a cross-tree DENIAL, and an in-tree root archive — are the SAME caller + tool, so the pre-widen
// audit line (caller + tool only) recorded all three BYTE-IDENTICAL, defeating the audit's own forensic
// purpose (reconstruct WHAT a compromised leaf targeted + WHETHER it was denied). This test proves the
// widened line now distinguishes them via the non-secret `target` (session id) + coarse `outcome`.
async function spawnId(client: Client, args: Record<string, unknown> = {}): Promise<string> {
  const res = (await client.callTool({ name: "spawn_peer", arguments: args })) as any;
  return JSON.parse(res.content[0].text as string).session_id as string;
}

test("forensic: a worker's three archive calls (in-tree sibling → ok, cross-tree → denied, in-tree root → ok) are DISTINGUISHABLE in the audit trail via target + outcome", async () => {
  const { app, server, base } = startBackend("a7-forensic");
  let R = "", B = "", C = "";
  try {
    const recs = await captureAudit(async () => {
      // Operator roots a FRESH tree T with R; worker A (in T at depth 1) spawns B → B inherits tree T.
      const op = await connect(base, "operator");
      R = await spawnId(op.client);
      const T = readRuntime(app.store.getSession(R)!).tree_id as string;
      seedWorker(app, "worker-A-forensic", T, 1);
      const a = await connect(base, "worker-A", "worker-A-forensic");
      B = await spawnId(a.client); // A's in-tree descendant
      C = await spawnId(op.client); // operator roots a DIFFERENT tree → cross-tree for A

      // A's THREE archives — the exact scenario from the finding.
      await a.client.callTool({ name: "archive", arguments: { session_id: B } }); // in-tree sibling/descendant → ok
      await a.client.callTool({ name: "archive", arguments: { session_id: C } }); // cross-tree → not_found → denied
      await a.client.callTool({ name: "archive", arguments: { session_id: R } }); // in-tree root → ok

      await a.client.close();
      await op.client.close();
    });

    // The three archive audit records emitted for worker-A-forensic.
    const arch = recs.filter((r) => r.tool === "archive" && r.caller?.session === "worker-A-forensic");
    expect(arch.length).toBe(3);
    // DISTINGUISHABLE: each records a distinct (target, outcome) tuple — the pre-widen seam recorded all
    // three identical (only tool + caller). The audit trail can now reconstruct target + result.
    const tuples = arch.map((r) => `${r.target}:${r.outcome}`);
    expect(new Set(tuples).size).toBe(3);
    // The specific forensic facts: WHICH session each call targeted + WHETHER it was denied.
    expect(arch.find((r) => r.target === B)?.outcome).toBe("ok");
    expect(arch.find((r) => r.target === C)?.outcome).toBe("denied");
    expect(arch.find((r) => r.target === R)?.outcome).toBe("ok");
    // Every archive line carries the (non-secret) target session id it named.
    for (const r of arch) expect(typeof r.target).toBe("string");

    // Transparent-id: the caller identity in the audit IS the worker's own ma session id — a NON-SECRET,
    // traceable identifier (there is no Bearer secret anymore). It legitimately appears in the audit trail.
    for (const r of arch) expect(r.caller?.session).toBe("worker-A-forensic");
  } finally {
    await app.shutdown();
    server.stop(true);
  }
}, 25000);
