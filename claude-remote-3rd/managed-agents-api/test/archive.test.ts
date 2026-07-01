import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

// P1-8: archiving a live session must drain its SSE subscribers with a terminal event so every
// stream closes deterministically — not linger (heartbeat + closure retained) until the client aborts.
test("archiving a live session emits session.status_terminated to SSE and closes the stream", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "arch" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  try {
    const base = `http://localhost:${server.port}`;
    const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })).json();
    const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
    const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json();

    const sse = await fetch(`${base}/v1/sessions/${session.id}/events/stream`, { headers: H });
    const reader = sse.body!.getReader();
    const dec = new TextDecoder();
    const seen: string[] = [];
    let closed = false;
    const collect = (async () => {
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) { closed = true; break; }
        buf += dec.decode(value, { stream: true });
        for (const line of buf.split("\n")) if (line.startsWith("event: ")) seen.push(line.slice(7));
      }
    })();

    await new Promise((r) => setTimeout(r, 100)); // let the SSE subscriber register
    await fetch(`${base}/v1/sessions/${session.id}/archive`, { method: "POST", headers: H });

    // With the fix the stream closes on its own; without it, it lingers until this timeout fires.
    await Promise.race([collect, new Promise((_, rej) => setTimeout(() => rej(new Error("SSE stream did not close after archive")), 5000))]);

    expect(seen).toContain("session.status_terminated");
    expect(closed).toBe(true);
  } finally {
    server.stop(true);
  }
});
