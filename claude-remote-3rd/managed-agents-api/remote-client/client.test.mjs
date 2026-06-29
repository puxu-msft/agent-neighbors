import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";
import { createSession, runTurn } from "./client.mjs";

// The remote client drives a real session over the public events surface — create,
// SSE stream, send turn — exactly as a claude.ai/code client would. Unbilled: cloud
// env runs the deterministic fake-claude fixture, not a real inference turn.
test("remote client drives a session over HTTP: create -> stream -> send -> idle", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/../test/fixtures/fake-claude.mjs`], salt: "rc" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };
  try {
    const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })).json();
    const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();

    const session = await createSession(base, { agent: agent.id, environmentId: env.id });
    expect(session.type).toBe("session");

    const seen = await runTurn(base, session.id, "ping");
    expect(seen).toContain("session.status_running");
    expect(seen).toContain("agent.message");
    expect(seen[seen.length - 1]).toBe("session.status_idle");
  } finally { server.stop(true); }
});
