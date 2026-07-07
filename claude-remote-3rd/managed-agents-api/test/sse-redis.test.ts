import { test, expect, afterAll } from "bun:test";
import { buildServer } from "../routes/server";
import { getRedisClient, closeRedis, flushPrefix, __resetClient } from "../../shared/redis/conn.mjs";
import { ensureEphemeralRedis } from "./helpers/ephemeral-redis";

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

// Runs whenever a `redis-server` binary is present: the shared helper boots ONE ephemeral redis for the
// process and points the client at it. Skips ONLY when no binary is installed (CI/dev without redis stays
// green) — no longer gated on an external redis daemon being up.
const redis = await ensureEphemeralRedis();
const t = redis ? test : test.skip;

// Unique salt so this run's session ids (and thus ma:events:/ma:live: keys) never collide.
const SALT = `r4${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
afterAll(async () => { if (redis) { await flushPrefix(`ma:events:session_${SALT}`); await flushPrefix(`ma:live:session_${SALT}`); await flushPrefix(`ma:sess:session_${SALT}`); await flushPrefix(`ma:node:replica_${SALT}`); await closeRedis(); __resetClient(); } });

async function collectSse(url: string, headers: Record<string, string>, stopType: string, ms = 5000) {
  const sse = await fetch(url, { headers });
  const reader = sse.body!.getReader();
  const dec = new TextDecoder();
  const events: string[] = []; const ids: number[] = [];
  const loop = (async () => {
    let bufr = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bufr += dec.decode(value, { stream: true });
      const lines = bufr.split("\n"); bufr = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("event: ")) events.push(line.slice(7));
        else if (line.startsWith("id: ")) ids.push(Number(line.slice(4)));
      }
      if (events.includes(stopType)) break;
    }
  })();
  await Promise.race([loop, new Promise((_, rej) => setTimeout(() => rej(new Error("SSE timeout")), ms))]);
  reader.cancel().catch(() => {});
  return { events, ids };
}

t("redis mode: events flow produce -> XADD -> wake -> pump -> local subscriber (cross-process round-trip)", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: SALT, redisEnabled: true });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  try {
    const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })).json();
    const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
    const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json();

    // Owner marked the session live in Redis.
    const c = await getRedisClient();
    expect(await c.sendCommand(["EXISTS", `ma:live:${session.id}`])).toBe(1);

    // Subscribe, drive a turn. In redis mode makeSink does NOT fan out locally — the only delivery path
    // is XADD -> PUBLISH wake -> this replica's pump -> local subscriber. So receiving events proves it.
    const live = collectSse(`${base}/v1/sessions/${session.id}/events/stream`, H, "session.status_idle");
    await fetch(`${base}/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] }) });
    const got = await live;
    expect(got.events).toContain("session.status_running");
    expect(got.events).toContain("agent.message");
    expect(got.events).toContain("session.status_idle");
    expect(got.ids.length).toBeGreaterThan(0);            // id: seq cursor present
    expect([...got.ids]).toEqual([...got.ids].sort((a, b) => a - b)); // monotonic, no dup

    // The events landed on the Redis Stream too (real-time transport), keyed by <seq+1>-0.
    const N = (await (await fetch(`${base}/v1/sessions/${session.id}/events`, { headers: H })).json()).data.length;
    const streamLen = Number(await c.sendCommand(["XLEN", `ma:events:${session.id}`]));
    expect(streamLen).toBe(N);

    // Reconnect resuming after seq 0 → backfill via XRANGE replays exactly seq 1..N-1, once each.
    const again = await collectSse(`${base}/v1/sessions/${session.id}/events/stream`, { ...H, "last-event-id": "0" }, "session.status_idle");
    expect(again.ids).toEqual(Array.from({ length: N - 1 }, (_, i) => i + 1));
  } finally {
    await app.shutdown();
    server.stop(true);
  }
});
