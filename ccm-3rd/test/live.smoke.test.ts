import { test, expect } from "bun:test";
import { buildServer } from "../src/server";

const live = process.env.CCM_LIVE === "1" ? test : test.skip;

live("real claude completes a trivial turn end-to-end", async () => {
  const app = buildServer({ claudeArgv: ["claude", "--print", "--verbose", "--output-format", "stream-json", "--input-format", "stream-json"], salt: "live" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  const H = { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY ?? "x", "anthropic-beta": "managed-agents-2026-04-01" };

  const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-haiku-4-5-20251001" }) })).json();
  const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
  const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json();

  const sse = await fetch(`${base}/v1/sessions/${session.id}/events/stream`, { headers: H });
  const reader = sse.body!.getReader();
  const dec = new TextDecoder();
  let sawIdle = false, sawMsg = false;
  const collect = (async () => {
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      if (buf.includes("event: agent.message")) sawMsg = true;
      if (buf.includes("event: session.status_idle")) { sawIdle = true; break; }
    }
  })();

  await fetch(`${base}/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: "Reply with exactly: ok" }] }) });
  await Promise.race([collect, new Promise((_, rej) => setTimeout(() => rej(new Error("live timeout")), 60000))]);

  expect(sawMsg).toBe(true);
  expect(sawIdle).toBe(true);
  reader.cancel().catch(() => {});
  server.stop(true);
});
