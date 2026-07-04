// codex-e2e — billed real-codex E2E through MA HTTP. GATED: only runs a real
// Codex turn when CODEX_BROKER_E2E_BILL=1. Skips at $0 otherwise.
//
// Verifies the full shipped path: spawn a real codex app-server → CodexConnection
// → buildServer({codexConnection}) → POST /environments{type:codex} → /sessions
// → /events{user.message} → the assistant reply surfaces as an agent.message
// event. Teardown closes the connection (no orphan app-server).
//
// Run (billed): CODEX_BROKER_E2E_BILL=1 bun test test/codex-e2e.test.ts
import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";
import { connectCodex } from "../../codex-broker/src/codex/transport.mjs";
import { CodexConnection } from "../../codex-broker/src/codex/connection.mjs";

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };
const BILLED = process.env.CODEX_BROKER_E2E_BILL === "1";

test.if(BILLED)("real codex turn through MA HTTP surfaces an agent.message", async () => {
  const client = await connectCodex(process.cwd(), {});
  const connection = new CodexConnection(client, {});
  const app = buildServer({ claudeArgv: [], codexConnection: connection });
  try {
    const env = await (await app.fetch(new Request("http://x/v1/environments", { method: "POST", headers: H, body: JSON.stringify({ name: "e", config: { type: "codex" } }) }))).json();
    const agent = await (await app.fetch(new Request("http://x/v1/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }))).json();
    const session = await (await app.fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }))).json();

    await app.fetch(new Request(`http://x/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: "Reply with exactly the word READY and nothing else." }] }) }));

    // Wait for the turn to complete (an idle end_turn OR an agent.message), then
    // read the assistant text — mirroring the verified probe (cold MCP startup
    // can push the first turn well past a minute, so poll generously).
    let got = "";
    for (let i = 0; i < 300; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const evs = app.store.listEvents(session.id, { limit: 200, page: 0 });
      const msg = evs.find((e: any) => e.type === "agent.message");
      if (msg) { got = (msg as any).content?.map((b: any) => b.text ?? "").join("") ?? ""; break; }
      const idle = evs.some((e: any) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn");
      if (idle) { // turn ended; grab any message that landed with it
        const m2 = app.store.listEvents(session.id, { limit: 200, page: 0 }).find((e: any) => e.type === "agent.message");
        got = (m2 as any)?.content?.map((b: any) => b.text ?? "").join("") ?? "";
        break;
      }
    }
    console.log("MA agent.message:", JSON.stringify(got));
    expect(got.length).toBeGreaterThan(0);
    expect(/READY/i.test(got)).toBe(true);
  } finally {
    await connection.close();
  }
}, 180_000);

test.if(!BILLED)("codex-e2e skipped at $0 (set CODEX_BROKER_E2E_BILL=1)", () => {
  expect(true).toBe(true);
});
