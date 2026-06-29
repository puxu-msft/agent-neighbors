import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

const H = { "content-type": "application/json" };

test("oversized body (by content-length) is rejected 413 before buffering", async () => {
  const { fetch } = buildServer({ claudeArgv: [] });
  const big = "x".repeat(64);
  // forge a content-length far above the 1 MiB default cap
  const r = await fetch(new Request("http://x/v1/agents", { method: "POST", headers: { ...H, "content-length": String(2_000_000) }, body: big }));
  expect(r.status).toBe(413);
});

test("event batch beyond the cap is rejected 400", async () => {
  process.env.MA_MAX_EVENT_BATCH = "3";
  try {
    const { fetch } = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "cap" });
    const agent = await (await fetch(new Request("http://x/v1/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "a", model: "m" }) }))).json() as any;
    const env = await (await fetch(new Request("http://x/v1/environments", { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) }))).json() as any;
    const session = await (await fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }))).json() as any;
    const ev = { type: "user.message", content: [{ type: "text", text: "hi" }] };
    const r = await fetch(new Request(`http://x/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [ev, ev, ev, ev] }) }));
    expect(r.status).toBe(400);
  } finally { delete process.env.MA_MAX_EVENT_BATCH; }
});

test("creating beyond the live-session cap is rejected 503", async () => {
  process.env.MA_MAX_SESSIONS = "1";
  try {
    const { fetch } = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "cap2" });
    const agent = await (await fetch(new Request("http://x/v1/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "a", model: "m" }) }))).json() as any;
    const env = await (await fetch(new Request("http://x/v1/environments", { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) }))).json() as any;
    const first = await fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }));
    expect(first.status).toBe(200);
    const second = await fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }));
    expect(second.status).toBe(503);
  } finally { delete process.env.MA_MAX_SESSIONS; }
});

test("shutdown() stops in-proc cloud sessions (kills their child)", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "shut" });
  const agent = await (await app.fetch(new Request("http://x/v1/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "a", model: "m" }) }))).json() as any;
  const env = await (await app.fetch(new Request("http://x/v1/environments", { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) }))).json() as any;
  const session = await (await app.fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }))).json() as any;
  expect(session.status).toBe("idle");
  expect(() => app.shutdown()).not.toThrow(); // stops the live session's child without error
});
