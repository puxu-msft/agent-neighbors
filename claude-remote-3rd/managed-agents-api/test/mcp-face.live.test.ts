import { test, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../routes/server";
import { DEFAULT_ARGV } from "../core/argv";

// S4 P5 (final) — the A6/A6s KEYSTONE: an INDEPENDENT sdk MCP Client drives a REAL `claude` peer end to
// end through the /mcp face (spawn_peer -> send_and_wait) and asserts a REAL assistant turn. The oracle is
// EXTERNAL and un-fakeable: a per-run random nonce the model must emit — ma-api cannot echo it (send_and_wait
// resolves only on a real session.status_idle{end_turn}, and the fake fixtures are NOT in play here: this
// stands up buildServer with DEFAULT_ARGV = the real `claude`). A stale/replayed transcript can't pass
// either, since the nonce is minted fresh per run.
//
// BILLED: it spawns a real `claude` turn, so it is SKIPPED by default and only runs under CCM_LIVE=1 (the
// exact gating of the sibling live E2Es: test/reawaken.live.test.ts, test/mcp-config.live.test.ts,
// test/argv.live.test.ts, test/live.smoke.test.ts). A plain `bun test` (no CCM_LIVE) PARSES + SKIPS it at
// $0 — it never spawns claude or bills the API here.
const live = process.env.CCM_LIVE === "1" ? test : test.skip;

async function connect(base: string, name: string) {
  const client = new Client({ name, version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  await client.connect(transport);
  return { client, transport };
}

/** Call a tool and parse its single JSON text-content block (the ma-api tools return JSON text). */
async function callJson(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as any;
  return JSON.parse(res.content?.[0]?.text as string);
}

live(
  "A6/A6s: an independent MCP client drives a REAL claude peer through /mcp; send_and_wait returns the model's real end_turn text containing the run nonce",
  async () => {
    // Per-run nonce — un-fakeable oracle. ma-api can't invent MAGENTA-<nonce>; only a real model turn emits it.
    const nonce = Math.random().toString(36).slice(2, 10);
    const token = `MAGENTA-${nonce}`;

    // Clean-config-dir seeding to dodge the S3 permissive-inherit footgun (handover fact #7): a peer that
    // INHERITS the heavy operator ~/.claude (plugins/MCP/hooks) can WEDGE a headless stream-json turn. We
    // therefore run the peer in ISOLATED worker-config mode and hand spawn_peer an explicit CLEAN, EMPTY
    // config_dir (a fresh temp dir) — so the child's CLAUDE_CONFIG_DIR points at nothing heavy. Auth is
    // env-based here (ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN inherited via the child's {...process.env}),
    // so an empty config dir keeps the peer authenticated while shedding the wedging operator config. We
    // also spawn it in a clean, empty cwd so no project-local .claude/.mcp.json loads either.
    const prevMode = process.env.MA_WORKER_CONFIG_MODE;
    process.env.MA_WORKER_CONFIG_MODE = "isolated";
    const dataDir = mkdtempSync(join(tmpdir(), "p5-mcp-face-data-"));
    const cleanCfgDir = mkdtempSync(join(tmpdir(), "p5-peer-cfg-"));
    const cleanCwd = mkdtempSync(join(tmpdir(), "p5-peer-cwd-"));

    const app = buildServer({ claudeArgv: DEFAULT_ARGV, dataDir });
    const server = Bun.serve({ port: 0, fetch: app.fetch });
    const base = `http://localhost:${server.port}`;
    const { client } = await connect(base, "p5-independent-driver");
    let sessionId: string | undefined;
    try {
      // A6 spawn half: the independent client spawns a real cloud peer, seeded clean to dodge the wedge.
      const spawned = await callJson(client, "spawn_peer", {
        cwd: cleanCwd,
        config: { config_dir: cleanCfgDir },
      });
      sessionId = spawned.session_id as string;
      expect(typeof sessionId).toBe("string");

      // A6 drive half (the keystone): block for a REAL model turn and assert its end_turn text carries the
      // fresh nonce. This is a real `claude` completing a turn — not ma-api echoing the caller's own message.
      const r = await callJson(client, "send_and_wait", {
        session_id: sessionId,
        text: `Please reply with exactly this text and nothing else: ${token}`,
        timeout_ms: 120_000,
      });
      expect(r.status).toBe("idle");
      expect(r.stop_reason).toBe("end_turn");
      expect(typeof r.text).toBe("string");
      expect(r.text).toContain(token); // <-- the A6 keystone: a real assistant turn emitted THIS run's nonce
      // eslint-disable-next-line no-console
      console.log(`[P5 LIVE] turn-1 assistant text: ${JSON.stringify(r.text)}`);

      // A6s continuity touch (one short extra turn, same session): the peer must RECALL the token it just
      // said — proving a durable multi-turn session, not a one-shot. Oracle is again the model's real recall.
      const r2 = await callJson(client, "send_and_wait", {
        session_id: sessionId,
        text: "What was the exact token I just asked you to say? Reply with only that token.",
        timeout_ms: 120_000,
      });
      expect(r2.status).toBe("idle");
      expect(r2.stop_reason).toBe("end_turn");
      expect(r2.text).toContain(token); // continuity: the same session recalled the nonce
      // eslint-disable-next-line no-console
      console.log(`[P5 LIVE] turn-2 (continuity) assistant text: ${JSON.stringify(r2.text)}`);
    } finally {
      // Clean teardown — never leak a real claude child. Archive the peer (terminate → frees the worker +
      // releases quota/ownership), close the client, shut the server.
      if (sessionId) {
        try {
          await app.fetch(new Request(`${base}/v1/sessions/${sessionId}/archive`, { method: "POST" }));
        } catch { /* best-effort */ }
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
  300_000,
);
