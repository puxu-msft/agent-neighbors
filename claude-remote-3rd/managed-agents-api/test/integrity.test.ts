import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

test("POST /v1/sessions rejects an unknown environment_id (no silent stub)", async () => {
  const { fetch } = buildServer({ claudeArgv: [] });
  const agent = await (await fetch(new Request("http://x/v1/agents", { method: "POST",
    body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }))).json();

  const res = await fetch(new Request("http://x/v1/sessions", { method: "POST",
    body: JSON.stringify({ agent: agent.id, environment_id: "env_does_not_exist" }) }));
  expect(res.status).toBe(404);
  const body = await res.json();
  expect(body.error.type).toBe("not_found_error");
});

test("POST /v1/sessions rejects an unknown agent id (no synthesized stub)", async () => {
  const { fetch } = buildServer({ claudeArgv: [] });
  const env = await (await fetch(new Request("http://x/v1/environments", { method: "POST",
    body: JSON.stringify({ config: { type: "cloud" } }) }))).json();

  const res = await fetch(new Request("http://x/v1/sessions", { method: "POST",
    body: JSON.stringify({ agent: "agent_does_not_exist", environment_id: env.id }) }));
  expect(res.status).toBe(404);
  const body = await res.json();
  expect(body.error.type).toBe("not_found_error");
});

