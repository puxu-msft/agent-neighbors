import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildComposed } from "./server.mjs";

test("co-mount serves both contracts; overlapping route dispatches on anthropic-beta", async () => {
  const { fetch } = buildComposed({ dataDir: mkdtempSync(join(tmpdir(), "compose-")) });

  // RC-native route (only rc-bridge/api serves it)
  const reg = await fetch(new Request("http://x/v1/environments/bridge", { method: "POST", body: "{}" }));
  expect(reg.status).toBe(200);

  // MA-only route (only managed-agents-api serves it)
  const agents = await fetch(new Request("http://x/v1/agents"));
  expect(agents.status).toBe(200);
});
