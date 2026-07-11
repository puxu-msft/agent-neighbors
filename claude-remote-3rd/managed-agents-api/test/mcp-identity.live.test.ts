import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";
import { seedWorker } from "./helpers/worker-caller";
import type { Caller } from "../mcp/auth";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// S5 P1 LIVE confirmation (billed, PRE-APPROVED) — the header→identity path with REAL claude, beyond the
// $0 sdk-client test. Gated exactly like test/mcp-config.live.test.ts: SKIPS unless CCM_LIVE=1 so a plain
// `bun test` never spawns claude or bills the API.
//
// A real `claude --mcp-config` declares the ma-api `/mcp` as an http MCP server carrying the NON-SECRET
// `X-MA-Peer-Session: ${MA_MCP_SESSION}`, with MA_MCP_SESSION in the child env = the worker's own ma id
// (a seeded session with a DISTINGUISHING depth). claude calls `list_sessions`; the
// server-side observer asserts the resolved Caller is that WORKER (depth 2, its sessionId/treeId) — an
// IDENTITY-DISCRIMINATING assertion (the header carried a worker identity, token-derived), NOT merely
// "it connected". This proves the real header→identity path end-to-end with real claude.
const live = process.env.CCM_LIVE === "1" ? test : test.skip;

live("P1 live: real claude calls back to /mcp with a worker Bearer → server resolves the WORKER identity (depth-discriminating)", async () => {
  const app = buildServer({ claudeArgv: ["node"], salt: "p1-live" }); // claudeArgv unused: we drive claude directly, not via ma-api
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const port = server.port;

  // Seed a worker session with a DISTINGUISHING identity (depth 2 — an operator would be depth-0/undefined),
  // so the server's runtimeOf resolves the presented X-MA-Peer-Session id to this worker.
  const WORKER_SID = "ma-live-worker-1";
  const WORKER_DEPTH = 2;
  const WORKER_TREE = "tree-live-1";
  seedWorker(app, WORKER_SID, WORKER_TREE, WORKER_DEPTH);

  const seen: Array<{ caller: Caller | undefined; tool: string }> = [];
  app.mcp.observeToolCalls((caller, tool) => seen.push({ caller, tool }));

  // Write an --mcp-config declaring ma-api's /mcp with the NON-SECRET X-MA-Peer-Session identity header via
  // ${VAR} env interpolation (the exact shape a spawned worker's config carries). ${MA_MCP_SESSION} resolves
  // from the child env below = the worker's own ma id.
  const dir = await mkdtemp(join(tmpdir(), "ma-p1-live-"));
  const cfgPath = join(dir, "mcp.json");
  await writeFile(
    cfgPath,
    JSON.stringify({
      mcpServers: {
        "ma-peers": {
          type: "http",
          url: `http://127.0.0.1:${port}/mcp`,
          headers: { "X-MA-Peer-Session": "${MA_MCP_SESSION}" },
        },
      },
    }),
  );

  const child = Bun.spawn(
    [
      "claude",
      "-p",
      "Call the `list_sessions` tool from the `ma-peers` MCP server (no arguments). Then reply with exactly: done.",
      "--mcp-config",
      cfgPath,
      "--allowedTools",
      "mcp__ma-peers__list_sessions",
      "--permission-mode",
      "bypassPermissions",
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, MA_MCP_SESSION: WORKER_SID },
    },
  );

  try {
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    await child.exited;

    const workerCall = seen.find(
      (s) => s.tool === "list_sessions" && s.caller?.kind === "worker",
    );
    if (!workerCall) {
      // Loud diagnostics if claude never reached the tool (auth/config/model issue) — never a silent pass.
      throw new Error(
        `no worker-identity list_sessions call observed. observed=${JSON.stringify(seen)}\n--- claude stdout ---\n${out}\n--- claude stderr ---\n${err}`,
      );
    }
    // IDENTITY-DISCRIMINATING: the header carried the WORKER identity (depth 2), not operator.
    expect(workerCall.caller).toEqual({ kind: "worker", sessionId: WORKER_SID, depth: WORKER_DEPTH, treeId: WORKER_TREE });
  } finally {
    try { child.kill(); } catch { /* best-effort */ }
    await app.shutdown();
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 180000);
