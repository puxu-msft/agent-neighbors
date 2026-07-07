import { test, expect, afterAll } from "bun:test";
import { buildServer } from "../routes/server";
import { getRedisClient, closeRedis, flushPrefix, __resetClient } from "../../shared/redis/conn.mjs";
import { ensureEphemeralRedis } from "./helpers/ephemeral-redis";

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

// Runs whenever `redis-server` is installed (shared ephemeral redis); skips only when the binary is absent.
const redis = await ensureEphemeralRedis();
const t = redis ? test : test.skip;
const SALT = `reg${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
afterAll(async () => { if (redis) { await flushPrefix(`ma:sess:session_${SALT}`); await flushPrefix(`ma:live:session_${SALT}`); await flushPrefix(`ma:events:session_${SALT}`); await flushPrefix(`ma:node:replica_${SALT}`); await closeRedis(); __resetClient(); } });

const getSess = async (sid: string) => { const c = await getRedisClient(); const raw = await c.get(`ma:sess:${sid}`); return raw ? JSON.parse(raw) : null; };

t("ma:sess registry mirrors session status idle -> terminated, with kind + TTL; ma:node marks the process online", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: SALT, redisEnabled: true });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  try {
    const c = await getRedisClient();
    // The process heartbeat: replicaId is the first salted id minted in buildServer.
    const nodeRaw = await c.get(`ma:node:replica_${SALT}00000001`);
    expect(nodeRaw).not.toBeNull();
    expect(JSON.parse(nodeRaw!).started_at).toBeTruthy();

    const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })).json();
    const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
    const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json();

    // On create → ma:sess = idle, kind cloud, agent/env carried, with a TTL.
    const rec0 = await getSess(session.id);
    expect(rec0?.status).toBe("idle");
    expect(rec0?.kind).toBe("cloud");
    expect(rec0?.agent_id).toBe(agent.id);
    expect(rec0?.environment_id).toBe(env.id);
    expect(Number(await c.sendCommand(["TTL", `ma:sess:${session.id}`]))).toBeGreaterThan(0);

    // Drive a turn (stream until idle), then the record reflects the final idle + a bumped updated_at.
    const sse = await fetch(`${base}/v1/sessions/${session.id}/events/stream`, { headers: H });
    const reader = sse.body!.getReader(); const dec = new TextDecoder(); let seenIdle = false;
    const collect = (async () => { let buf = ""; for (;;) { const { done, value } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); if (buf.includes("session.status_idle") && buf.lastIndexOf("session.status_idle") > buf.indexOf("session.status_running")) { seenIdle = true; break; } } })();
    await fetch(`${base}/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] }) });
    await Promise.race([collect, new Promise((r) => setTimeout(r, 4000))]);
    reader.cancel().catch(() => {});
    expect(seenIdle).toBe(true);
    const rec1 = await getSess(session.id);
    expect(rec1?.status).toBe("idle");
    expect(rec1?.updated_at).not.toBe(rec0?.updated_at); // mirror advanced with activity

    // Archive → ma:sess = terminated (with a fresh grace TTL so an observer can read it).
    await fetch(`${base}/v1/sessions/${session.id}/archive`, { method: "POST", headers: H });
    const rec2 = await getSess(session.id);
    expect(rec2?.status).toBe("terminated");
    expect(Number(await c.sendCommand(["TTL", `ma:sess:${session.id}`]))).toBeGreaterThan(0);
  } finally {
    await app.shutdown();
    server.stop(true);
  }
});
