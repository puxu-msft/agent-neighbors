import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

test("GET /v1/agents lists created agents with pagination", async () => {
  const { fetch } = buildServer({ claudeArgv: [] });
  for (const n of ["a", "b", "c"])
    await fetch(new Request("http://x/v1/agents", { method: "POST",
      body: JSON.stringify({ name: n, model: "claude-opus-4-8" }) }));

  const page0 = await (await fetch(new Request("http://x/v1/agents?limit=2&page=0"))).json();
  expect(page0.data.length).toBe(2);
  const page1 = await (await fetch(new Request("http://x/v1/agents?limit=2&page=1"))).json();
  expect(page1.data.length).toBe(1);
});
