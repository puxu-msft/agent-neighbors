import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../routes/server";
import { DEFAULT_ARGV } from "../core/argv";

// S2 Task 4 (D) — GATED end-to-end A3 continuity proof. This drives a REAL `claude` through the full
// ma-api surface (buildServer → create → POST → hibernate → reawaken) and asserts the REAWAKENED worker
// actually RECALLS a secret established before hibernation. The oracle is the MODEL's real recall (the
// reply text contains the secret), NOT ma-api's own hibernated/idle state flag — a state flag can lie;
// the model remembering the codeword cannot.
//
// BILLED: it spawns real claude turns, so it is SKIPPED by default and only runs under CCM_LIVE=1. The
// controller runs it separately. `bun test` (no CCM_LIVE) must PARSE + SKIP it — never bill it here.
const live = process.env.CCM_LIVE === "1" ? test : test.skip;

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };
const jsonOf = (r: Response) => r.json() as Promise<any>;
const SECRET = "MAGENTA-OTTER-7712";

async function events(app: ReturnType<typeof buildServer>, id: string) {
  return (await jsonOf(await app.fetch(new Request(`http://x/v1/sessions/${id}/events`, { headers: H })))).data as any[];
}
// Poll until an agent.message whose text matches `pred` lands (or a turn ends without it).
async function waitAgentText(app: ReturnType<typeof buildServer>, id: string, pred: (t: string) => boolean, budgetMs = 90_000): Promise<string> {
  const t0 = Date.now();
  for (;;) {
    const evs = await events(app, id);
    for (const e of evs) {
      if (e.type === "agent.message") {
        const text = (e.content ?? []).map((b: any) => b?.text ?? "").join("");
        if (pred(text)) return text;
      }
    }
    if (Date.now() - t0 > budgetMs) throw new Error("timeout waiting for matching agent.message");
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function drive(mode: "inherit" | "isolated") {
  // A tiny idle window forces the idle-reclaim → hibernate path quickly after the first turn settles.
  process.env.MA_IDLE_MS = "800";
  if (mode === "isolated") process.env.MA_WORKER_CONFIG_MODE = "isolated";
  else delete process.env.MA_WORKER_CONFIG_MODE;
  const dataDir = mkdtempSync(join(tmpdir(), `a3-live-${mode}-`));
  const app = buildServer({ claudeArgv: DEFAULT_ARGV, dataDir });
  try {
    const agent = await jsonOf(await app.fetch(new Request("http://x/v1/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })));
    const env = await jsonOf(await app.fetch(new Request("http://x/v1/environments", { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })));
    // Real claude requires a UUID session-id (the S3 finding); mint one explicitly.
    const claudeSessionId = crypto.randomUUID();
    const session = await jsonOf(await app.fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id, claude_session_id: claudeSessionId }) })));

    // Turn 1: establish the distinctive secret.
    await app.fetch(new Request(`http://x/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: `Please remember this codeword exactly: ${SECRET}. Just acknowledge.` }] }] }) }));
    await waitAgentText(app, session.id, () => true); // turn 1 produced a reply

    // Force hibernation: wait past the idle window so idle-reclaim hibernates the resumable session.
    const t0 = Date.now();
    for (;;) {
      const s = await jsonOf(await app.fetch(new Request(`http://x/v1/sessions/${session.id}`, { headers: H })));
      const rt = JSON.parse(s.metadata["ma:runtime"]);
      if (rt.hibernated) break;
      if (Date.now() - t0 > 10_000) throw new Error("session did not hibernate within 10s");
      await new Promise((r) => setTimeout(r, 200));
    }

    // Turn 2: a follow-up inbound REAWAKENS via `claude --resume` — the reawakened worker must RECALL.
    await app.fetch(new Request(`http://x/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "What was the exact codeword I asked you to remember? Reply with just the codeword." }] }] }) }));
    const recall = await waitAgentText(app, session.id, (t) => t.includes(SECRET));
    expect(recall).toContain(SECRET); // the model's ACTUAL recall through ma-api — real continuity
  } finally {
    await app.shutdown();
    delete process.env.MA_IDLE_MS;
    delete process.env.MA_WORKER_CONFIG_MODE;
  }
}

// inherit mode (default ~/.claude) — H4 proved inherit; this confirms it end-to-end THROUGH ma-api.
live("A3 continuity through ma-api: reawakened worker recalls the secret (inherit mode)", async () => {
  await drive("inherit");
}, 180_000);

// isolated mode (a dedicated per-session config_dir) — §0 proved isolated; confirm end-to-end here.
live("A3 continuity through ma-api: reawakened worker recalls the secret (isolated config_dir)", async () => {
  await drive("isolated");
}, 180_000);
