import { test, expect, beforeAll, afterAll } from "bun:test";
import Anthropic, { toFile } from "@anthropic-ai/sdk";
import { buildServer } from "../routes/server";
import type { SessionObj, SessionStatus } from "../core/types";

// W2 — the FIVE GET list routes return the SDK `PageCursor` envelope `{ data, next_page: string|null }`
// (core/pagination.d.ts `PageCursorResponse`). The KEYSTONE oracle stands up a real `@anthropic-ai/sdk`
// client over loopback and auto-paginates `client.beta.skills.list({ limit })` / `.sessions.list({ limit })`:
// the SDK's OWN `PageCursor` reads `next_page`, echoes it back as `?page=<cursor>`, and stops on null OR an
// empty page. `next_page` is now the last item's id (W4 stable id-cursor); the SDK treats it as opaque, so
// the round-trip is unchanged. If ALL created items are yielded across MULTIPLE pages, the `next_page`→`?page`
// round-trips through the real SDK paginator — a true independent oracle, not a self-consistent hand-rolled
// encode↔decode. `/v1/agents` has NO SDK `.list()` (stub resource), so it's exercised by raw fetch for
// INTERNAL-CONSISTENCY only (documented ma-only list; not SDK-verified).

const SKILL_MD = (name: string) => `---\nname: ${name}\ndescription: pagecursor oracle skill ${name}\n---\n# ${name}\n`;

function client(base: string): Anthropic {
  return new Anthropic({ apiKey: "sk-dummy", baseURL: base, maxRetries: 0 });
}

// A minimal store-injectable SessionObj (no real spawn) — the HTTP `/v1/sessions` route lists the store set
// straight, so the SDK's sessions.list paginator sees exactly these injected rows.
function fakeSession(id: string, status: SessionStatus = "idle"): SessionObj {
  return {
    type: "session",
    id,
    title: null,
    status,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    archived_at: null,
    environment_id: "env-x",
    agent: { id: "agent-x", model: "claude-opus-4-8" } as any,
    resources: [],
    outcome_evaluations: [],
    stats: {},
    usage: {},
    vault_ids: [],
    metadata: {},
  };
}

let app: ReturnType<typeof buildServer>;
let server: ReturnType<typeof Bun.serve>;
let base: string;
let c: Anthropic;
beforeAll(() => {
  app = buildServer({ claudeArgv: [], salt: "pagecursor" });
  server = Bun.serve({ port: 0, fetch: app.fetch });
  base = `http://localhost:${server.port}`;
  c = client(base);
});
afterAll(() => server.stop(true));

// ─────────── the keystone: real SDK auto-pagination over MULTIPLE pages (skills) ───────────

test("W2 skills — the real SDK PageCursor auto-paginates ALL items across multiple pages", async () => {
  // 3 skills, limit 2 ⇒ page0 yields 2 (full ⇒ next_page:'1'), page1 yields 1 (short ⇒ next_page:null).
  const created: string[] = [];
  for (const name of ["sk-alpha", "sk-beta", "sk-gamma"]) {
    const s = await c.beta.skills.create({ files: [await toFile(Buffer.from(SKILL_MD(name)), `${name}/SKILL.md`)] });
    created.push(s.id);
  }

  const seen: string[] = [];
  // The SDK's OWN paginator: reads next_page, re-issues ?page=<n>, stops on null/empty page. Iterating it to
  // exhaustion proves the cursor round-trips — if next_page didn't advance, we'd loop or miss items.
  for await (const skill of c.beta.skills.list({ limit: 2 })) seen.push((skill as any).id);

  // ALL 3 created ids are yielded (crossing the 2-item page boundary ⇒ page 2 was fetched via ?page=<id cursor>).
  for (const id of created) expect(seen).toContain(id);
  expect(seen.length).toBeGreaterThanOrEqual(3);
});

// last/only page ⇒ next_page null (raw, to inspect the envelope the SDK stops on).
test("W2 skills — next_page is null on the last page (short slice)", async () => {
  const r = await (await app.fetch(new Request(`http://x/v1/skills?limit=1000`))).json();
  expect(Array.isArray(r.data)).toBe(true);
  expect(r.next_page).toBeNull(); // 3 items < limit 1000 ⇒ short ⇒ null
});

// ─────────── the same oracle over sessions (also an SDK PageCursor) ───────────

test("W2 sessions — the real SDK PageCursor auto-paginates ALL injected sessions across pages", async () => {
  const ids = ["sess-p-1", "sess-p-2", "sess-p-3"];
  for (const id of ids) app.store.putSession(fakeSession(id));

  const seen: string[] = [];
  for await (const s of c.beta.sessions.list({ limit: 2 })) seen.push((s as any).id);

  for (const id of ids) expect(seen).toContain(id);
  expect(seen.length).toBeGreaterThanOrEqual(3);
});

// ─────────── the versions route is NOW paged (was: returned ALL) ───────────

test("W2 versions — /v1/skills/{id}/versions now pages + returns the PageCursor envelope", async () => {
  // A skill starts at version 1; add versions until we have N=4 total, then page with limit 2.
  const skill = await c.beta.skills.create({ files: [await toFile(Buffer.from(SKILL_MD("ver-skill")), "ver-skill/SKILL.md")] });
  for (let i = 0; i < 3; i++) {
    await c.beta.skills.versions.create(skill.id, { files: [await toFile(Buffer.from(SKILL_MD("ver-skill")), "ver-skill/SKILL.md")] });
  }

  // Raw-fetch the envelope directly: page0 full (2 ⇒ next_page = 2nd version's id), then page1 via that
  // opaque id cursor (id > cursor ⇒ the next 2 ⇒ next_page = 4th version's id).
  const p0 = await (await app.fetch(new Request(`http://x/v1/skills/${skill.id}/versions?limit=2`))).json();
  expect(p0.data.length).toBe(2);
  expect(p0.next_page).toBe(p0.data[1].id); // last returned version id (not a page index)
  const p1 = await (await app.fetch(new Request(`http://x/v1/skills/${skill.id}/versions?limit=2&page=${p0.next_page}`))).json();
  expect(p1.data.length).toBe(2);
  expect(p1.next_page).toBe(p1.data[1].id);

  // And through the real SDK paginator: ALL 4 versions yielded across pages.
  const seen: number[] = [];
  for await (const v of c.beta.skills.versions.list(skill.id, { limit: 2 })) seen.push((v as any).version);
  expect(seen.length).toBe(4);
});

// ─────────── every one of the 5 routes carries a next_page key (null or string) ───────────

test("W2 — all 5 GET list routes return a next_page key (null or string)", async () => {
  // 1. /v1/agents (ma-only list — internal consistency, no SDK .list())
  await app.fetch(new Request("http://x/v1/agents", { method: "POST", body: JSON.stringify({ name: "ag", model: "claude-opus-4-8" }) }));
  // 5. /v1/skills/{id}/versions needs an existing skill
  const skill = await c.beta.skills.create({ files: [await toFile(Buffer.from(SKILL_MD("nk-skill")), "nk-skill/SKILL.md")] });
  app.store.putSession(fakeSession("sess-key-1"));

  const routes = [
    "http://x/v1/agents",
    "http://x/v1/sessions",
    "http://x/v1/sessions/sess-key-1/events",
    "http://x/v1/skills",
    `http://x/v1/skills/${skill.id}/versions`,
  ];
  for (const u of routes) {
    const r = await (await app.fetch(new Request(u))).json();
    expect(Array.isArray(r.data)).toBe(true);
    expect(r).toHaveProperty("next_page");
    expect(r.next_page === null || typeof r.next_page === "string").toBe(true);
  }
});
