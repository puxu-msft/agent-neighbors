import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

// Full HTTP turn through the requires_action permission gate, end to end, with a deterministic
// fake claude (fake-claude-tool.mjs) that blocks on the control_response. This is the route↔Session
// integration the descoped PoC never exercised.
test("requires_action gate: tool prompt -> agent.tool_use + requires_action -> confirm -> resume -> end_turn", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude-tool.mjs`], salt: "ra" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;

  const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })).json();
  const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
  const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json();

  const sse = await fetch(`${base}/v1/sessions/${session.id}/events/stream`, { headers: H });
  const reader = sse.body!.getReader();
  const dec = new TextDecoder();
  const events: any[] = [];
  // Parse SSE frames (event:/data: pairs) and gate turn-end on a NON-requires_action idle (R4).
  const collect = (async () => {
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let sep: number;
      while ((sep = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
        if (!dataLine) continue;
        let data: any;
        try { data = JSON.parse(dataLine.slice(6)); } catch { continue; }
        events.push(data);
      }
      if (events.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn")) break;
    }
  })();

  const waitFor = async (pred: () => boolean, ms = 5000) => {
    const t0 = Date.now();
    while (!pred()) { if (Date.now() - t0 > ms) throw new Error("SSE timeout"); await new Promise((r) => setTimeout(r, 10)); }
  };

  await fetch(`${base}/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "please USE_TOOL" }] }] }) });

  // First the gate: agent.tool_use then a requires_action idle referencing its event id.
  await waitFor(() => events.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "requires_action"));
  const toolUse = events.find((e) => e.type === "agent.tool_use");
  expect(toolUse.name).toBe("Write");
  const gate = events.find((e) => e.stop_reason?.type === "requires_action");
  expect(gate.stop_reason.event_ids).toEqual([toolUse.id]);

  // Confirm allow -> the turn resumes and ends.
  await fetch(`${base}/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.tool_confirmation", result: "allow", tool_use_id: toolUse.id }] }) });

  await Promise.race([collect, new Promise((_, rej) => setTimeout(() => rej(new Error("resume timeout")), 5000))]);

  expect(events.some((e) => e.type === "agent.tool_result" && e.tool_use_id === toolUse.id)).toBe(true);
  expect(events.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn")).toBe(true);

  // History persists the event_ids on the requires_action idle.
  const hist = await (await fetch(`${base}/v1/sessions/${session.id}/events`, { headers: H })).json();
  const persistedGate = hist.data.find((e: any) => e.stop_reason?.type === "requires_action");
  expect(persistedGate.stop_reason.event_ids).toContain(toolUse.id);

  reader.cancel().catch(() => {});
  server.stop(true);
});
