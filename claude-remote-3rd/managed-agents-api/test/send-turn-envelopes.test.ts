import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

// S4 P3 Deliverable 1 — pin the POST /v1/sessions/{id}/events HTTP envelopes AFTER the drive logic was
// extracted into the shared sendTurnInternal engine fn (F5). The route must re-wrap the discriminated
// result into today's EXACT envelopes: 409 terminated, 404 not-found, 400 invalid-type, 200 { data }.
// (The 409/400/tool_confirmation-accept cases are also covered by server.errors.test.ts; this file adds
// the 404 + success-shape pins the brief calls out, and re-confirms all four route through the engine fn.)

const H = { "content-type": "application/json" };

async function mk(app: any, base: string) {
  const agent = await (await app.fetch(new Request(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) }))).json();
  const env = await (await app.fetch(new Request(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) }))).json();
  const session = await (await app.fetch(new Request(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }))).json();
  return session;
}

const post = (app: any, base: string, id: string, events: unknown[]) =>
  app.fetch(new Request(`${base}/v1/sessions/${id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events }) }));

test("POST /events success returns 200 { data: echoedEvents } (stamped id + processed_at) via sendTurnInternal", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "env-ok" });
  const base = "http://x";
  const session = await mk(app, base);
  const res = await post(app, base, session.id, [{ type: "user.message", content: [{ type: "text", text: "hi" }] }]);
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(Array.isArray(body.data)).toBe(true);
  expect(body.data.length).toBe(1);
  expect(body.data[0].type).toBe("user.message");
  expect(typeof body.data[0].id).toBe("string"); // engine stamps an event id
  expect(body.data[0].processed_at).toBeTruthy(); // and a processed_at
  await app.shutdown();
});

test("POST /events to an unknown session id returns 404 not_found_error via sendTurnInternal", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "env-404" });
  const base = "http://x";
  const res = await post(app, base, "session_does_not_exist", [{ type: "user.message", content: [{ type: "text", text: "hi" }] }]);
  expect(res.status).toBe(404);
  const body = await res.json();
  expect(body.error.type).toBe("not_found_error");
  await app.shutdown();
});

test("POST /events to a terminated session returns 409 invalid_request_error via sendTurnInternal", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "env-409" });
  const base = "http://x";
  const session = await mk(app, base);
  const archived = await app.fetch(new Request(`${base}/v1/sessions/${session.id}/archive`, { method: "POST", headers: H }));
  expect(archived.status).toBe(200);
  const res = await post(app, base, session.id, [{ type: "user.message", content: [{ type: "text", text: "hi" }] }]);
  expect(res.status).toBe(409);
  expect((await res.json()).error.type).toBe("invalid_request_error");
  await app.shutdown();
});

test("POST /events with an unsupported type returns 400 and applies NONE of the batch (validate-before-mutate)", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "env-400" });
  const base = "http://x";
  const session = await mk(app, base);
  // A valid event followed by an invalid one: the whole batch is rejected BEFORE the valid one is echoed.
  const res = await post(app, base, session.id, [{ type: "user.message", content: [{ type: "text", text: "hi" }] }, { type: "bogus.kind" }]);
  expect(res.status).toBe(400);
  expect((await res.json()).error.type).toBe("invalid_request_error");
  const hist = await (await app.fetch(new Request(`${base}/v1/sessions/${session.id}/events`, { headers: H }))).json();
  expect(hist.data.length).toBe(0); // nothing applied
  await app.shutdown();
});
