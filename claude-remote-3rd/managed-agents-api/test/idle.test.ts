import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../routes/server";

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };
const jsonOf = (r: Response) => r.json() as Promise<any>;

async function makeSession(app: ReturnType<typeof buildServer>) {
  const agent = await jsonOf(await app.fetch(new Request("http://x/v1/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })));
  const env = await jsonOf(await app.fetch(new Request("http://x/v1/environments", { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })));
  const session = await jsonOf(await app.fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })));
  return session;
}

// P1-4: an abandoned cloud session (holds a claude child) must be reclaimed after an idle timeout —
// terminated, its child stopped, and its live entry (session-cap slot) freed. S2 Phase 3: idle-reclaim
// now HIBERNATES a resumable cloud session by default; MA_HIBERNATE=0 is the byte-equivalent opt-out
// that keeps the pre-S2 terminate behavior this test pins (the hibernate path is covered in reawaken.test.ts).
test("an idle cloud session is reclaimed after the configured timeout", async () => {
  process.env.MA_IDLE_MS = "200";
  process.env.MA_HIBERNATE = "0"; // opt out of hibernate so idle-reclaim terminates (pre-S2 behavior)
  try {
    const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "idle", dataDir: mkdtempSync(join(tmpdir(), "idle-")) });
    const session = await makeSession(app);
    expect(session.status).toBe("idle");

    await new Promise((r) => setTimeout(r, 600)); // idle past the 200ms window

    const s = await jsonOf(await app.fetch(new Request(`http://x/v1/sessions/${session.id}`, { headers: H })));
    expect(s.status).toBe("terminated"); // reclaimed
    const post = await app.fetch(new Request(`http://x/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: "hi" }] }) }));
    expect(post.status).toBe(409); // live entry freed → terminal, not a live 200
    const evs = await jsonOf(await app.fetch(new Request(`http://x/v1/sessions/${session.id}/events`, { headers: H })));
    expect(evs.data.map((e: { type: string }) => e.type)).toContain("session.status_terminated");
  } finally {
    delete process.env.MA_IDLE_MS;
    delete process.env.MA_HIBERNATE;
  }
});

test("idle reclaim is disabled when MA_IDLE_MS=0", async () => {
  process.env.MA_IDLE_MS = "0";
  try {
    const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "noidle", dataDir: mkdtempSync(join(tmpdir(), "noidle-")) });
    const session = await makeSession(app);
    await new Promise((r) => setTimeout(r, 400));
    const s = await jsonOf(await app.fetch(new Request(`http://x/v1/sessions/${session.id}`, { headers: H })));
    expect(s.status).toBe("idle"); // not reclaimed — disabled
  } finally {
    delete process.env.MA_IDLE_MS;
  }
});
