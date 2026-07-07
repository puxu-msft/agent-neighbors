import { test, expect, afterAll } from "bun:test";
import { buildServer } from "../routes/server";
import { closeRedis, flushPrefix, __resetClient } from "../../shared/redis/conn.mjs";
import { ensureEphemeralRedis } from "./helpers/ephemeral-redis";

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };
const FAKE = ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`];

// Runs whenever `redis-server` is installed (shared ephemeral redis); skips only when the binary is absent.
const redis = await ensureEphemeralRedis();
const t = redis ? test : test.skip;
const SALT = `x5${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
afterAll(async () => { if (redis) { await flushPrefix(`ma:events:session_${SALT}`); await flushPrefix(`ma:live:session_${SALT}`); await flushPrefix(`ma:sess:session_${SALT}`); await flushPrefix(`ma:node:replica_${SALT}`); await closeRedis(); __resetClient(); } });

function collectSse(url: string, headers: Record<string, string>, stopType: string, ms = 5000) {
  return (async () => {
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
  })();
}

t("cross-replica: replica B (relay, doesn't own the session) receives replica A's events, then A's terminal closes B's stream", async () => {
  // Two replicas sharing one Redis. A owns the session; B has its own (empty) store and only relays.
  const A = buildServer({ claudeArgv: FAKE, salt: SALT, redisEnabled: true });
  const B = buildServer({ claudeArgv: FAKE, salt: `${SALT}B`, redisEnabled: true });
  const sa = Bun.serve({ port: 0, fetch: A.fetch });
  const sb = Bun.serve({ port: 0, fetch: B.fetch });
  const baseA = `http://localhost:${sa.port}`;
  const baseB = `http://localhost:${sb.port}`;
  try {
    const agent = await (await fetch(`${baseA}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })).json();
    const env = await (await fetch(`${baseA}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
    const session = await (await fetch(`${baseA}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json();
    const sid = session.id;

    // B doesn't own the session — its store never saw it — but ma:live (set by A) lets it relay-subscribe.
    expect(B.store.getSession(sid)).toBeUndefined();

    // B subscribes for A's session; give the relay subscription + pump.watch a beat to register.
    const bStream = collectSse(`${baseB}/v1/sessions/${sid}/events/stream`, H, "session.status_idle");
    await new Promise((r) => setTimeout(r, 150));

    // A drives a turn. A's events XADD to the shared Stream + PUBLISH wake → B's pump → B's relay subscriber.
    await fetch(`${baseA}/v1/sessions/${sid}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] }) });
    const got = await bStream;
    expect(got.events).toContain("session.status_running"); // produced on A, delivered on B — cross-replica
    expect(got.events).toContain("agent.message");
    expect(got.events).toContain("session.status_idle");

    // B cannot drive the session it doesn't own (that's #3).
    const drive = await fetch(`${baseB}/v1/sessions/${sid}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "x" }] }] }) });
    expect(drive.status).toBe(404);

    // A archives the session (terminal). The terminal XADDs to the Stream → B's pump delivers it → B's
    // relay stream closes deterministically.
    const bStream2 = collectSse(`${baseB}/v1/sessions/${sid}/events/stream`, { ...H, "last-event-id": "0" }, "session.status_terminated");
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${baseA}/v1/sessions/${sid}/archive`, { method: "POST", headers: H });
    const closed = await bStream2;
    expect(closed.events).toContain("session.status_terminated"); // A's terminal reached B and closed the stream
  } finally {
    await A.shutdown(); await B.shutdown();
    sa.stop(true); sb.stop(true);
  }
});
