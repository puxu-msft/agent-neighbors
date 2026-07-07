import { test, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../routes/server";
import { DEFAULT_ARGV } from "../core/argv";
import { readRuntime } from "../core/runtime";

// S5 P4 (final) — the A7-callback KEYSTONE with a REAL worker. A real `claude` peer, spawned callback-capable
// via spawn_peer, uses its NATIVE MCP client to call back `mcp__ma-peers__*` through the /mcp face and drive
// another session in ITS OWN tree. This is the un-fakeable counterpart to the $0 s5-callback-xagent.test.ts:
// there the worker's callback is SIMULATED by an sdk Client bearing a minted token (fake-claude has no MCP
// client); here the callback is a genuine tool_use emitted by a real model's native MCP client.
//
// ENGINE-SIDE ORACLE (never the worker's self-report): after the turn we read the ma-api STORE for a NEW
// session whose parent == the worker and whose tree_id == the worker's tree_id. Only a real callback to
// `mcp__ma-peers__spawn_peer` (the worker connecting back over /mcp, presenting its injected Bearer, and
// createSessionInternal recording the sub-peer under the worker's identity) can produce such a row — ma-api
// cannot invent it and the worker cannot fabricate a store session any other way. The round-trip is COMPLETE
// by construction: the store row only exists once the worker received the tool result and its turn continued.
//
// BILLED: it spawns a real `claude` turn (and the sub-peer is a second real worker process, left idle — no
// turn is sent to it, so it costs no tokens). SKIPPED by default; runs only under CCM_LIVE=1 (the exact gate
// of the sibling live E2Es). A plain `bun test` PARSES + SKIPS it at $0.
const live = process.env.CCM_LIVE === "1" ? test : test.skip;

async function connect(base: string, name: string) {
  const client = new Client({ name, version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  await client.connect(transport);
  return { client, transport };
}
async function callJson(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as any;
  return JSON.parse(res.content?.[0]?.text as string);
}

live(
  "A7 keystone: a REAL claude worker's native MCP client calls back mcp__ma-peers__spawn_peer to create a sub-peer in its own tree (engine-side oracle: the sub-peer row appears under the worker's parent/tree_id)",
  async () => {
    // Clean-config seeding to dodge the S3 permissive-inherit wedge (same as mcp-face.live.test.ts): run the
    // worker in ISOLATED config mode with an explicit CLEAN, EMPTY config_dir + cwd so the heavy operator
    // ~/.claude can't wedge the headless turn. The ma-peers callback config rides in --mcp-config (independent
    // of config_dir), so an empty config dir keeps the worker authed (env-based) AND callback-capable.
    const prevMode = process.env.MA_WORKER_CONFIG_MODE;
    process.env.MA_WORKER_CONFIG_MODE = "isolated";
    const dataDir = mkdtempSync(join(tmpdir(), "p4-xagent-data-"));
    const cleanCfgDir = mkdtempSync(join(tmpdir(), "p4-worker-cfg-"));
    const cleanCwd = mkdtempSync(join(tmpdir(), "p4-worker-cwd-"));

    // The worker calls BACK to this server on loopback, so mcpBaseUrl must be the REAL ephemeral port. Serve
    // through a mutable holder: the fetch closure resolves `app` lazily (assigned right after), letting us
    // read server.port BEFORE buildServer so the injected callback URL matches the port the worker reaches.
    let app: ReturnType<typeof buildServer>;
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const base = `http://127.0.0.1:${server.port}`;
    app = buildServer({ claudeArgv: DEFAULT_ARGV, dataDir, mcpBaseUrl: base });

    const { client } = await connect(base, "p4-independent-driver");
    let workerId: string | undefined;
    try {
      // Spawn the REAL cloud worker, callback-capable (spawn_peer origin), seeded clean.
      const spawned = await callJson(client, "spawn_peer", { cwd: cleanCwd, config: { config_dir: cleanCfgDir } });
      workerId = spawned.session_id as string;
      expect(typeof workerId).toBe("string");
      const workerTree = readRuntime(app.store.getSession(workerId)!).tree_id as string;
      expect(typeof workerTree).toBe("string"); // callback-capable ⟹ a tree_id is present

      // Drive the worker with an EXPLICIT instruction to exercise its native ma-peers MCP client. We ask for
      // spawn_peer specifically (one tool call — the most reliable callback signal; the brief's fallback when
      // a multi-step send_and_wait chain is flaky). The nonce keeps the turn text observable in the log.
      const nonce = Math.random().toString(36).slice(2, 10);
      const r = await callJson(client, "send_and_wait", {
        session_id: workerId,
        text:
          `You have MCP tools from a server named "ma-peers". Call the tool named spawn_peer ` +
          `(its fully-qualified name is mcp__ma-peers__spawn_peer) with no arguments. It creates a ` +
          `sub-agent and returns a JSON object with a session_id. After it returns, reply with exactly: ` +
          `spawned <session_id> ${nonce}`,
        timeout_ms: 180_000,
      });
      // eslint-disable-next-line no-console
      console.log(`[P4 LIVE] worker turn status=${r.status} stop=${r.stop_reason} text=${JSON.stringify(r.text)}`);

      // ── ENGINE-SIDE ORACLE. Scan the store for a sub-peer spawned by the worker's callback: parent==worker
      // AND tree_id inherited == workerTree. Its mere existence proves the worker's native MCP client actually
      // called back mcp__ma-peers__spawn_peer over /mcp (createSessionInternal recorded it under the worker's
      // resolved identity) — un-fakeable from the worker's side.
      const all = app.store.listSessions({ limit: 1000, page: 0 });
      const subPeers = all.filter((s) => {
        const rt = readRuntime(s);
        return s.id !== workerId && rt.parent === workerId && rt.tree_id === workerTree;
      });
      // eslint-disable-next-line no-console
      console.log(`[P4 LIVE] sub-peers under worker ${workerId} in tree ${workerTree}: ${subPeers.map((s) => s.id).join(", ") || "(none)"}`);

      expect(subPeers.length).toBeGreaterThanOrEqual(1); // the real callback happened → a sub-peer row exists
      const sub = subPeers[0]!;
      const subRt = readRuntime(sub);
      expect(subRt.parent).toBe(workerId);      // parentage: the worker spawned it (not an operator root)
      expect(subRt.tree_id).toBe(workerTree);   // per-tree inheritance under a REAL callback
      expect(subRt.depth).toBe(1);              // worker at depth 0 → its callback sub-peer at depth 1
      // The worker's own reply carried the sub-peer id + run nonce — corroborating the round-trip completed
      // (best-effort: the hard oracle is the store row above; a model may phrase its reply loosely).
      if (typeof r.text === "string" && r.text.includes(sub.id)) {
        // eslint-disable-next-line no-console
        console.log(`[P4 LIVE] worker reply corroborates the callback (contains sub-peer id ${sub.id})`);
      }
    } finally {
      // Terminate the whole tree so no real claude child leaks (worker + any callback sub-peers).
      for (const s of app.store.listSessions({ limit: 1000, page: 0 })) {
        try { await app.fetch(new Request(`${base}/v1/sessions/${s.id}/archive`, { method: "POST" })); } catch { /* best-effort */ }
      }
      try { await client.close(); } catch { /* best-effort */ }
      try { await app.shutdown(); } catch { /* best-effort */ }
      server.stop(true);
      if (prevMode === undefined) delete process.env.MA_WORKER_CONFIG_MODE;
      else process.env.MA_WORKER_CONFIG_MODE = prevMode;
      for (const d of [dataDir, cleanCfgDir, cleanCwd]) {
        try { rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
      }
    }
  },
  360_000,
);
