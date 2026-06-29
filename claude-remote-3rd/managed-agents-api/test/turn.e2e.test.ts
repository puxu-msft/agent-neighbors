import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

test("official-shape turn: agent -> session -> send -> SSE yields running, message, idle", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "e2e" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

  const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })).json();
  expect(agent.id.startsWith("agent_")).toBe(true);
  expect(agent.version).toBeDefined();

  const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
  const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json();
  expect(session.status).toBe("idle");

  const sse = await fetch(`${base}/v1/sessions/${session.id}/events/stream`, { headers: H });
  const reader = sse.body!.getReader();
  const dec = new TextDecoder();
  const seen: string[] = [];
  const collect = (async () => {
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      for (const line of buf.split("\n")) if (line.startsWith("event: ")) seen.push(line.slice(7));
      if (seen.includes("session.status_idle")) break;
    }
  })();

  await fetch(`${base}/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] }) });

  await Promise.race([collect, new Promise((_, rej) => setTimeout(() => rej(new Error("SSE timeout")), 5000))]);

  expect(seen).toContain("session.status_running");
  expect(seen).toContain("agent.message");
  expect(seen).toContain("session.status_idle");

  const hist = await (await fetch(`${base}/v1/sessions/${session.id}/events`, { headers: H })).json();
  const msg = hist.data.find((e: any) => e.type === "agent.message");
  expect(msg.content[0].text).toBe("echo:hi");

  reader.cancel().catch(() => {});
  server.stop(true);
});
