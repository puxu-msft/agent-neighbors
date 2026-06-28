import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

async function mkEnv(fetch: any, config: any) {
  return (await (await fetch(new Request("http://x/v1/environments", { method: "POST",
    body: JSON.stringify({ name: "e", config }) }))).json());
}

test("a bridge-type environment routes session execution to the bridge-driver", async () => {
  const engine = { enqueueWork: (w: any) => { (engine as any).last = w; } } as any;
  const { fetch } = buildServer({ claudeArgv: [], engine }); // inject a spy engine
  const env = await mkEnv(fetch, { type: "bridge" });
  const agent = await (await fetch(new Request("http://x/v1/agents", { method: "POST",
    body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }))).json();

  await fetch(new Request("http://x/v1/sessions", { method: "POST",
    body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }));
  expect(engine.last?.sessionId).toBeDefined(); // bridge path enqueued, not in-proc spawned
});
