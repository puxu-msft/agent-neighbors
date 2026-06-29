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

test("co-mount serves a merged /healthz (both bridge + MA counters reachable)", async () => {
  const { fetch } = buildComposed({ dataDir: mkdtempSync(join(tmpdir(), "compose-")) });
  const r = await fetch(new Request("http://x/healthz"));
  expect(r.status).toBe(200);
  const b = await r.json();
  expect(b.status).toBe("ok");
  expect(b.bridge).toBeDefined();
  expect(b.ma).toBeDefined();                       // MA counters not shadowed by rc-bridge's /healthz
  expect(b.ma).toHaveProperty("events_emitted");
});

test("overlapping POST /v1/sessions selects adapter by anthropic-beta", async () => {
  const { fetch } = buildComposed({ dataDir: mkdtempSync(join(tmpdir(), "compose-")) });
  const maBeta = { "content-type": "application/json", "anthropic-beta": "managed-agents-2026-04-01" };
  const rcBeta = { "content-type": "application/json", "anthropic-beta": "ccr-byoc-2025-07-29" };

  // Seed MA resources (bridge env runs on the co-mounted engine — no real claude spawn).
  const env = await (await fetch(new Request("http://x/v1/environments", { method: "POST", headers: maBeta, body: JSON.stringify({ name: "e", config: { type: "bridge" } }) }))).json();
  const agent = await (await fetch(new Request("http://x/v1/agents", { method: "POST", headers: maBeta, body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }))).json();

  // MA beta → managed-agents-api: full session object.
  const ma = await (await fetch(new Request("http://x/v1/sessions", { method: "POST", headers: maBeta, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }))).json();
  expect(ma.type).toBe("session");
  expect(ma.environment_id).toBe(env.id);

  // Multi-token beta (RC token first, MA token present) still selects MA — match any token, not just the first.
  const mixed = { "content-type": "application/json", "anthropic-beta": "ccr-byoc-2025-07-29, managed-agents-2026-04-01" };
  const mx = await (await fetch(new Request("http://x/v1/sessions", { method: "POST", headers: mixed, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }))).json();
  expect(mx.type).toBe("session");

  // RC beta → rc-bridge: bare {id}, not a full session object.
  const rc = await (await fetch(new Request("http://x/v1/sessions", { method: "POST", headers: rcBeta, body: JSON.stringify({ title: "t" }) }))).json();
  expect(rc.id).toBeDefined();
  expect(rc.type).toBeUndefined();

  // Absent beta → default RC (preserves prior fall-through behavior).
  const dflt = await (await fetch(new Request("http://x/v1/sessions", { method: "POST", body: JSON.stringify({ title: "t" }) }))).json();
  expect(dflt.id).toBeDefined();
  expect(dflt.type).toBeUndefined();
});

test("MA fall-through still sees the body after RC drains it (clone guard)", async () => {
  const { fetch } = buildComposed({ dataDir: mkdtempSync(join(tmpdir(), "compose-")) });
  // POST /v1/agents is MA-only; it only reaches MA via fall-through after handleRcBridge.
  // Without req.clone() RC drains the body and MA sees an empty {} → 400. This guards that.
  const r = await fetch(new Request("http://x/v1/agents", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }));
  expect(r.status).toBe(200);
  expect((await r.json()).name).toBe("a");
});
