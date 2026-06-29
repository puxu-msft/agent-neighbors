import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

async function makeSession(base: string) {
  const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })).json();
  const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
  const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json();
  return session;
}

test("POST /events to an archived (terminated) session returns 409 invalid_request_error", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "err" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;

  const session = await makeSession(base);

  const archived = await fetch(`${base}/v1/sessions/${session.id}/archive`, { method: "POST", headers: H });
  expect(archived.status).toBe(200);

  const res = await fetch(`${base}/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] }) });
  expect(res.status).toBe(409);
  const body = await res.json();
  expect(body.error.type).toBe("invalid_request_error");

  server.stop(true);
});

test("POST /events with an unsupported event type returns 400 and appends nothing", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "err2" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;

  const session = await makeSession(base);

  // Batch: a valid event followed by an invalid one. Whole batch must be rejected BEFORE the valid one is appended/echoed (no partial application).
  const res = await fetch(`${base}/v1/sessions/${session.id}/events`, {
    method: "POST",
    headers: H,
    body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }, { type: "bogus.kind" }] }),
  });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error.type).toBe("invalid_request_error");

  const hist = await (await fetch(`${base}/v1/sessions/${session.id}/events`, { headers: H })).json();
  // The earlier valid event must NOT have been applied.
  expect(hist.data.some((e: any) => e.type === "user.message")).toBe(false);
  expect(hist.data.some((e: any) => e.type === "agent.message")).toBe(false);
  expect(hist.data.length).toBe(0);

  server.stop(true);
});

test("POST /events with user.tool_confirmation is accepted (not rejected by the allow-list)", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "err3" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;

  const session = await makeSession(base);
  // No pending gate exists; the Session treats it as an idempotent no-op, but the route must accept it.
  const res = await fetch(`${base}/v1/sessions/${session.id}/events`, {
    method: "POST",
    headers: H,
    body: JSON.stringify({ events: [{ type: "user.tool_confirmation", result: "allow", tool_use_id: "sevt_none" }] }),
  });
  expect(res.status).toBe(200);

  server.stop(true);
});
