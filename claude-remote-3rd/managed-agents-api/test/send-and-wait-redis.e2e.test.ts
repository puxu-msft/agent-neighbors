import { test, expect, afterAll } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";
import { closeRedis, flushPrefix, __resetClient } from "../../shared/redis/conn.mjs";
import { ensureEphemeralRedis } from "./helpers/ephemeral-redis";

// S4 ADV-1 CLOSER — the real-pump redis-mode `send_and_wait`. `test/pump-wiring.test.ts` verifies the
// watch/unwatch WIRING via the `makePump` DI seam (no real redis); this suite proves the SAME path against
// a REAL `makeReplicaPump` + a REAL ephemeral redis. The chain the DI-seam unit test could NOT exercise:
// in redis mode `sinkFor` SUPPRESSES local fanout of non-terminal events, so `send_and_wait`'s awaitIdleText
// receives the turn's agent.message + status_idle ONLY through the pump's drain — seeded by its
// pump.watch(sid) (the ADV-1 fix) reading the session's redis Stream. So a green assertion here proves the
// real RESP3 XADD → PUBLISH wake → per-replica pump → drain → subscriber path end to end.
//
// CROSS-AGENT ORACLE (never self-report, per verifying-authoritative-claims): the driver is an INDEPENDENT
// sdk MCP Client; the asserted text is the fake sibling worker's OWN emission `echo:<nonce>` (a distinct
// nonce per turn), delivered back through redis — not anything the driver told itself.
//
// GRACEFUL: skips whole-file when no `redis-server` binary is installed (a plain `bun test` on a redis-less
// machine stays green). No real `claude` is spawned — the worker is the deterministic fake — so this is $0.

const FAKE = ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`];

const redis = await ensureEphemeralRedis();
const t = redis ? test : test.skip;
const SALT = `snw${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
afterAll(async () => {
  if (redis) {
    await flushPrefix(`ma:events:session_${SALT}`);
    await flushPrefix(`ma:live:session_${SALT}`);
    await flushPrefix(`ma:sess:session_${SALT}`);
    await flushPrefix(`ma:node:replica_${SALT}`);
    await closeRedis();
    __resetClient();
  }
});

async function connect(base: string) {
  const client = new Client({ name: "snw-driver", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  return client;
}
async function callJson(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> };
  return JSON.parse(res.content[0].text);
}

t("real makeReplicaPump: redis-mode send_and_wait delivers the sibling's echo via XADD→wake→pump→drain (ADV-1)", async () => {
  // redisEnabled:true with NO makePump → the REAL makeReplicaPump reads the real ephemeral redis Stream.
  const app = buildServer({ claudeArgv: FAKE, salt: SALT, redisEnabled: true });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  const client = await connect(base);
  try {
    const spawn = await callJson(client, "spawn_peer", {});
    const id = spawn.session_id as string;
    expect(typeof id).toBe("string");

    const nonce = `n-${Math.random().toString(36).slice(2, 10)}`;
    const r = await callJson(client, "send_and_wait", { session_id: id, text: nonce, timeout_ms: 20000 });
    // Delivered through the pump path (sinkFor suppresses local non-terminal fanout in redis mode):
    expect(r.status).toBe("idle");
    expect(r.stop_reason).toBe("end_turn");
    expect(r.text).toBe(`echo:${nonce}`); // the fake sibling's OWN reply, round-tripped through real redis
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 40000);

t("race-hammer: N concurrent spawn→send_and_wait under real redis each get their own echo (no cross-talk)", async () => {
  // Stress the attach/backfill/watch coordination under real redis latency: N peers spawned + driven
  // concurrently on one connection. Each turn's idle must reach its OWN awaitIdleText via the pump — a
  // per-session-cursor bug (wrong watch, dropped wake, seq cross-wire) would surface as a timeout or a
  // swapped/empty text. N stays under the default per-conn spawn quota (8).
  const app = buildServer({ claudeArgv: FAKE, salt: `${SALT}h`, redisEnabled: true });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  const client = await connect(base);
  const N = 6;
  try {
    const runs = Array.from({ length: N }, async (_, i) => {
      const spawn = await callJson(client, "spawn_peer", {});
      const id = spawn.session_id as string;
      const nonce = `h${i}-${Math.random().toString(36).slice(2, 8)}`;
      const r = await callJson(client, "send_and_wait", { session_id: id, text: nonce, timeout_ms: 20000 });
      return { nonce, id, r };
    });
    const results = await Promise.all(runs);
    // Every concurrent turn resolved on its OWN sibling's echo — no timeout, no cross-talk.
    const ids = new Set<string>();
    for (const { nonce, id, r } of results) {
      expect(r.status).toBe("idle");
      expect(r.text).toBe(`echo:${nonce}`);
      ids.add(id);
    }
    expect(ids.size).toBe(N); // N distinct peers actually spawned + driven
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 60000);
