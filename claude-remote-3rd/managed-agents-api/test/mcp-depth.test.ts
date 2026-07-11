import { test, expect, afterEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";
import { seedWorker } from "./helpers/worker-caller";
import { readRuntime } from "../core/runtime";
import { depthCheck, resolveMaxDepth } from "../mcp/depth";

// spawn-depth enforcement. The depthCheck + server-side depth derivation (MA_MCP_SPAWN_DEPTH env retired):
// a callback worker's incoming depth is derived server-side from its identity's persisted ma:runtime.depth,
// rejected beyond MA_MCP_MAX_DEPTH; the derived depth is persisted in ma:runtime (never a child env, never a
// top-level SessionObj field). Per ADR-040 the ceiling is caller-selectable against a malicious worker.

const ENV_KEYS = ["MA_MCP_MAX_DEPTH"] as const;
const saved: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) saved[k] = process.env[k];
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

// ─────────────────────────── unit: the pure depth check ───────────────────────────

test("depthCheck: below the max returns childDepth = incoming+1; at/beyond the max is rejected", () => {
  expect(depthCheck(0, 3)).toEqual({ ok: true, childDepth: 1 });
  expect(depthCheck(2, 3)).toEqual({ ok: true, childDepth: 3 });
  expect(depthCheck(3, 3)).toEqual({ ok: false, max: 3 }); // at the max → rejected
  expect(depthCheck(5, 3)).toEqual({ ok: false, max: 3 }); // beyond → rejected
  expect(depthCheck(0, 0)).toEqual({ ok: false, max: 0 }); // max 0 rejects even depth 0
});

test("resolveMaxDepth: default 3; a valid override wins; a malformed value falls back", () => {
  delete process.env.MA_MCP_MAX_DEPTH;
  expect(resolveMaxDepth()).toBe(3);
  process.env.MA_MCP_MAX_DEPTH = "1";
  expect(resolveMaxDepth()).toBe(1);
  process.env.MA_MCP_MAX_DEPTH = "not-a-number";
  expect(resolveMaxDepth()).toBe(3);
});

// ─────────────────────────── env seam at a real spawn point ───────────────────────────

// ─────────────────────────── e2e: spawn_peer through the real /mcp ───────────────────────────

function startBackend(salt: string, argv: string[]) {
  const app = buildServer({ claudeArgv: argv, salt });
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

test("spawn_peer derives depth 0 for an OPERATOR-spawned peer (S5 P3: operator roots a tree at depth 0), persisted in ma:runtime", async () => {
  delete process.env.MA_MCP_MAX_DEPTH;
  // An operator (tokenless) spawn roots a NEW tree at depth 0 (S5 P3), so the peer's own depth is 0 —
  // derived server-side at the chokepoint and persisted in ma:runtime (depth is no longer a child env var).
  const { app, server, base } = startBackend("p4depth-e2e", ["node", `${import.meta.dir}/fixtures/fake-claude-env.mjs`]);
  const { client } = await connect(base, "depther");
  try {
    const spawned = (await client.callTool({ name: "spawn_peer", arguments: {} })) as any;
    const id = JSON.parse(spawned.content[0].text).session_id as string;
    expect(readRuntime(app.store.getSession(id)!).depth).toBe(0); // operator → tree root, depth 0
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 20000);

test("spawn_peer rejects at the chokepoint when a WORKER's child would exceed MA_MCP_MAX_DEPTH (F1: depth derived from the trusted identity)", async () => {
  process.env.MA_MCP_MAX_DEPTH = "0"; // a worker at depth 0 → child depth 1 > 0 → rejected AT the chokepoint
  const { app, server, base } = startBackend("p4depth-deny", ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`]);
  // Mint a worker token so the connection resolves to a WORKER at depth 0 (an operator would root depth 0
  // and never be rejected — the ceiling only bites a worker whose child depth would exceed the max).
  seedWorker(app, "w-deep", "tree-deep", 0);
  const { client } = await connect(base, "too-deep", "w-deep");
  try {
    const res = (await client.callTool({ name: "spawn_peer", arguments: {} })) as any;
    const t = res.content[0].text as string;
    expect(t).toContain("max spawn depth"); // surfaced from the chokepoint createSession {ok:false}
    // No session minted, and the reserved quota slot was rolled back (no leak).
    expect(app.mcp.quota.count()).toBe(0);
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 20000);
