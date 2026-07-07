import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

// S4 P2 F6 — envelope-fidelity pins for POST /v1/sessions. The create logic moves into
// `createSessionInternal` (shared with spawn_peer); these tests lock that the EXTERNAL /v1
// HTTP contract (status + error `type` + message, and the success body) is unchanged by the
// refactor. Behaviour-first: assert the envelope fields, not a byte-pinned template blob.

const H = { "content-type": "application/json" };

function app() {
  const a = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: `env-${Math.random().toString(36).slice(2)}` });
  const server = Bun.serve({ port: 0, fetch: a.fetch });
  return { a, server, base: `http://localhost:${server.port}` };
}

test("400 invalid_request_error when agent + environment_id are missing", async () => {
  const { server, base } = app();
  try {
    const res = await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({}) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.message).toBe("agent and environment_id are required");
  } finally { server.stop(true); }
});

test("404 not_found_error when the environment_id is unknown", async () => {
  const { server, base } = app();
  try {
    const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) })).json();
    const res = await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: "env_nope" }) });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error.type).toBe("not_found_error");
    expect(body.error.message).toBe("environment not found");
  } finally { server.stop(true); }
});

test("404 not_found_error when the agent id is unknown", async () => {
  const { server, base } = app();
  try {
    const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
    const res = await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: "agent_nope", environment_id: env.id }) });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error.type).toBe("not_found_error");
    expect(body.error.message).toBe("agent not found");
  } finally { server.stop(true); }
});

test("409 invalid_request_error when the claude_session_id is already held by a live session", async () => {
  const { a, server, base } = app();
  try {
    const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) })).json();
    const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
    const claude_session_id = "11111111-2222-3333-4444-555555555555";
    // First create claims the id (a live cloud session holds it).
    const first = await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id, claude_session_id }) });
    expect(first.status).toBe(200);
    // Second create with the SAME id collides → 409.
    const res = await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id, claude_session_id }) });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.message).toBe("claude_session_id already in use");
    await a.shutdown();
  } finally { server.stop(true); }
});

test("200 success returns the created session object (cloud)", async () => {
  const { a, server, base } = app();
  try {
    const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) })).json();
    const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
    const res = await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.type).toBe("session");
    expect(typeof body.id).toBe("string");
    expect(body.status).toBe("idle");
    expect(body.environment_id).toBe(env.id);
    expect(body.agent.id).toBe(agent.id);
    await a.shutdown();
  } finally { server.stop(true); }
});
