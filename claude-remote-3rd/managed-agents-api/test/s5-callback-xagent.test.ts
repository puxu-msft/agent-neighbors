import { test, expect, afterEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";
import { readRuntime } from "../core/runtime";
import { seedWorker } from "./helpers/worker-caller";

// S5 P4 — the CROSS-AGENT /mcp callback proof at $0. The keystone claim: a worker-identity caller drives a
// tree SIBLING it did NOT spawn, all the way to that sibling's REAL reply, through the per-tree drive scope
// on the REAL buildServer /mcp face. The oracle is CROSS-AGENT and un-fakeable — never the caller's own
// self-report: the sibling is an independent fake-claude session that emits `echo:<nonce>` from ITS worker,
// so a returned `echo:<nonce>` proves the sibling's turn completed under the callback drive.
//
// KEY CONSTRAINT (why the caller is a minted token, not a real fake-claude): test/fixtures/fake-claude.mjs
// is a stdin/stdout stream-json fake with NO MCP client — it CANNOT itself emit a `mcp__ma-peers__*`
// tool_use. So the worker's callback is SIMULATED with an independent sdk MCP Client presenting the worker's
// real Bearer (minted with the worker's actual {sessionId, depth, tree_id} — the exact identity it would
// carry). resolveCaller then classifies the connection as that worker; the per-tree scope does the rest. The
// live tier (test/s5-callback-xagent.live.test.ts) proves the SAME path with a REAL claude native MCP client.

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

async function callJson(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as any;
  return JSON.parse(res.content?.[0]?.text as string);
}
async function callText(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as any;
  return res.content?.[0]?.text as string;
}
const rtOf = (app: any, id: string) => readRuntime(app.store.getSession(id)!);
const nonce = (p: string) => `${p}-${Math.random().toString(36).slice(2, 10)}`;

test(
  "cross-agent callback: a worker-identity caller drives a tree SIBLING it did not spawn to the sibling's REAL reply (echo:<nonce>); a DIFFERENT-tree caller is 404 under the same real drive",
  async () => {
    const { app, server, base } = startBackend("p4-xagent");
    const op = await connect(base, "operator"); // tokenless → operator
    try {
      // ── Build a real two-sibling tree. Operator spawns P → roots a FRESH tree T at depth 0 (a real
      // fake-claude session). A worker bearing P's identity then spawns two SIBLINGS into tree T.
      const P = (await callJson(op.client, "spawn_peer")).session_id as string;
      const T = rtOf(app, P).tree_id as string;
      expect(typeof T).toBe("string");
      expect(rtOf(app, P).depth).toBe(0);

      // P is a REAL spawned session (its own ma:runtime has tree T, depth 0) — present its own sid as the
      // X-MA-Peer-Session identity it would carry when calling back. No seeding needed.
      const pw = await connect(base, "worker-P", P);
      const SIB_A = (await callJson(pw.client, "spawn_peer")).session_id as string;
      const SIB_B = (await callJson(pw.client, "spawn_peer")).session_id as string;
      // Both siblings INHERIT tree T at depth 1 — genuine siblings (same parent, same tree, same depth).
      expect(rtOf(app, SIB_A).tree_id).toBe(T);
      expect(rtOf(app, SIB_B).tree_id).toBe(T);
      expect(rtOf(app, SIB_A).depth).toBe(1);
      expect(rtOf(app, SIB_B).depth).toBe(1);
      expect(SIB_A).not.toBe(SIB_B);

      // ── The cross-agent callback. Simulate SIB_A calling back: mint SIB_A's REAL identity ({SIB_A, 1, T})
      // and connect an INDEPENDENT sdk Client bearing it. SIB_A did NOT spawn SIB_B (its parent P's worker
      // did) — so this is a true cross-agent drive resolved purely by per-tree scope.
      // SIB_A is a REAL spawned session ({SIB_A, depth 1, tree T}) — present its own sid as its callback identity.
      const sa = await connect(base, "worker-SIB-A", SIB_A);

      const n = nonce("xagent"); // send the BARE nonce — SIB_B's fake worker emits `echo:${text}`
      const reply = await callJson(sa.client, "send_and_wait", { session_id: SIB_B, text: n });
      // CROSS-AGENT ORACLE: the reply is SIB_B's own worker emission of THIS nonce, driven by SIB_A's
      // callback — not SIB_A's self-report and not ma-api echoing the caller's message.
      expect(reply.status).toBe("idle");
      expect(reply.stop_reason).toBe("end_turn");
      expect(reply.text).toBe(`echo:${n}`);

      // SIB_A sees its WHOLE tree via the callback face (P + SIB_A + SIB_B) — the cross-agent reach is real.
      const idsA = (await callJson(sa.client, "list_sessions")).data.map((s: any) => s.id);
      expect(idsA).toContain(P);
      expect(idsA).toContain(SIB_A);
      expect(idsA).toContain(SIB_B);

      // ── Isolation under a REAL drive. Operator spawns C → a DIFFERENT tree U.
      const C = (await callJson(op.client, "spawn_peer")).session_id as string;
      const U = rtOf(app, C).tree_id as string;
      expect(U).not.toBe(T);
      expect(idsA).not.toContain(C); // SIB_A never sees the cross-tree session

      // (a) SIB_A (tree T) driving C (tree U) → uniform not_found (no existence leak) on drive AND observe.
      expect(await callText(sa.client, "send_and_wait", { session_id: C, text: n })).toContain("not_found");
      expect(await callText(sa.client, "tail_events", { session_id: C })).toContain("not_found");

      // (b) A caller in a DIFFERENT tree U driving SIB_B → 404, even though SIB_B is a live, driveable
      // session (it just answered SIB_A). Isolation is by the CALLER's tree, symmetric under a real drive.
      seedWorker(app, "worker-U", U, 1);
      const wu = await connect(base, "worker-U", "worker-U");
      expect(await callText(wu.client, "send_and_wait", { session_id: SIB_B, text: n })).toContain("not_found");

      await sa.client.close();
      await pw.client.close();
      await wu.client.close();
    } finally {
      await op.client.close();
      await app.shutdown();
      server.stop(true);
    }
  },
  30000,
);
