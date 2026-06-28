import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngine } from "../../rc-bridge/engine/index.mjs";
import { buildServer } from "../routes/server";

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

test("a bridge worker `result` ingested via ingestWorkerEvent surfaces as session.status_idle", async () => {
  const engine = createEngine(mkdtempSync(join(tmpdir(), "be-")));
  const app = buildServer({ claudeArgv: [], engine });

  const env = await (await app.fetch(new Request("http://x/v1/environments", { method: "POST", headers: H, body: JSON.stringify({ name: "e", config: { type: "bridge" } }) }))).json();
  const agent = await (await app.fetch(new Request("http://x/v1/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }))).json();
  const session = await (await app.fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }))).json();

  // The bridge session enqueued work on the engine (execution backend B) and start() emitted status_running.
  expect(engine.claimWork(1000, 0)?.sessionId).toBe(session.id);

  // Feed the worker's terminal `result` batch back in (as the composition's ccr-ingress would).
  app.ingestWorkerEvent(session.id, { events: [{ payload: { type: "result", subtype: "success" } }] });

  const types = app.store.listEvents(session.id, { limit: 1000, page: 0 }).map((e) => e.type);
  expect(types).toContain("session.status_running"); // emitted at start()
  expect(types).toContain("session.status_idle"); // surfaced from the worker result
  expect(app.store.getSession(session.id)?.status).toBe("idle"); // status transition recorded
});

test("ingestWorkerEvent for an unknown session is a harmless no-op", () => {
  const engine = createEngine(mkdtempSync(join(tmpdir(), "be-")));
  const app = buildServer({ claudeArgv: [], engine });
  expect(() => app.ingestWorkerEvent("session_nope", { events: [{ payload: { type: "result" } }] })).not.toThrow();
});
