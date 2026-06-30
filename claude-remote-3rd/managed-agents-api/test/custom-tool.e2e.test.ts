import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

// Full HTTP custom_tool round-trip: a client-registered tool is exposed to the agent over the MCP
// control channel; the agent's tools/call surfaces as agent.custom_tool_use + requires_action, and a
// user.custom_tool_result fulfills it (the client-implemented-tool path the PoC descoped).
test("custom_tool: tools/call -> agent.custom_tool_use + requires_action -> custom_tool_result -> resume", async () => {
  const app = buildServer({
    claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude-tool.mjs`],
    salt: "ct",
    customTools: [{ name: "get_thing", description: "Gets a thing" }],
  });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;

  const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })).json();
  const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
  const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json();

  const sse = await fetch(`${base}/v1/sessions/${session.id}/events/stream`, { headers: H });
  const reader = sse.body!.getReader();
  const dec = new TextDecoder();
  const events: any[] = [];
  const collect = (async () => {
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let sep: number;
      while ((sep = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, sep); buf = buf.slice(sep + 2);
        const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
        if (dataLine) { try { events.push(JSON.parse(dataLine.slice(6))); } catch {} }
      }
      if (events.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn")) break;
    }
  })();
  const waitFor = async (pred: () => boolean, ms = 5000) => {
    const t0 = Date.now();
    while (!pred()) { if (Date.now() - t0 > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 10)); }
  };

  await fetch(`${base}/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "USE_CUSTOM" }] }] }) });

  await waitFor(() => events.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "requires_action"));
  const use = events.find((e) => e.type === "agent.custom_tool_use");
  expect(use.name).toBe("get_thing");
  const gate = events.find((e) => e.stop_reason?.type === "requires_action");
  expect(gate.stop_reason.event_ids).toEqual([use.id]);

  // Fulfill the tool client-side.
  await fetch(`${base}/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.custom_tool_result", custom_tool_use_id: use.id, content: [{ type: "text", text: "RESULT-42" }] }] }) });

  await Promise.race([collect, new Promise((_, rej) => setTimeout(() => rej(new Error("resume timeout")), 5000))]);
  // The fabricated result reached the model (the fake echoes "custom:<result text>").
  const msg = events.find((e) => e.type === "agent.message");
  expect(msg.content[0].text).toBe("custom:RESULT-42");
  expect(events.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn")).toBe(true);

  reader.cancel().catch(() => {});
  server.stop(true);
});
