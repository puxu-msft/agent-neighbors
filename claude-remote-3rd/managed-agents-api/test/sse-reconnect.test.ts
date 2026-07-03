import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

// Read an SSE body, collecting `event:` types and `id:` seq cursors, until `stopType` is seen or timeout.
async function collectSse(url: string, headers: Record<string, string>, stopType: string, ms = 5000) {
  const sse = await fetch(url, { headers });
  const reader = sse.body!.getReader();
  const dec = new TextDecoder();
  const events: string[] = [];
  const ids: number[] = [];
  const loop = (async () => {
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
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

test("SSE reconnect with Last-Event-ID replays only the gap from the durable log (no dup, no already-seen)", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "e2e" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  try {
    const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })).json();
    const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
    const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json();

    // Drive one turn while streaming, so the session produces events (running, agent.message, idle).
    const live = collectSse(`${base}/v1/sessions/${session.id}/events/stream`, H, "session.status_idle");
    await fetch(`${base}/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] }) });
    const first = await live;
    // Live stream framed an id: seq per event, strictly increasing from 0.
    expect(first.ids.length).toBeGreaterThan(0);
    expect(first.ids[0]).toBe(0);
    expect([...first.ids]).toEqual([...first.ids].sort((a, b) => a - b)); // monotonic

    // Durable log: N events, seq 0..N-1.
    const hist = await (await fetch(`${base}/v1/sessions/${session.id}/events`, { headers: H })).json();
    const N = hist.data.length;
    expect(N).toBeGreaterThanOrEqual(3); // running + agent.message + idle at least

    // Reconnect resuming after seq 0 → backfill must replay exactly seq 1..N-1, once each, never seq 0.
    const again = await collectSse(`${base}/v1/sessions/${session.id}/events/stream`, { ...H, "last-event-id": "0" }, "session.status_idle");
    expect(again.ids).toEqual(Array.from({ length: N - 1 }, (_, i) => i + 1)); // [1,2,...,N-1] exactly — no dup, no seq 0
    expect(again.events).toContain("session.status_idle");
    expect(Math.min(...again.ids)).toBeGreaterThan(0); // seq 0 (already seen) not re-delivered
  } finally {
    server.stop(true);
  }
});

test("SSE fresh connect (no Last-Event-ID) does not replay history — only future events", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "e2e2" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  try {
    const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })).json();
    const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
    const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json();

    // Drive a turn to populate the log.
    const live = collectSse(`${base}/v1/sessions/${session.id}/events/stream`, H, "session.status_idle");
    await fetch(`${base}/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] }) });
    await live;
    const N = (await (await fetch(`${base}/v1/sessions/${session.id}/events`, { headers: H })).json()).data.length;
    expect(N).toBeGreaterThanOrEqual(3);

    // Fresh reconnect (no cursor) then a short read window: it must NOT replay the N historical events.
    const sse = await fetch(`${base}/v1/sessions/${session.id}/events/stream`, { headers: H });
    const reader = sse.body!.getReader();
    const dec = new TextDecoder();
    const ids: number[] = [];
    const loop = (async () => {
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split("\n"); buf = lines.pop() ?? "";
        for (const line of lines) if (line.startsWith("id: ")) ids.push(Number(line.slice(4)));
      }
    })();
    await Promise.race([loop, new Promise((r) => setTimeout(r, 400))]); // brief window; expect no backfill frames
    reader.cancel().catch(() => {});
    expect(ids).toEqual([]); // fresh connect replayed nothing (only future events would carry id:)
  } finally {
    server.stop(true);
  }
});
