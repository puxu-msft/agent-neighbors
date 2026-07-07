import { test, expect, afterEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";
import { Session } from "../cloud-driver/session";
import { makeIdGen } from "../core/ids";
import { depthCheck, resolveMaxDepth } from "../mcp/depth";

// S4 P4 — spawn-depth scaffolding (F15). The check + the MA_MCP_SPAWN_DEPTH worker-env seam land now; they
// are honestly INERT in S4 (an external client's incoming depth is always 0, and nothing in-worker reads
// the injected value yet — S5 wires the in-worker callback). Depth rides in the ENV only, never a
// SessionObj field.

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

test("Session injects MA_MCP_SPAWN_DEPTH into the child env when spawnDepth is set; absent otherwise", async () => {
  const observe = async (spawnDepth?: number): Promise<string | undefined> => {
    const events: any[] = [];
    const sess = new Session({
      id: `sess_depth_${spawnDepth ?? "none"}`,
      argv: ["node", `${import.meta.dir}/fixtures/fake-claude-env.mjs`],
      idGen: makeIdGen(`depth-${spawnDepth ?? "none"}`),
      now: () => "2026-07-07T00:00:00.000Z",
      onEvent: (e) => events.push(e),
      spawnDepth,
    });
    sess.start();
    await sess.send({ type: "user.message", content: "who" });
    const deadline = Date.now() + 3000;
    while (!events.some((e) => e.type === "agent.message") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    const msg = events.find((e) => e.type === "agent.message");
    sess.stop();
    return JSON.parse(msg.content[0].text).MA_MCP_SPAWN_DEPTH;
  };
  expect(await observe(1)).toBe("1"); // threaded → injected as a string
  expect(await observe(undefined)).toBeUndefined(); // absent → not injected (byte-equivalent create env)
}, 15000);

// ─────────────────────────── e2e: spawn_peer through the real /mcp ───────────────────────────

function startBackend(salt: string, argv: string[]) {
  const app = buildServer({ claudeArgv: argv, salt });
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

test("spawn_peer injects MA_MCP_SPAWN_DEPTH=0 into an OPERATOR-spawned peer's worker env (S5 P3: operator roots a tree at depth 0)", async () => {
  delete process.env.MA_MCP_MAX_DEPTH;
  // An operator (tokenless) spawn roots a NEW tree at depth 0 (S5 P3), so the peer's own depth is 0. The
  // peer's worker runs the env-echo fixture, so driving it reveals the env it actually received.
  const { app, server, base } = startBackend("p4depth-e2e", ["node", `${import.meta.dir}/fixtures/fake-claude-env.mjs`]);
  const { client } = await connect(base, "depther");
  try {
    const spawned = (await client.callTool({ name: "spawn_peer", arguments: {} })) as any;
    const id = JSON.parse(spawned.content[0].text).session_id as string;
    // Drive the peer one turn; the env-echo worker replies with its env as JSON.
    const replied = (await client.callTool({ name: "send_and_wait", arguments: { session_id: id, text: "who" } })) as any;
    const out = JSON.parse(replied.content[0].text);
    expect(out.status).toBe("idle");
    expect(JSON.parse(out.text).MA_MCP_SPAWN_DEPTH).toBe("0"); // operator → tree root, depth 0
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
  const token = app.mcp.workerTokens.mint("w-deep", 0, "tree-deep");
  const { client } = await connect(base, "too-deep", token);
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
