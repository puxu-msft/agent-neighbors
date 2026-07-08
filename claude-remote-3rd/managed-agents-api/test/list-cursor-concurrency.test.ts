import { test, expect, beforeEach } from "bun:test";
import { buildServer } from "../routes/server";

// W4 — the id-cursor's whole point: pagination that is STABLE under concurrent insert/delete, where the
// prior offset (`?page=<n>`) would skip or duplicate rows. `next_page` is now the last returned item's `id`
// (not a page index); `?page=<id>` returns items with `id > cursor` (in id order). These oracles delete /
// insert a row BETWEEN two page fetches and assert NO skip and NO dup — assertions that FAIL on an offset
// impl (which slices by a shifted index) and PASS on the value-cursor.

let app: ReturnType<typeof buildServer>;
beforeEach(() => {
  // salt → deterministic counter ids, but we inject skills with EXPLICIT lexicographic ids for a crisp oracle.
  app = buildServer({ claudeArgv: [], salt: "cursor-conc" });
});

// Inject a content-free skill row with a chosen id straight into the store (Map insertion order == id order,
// the W4 precondition). Bypasses the multipart upload — we only exercise the LIST route's cursor here.
const mkSkill = (id: string): void =>
  app.store.skills.putSkill({
    type: "skill", id, display_title: null, source: "custom", latest_version: null,
    created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
  });

const listSkills = async (query: string): Promise<{ data: { id: string }[]; next_page: string | null }> =>
  (await app.fetch(new Request(`http://x/v1/skills${query}`))).json();

test("W4 delete-between-pages: an already-returned item deleted → page 2 has NO skip, NO dup", async () => {
  for (const id of ["skill_a", "skill_b", "skill_c", "skill_d"]) mkSkill(id);

  const p1 = await listSkills("?limit=2");
  expect(p1.data.map((s) => s.id)).toEqual(["skill_a", "skill_b"]);
  expect(p1.next_page).toBe("skill_b"); // full page ⇒ next_page = the LAST returned id (not "1")

  // A concurrent request DELETES an already-returned page-1 item, shifting every index after it.
  app.store.skills.deleteSkill("skill_a");

  // Page 2 via the opaque cursor the SDK would echo (?page = page-1's next_page = "skill_b").
  const p2 = await listSkills(`?limit=2&page=${p1.next_page}`);
  // THE W4 WIN — the no-skip/no-dup assertion:
  //   value-cursor: id > "skill_b" ⇒ [skill_c, skill_d]  ✓ (skill_c NOT skipped, skill_b NOT duplicated)
  //   old offset (page=1 ⇒ slice(2,4) of the now-[b,c,d] list) ⇒ [skill_d]  ✗ (skill_c SKIPPED)
  expect(p2.data.map((s) => s.id)).toEqual(["skill_c", "skill_d"]);
  expect(p2.next_page).toBe("skill_d"); // a full page (2 == limit) ⇒ the last id; a further fetch is empty
  const p3 = await listSkills(`?limit=2&page=${p2.next_page}`);
  expect(p3.data).toEqual([]);
  expect(p3.next_page).toBeNull();
});

test("W4 insert-between-pages: a later-id item inserted after a page was passed appears ONLY at the end", async () => {
  for (const id of ["skill_a", "skill_b", "skill_c", "skill_d"]) mkSkill(id);

  const p1 = await listSkills("?limit=2");
  expect(p1.data.map((s) => s.id)).toEqual(["skill_a", "skill_b"]);

  // INSERT a new item with a LATER id (a later ULID) AFTER page 1 was already returned.
  mkSkill("skill_e");

  const p2 = await listSkills(`?limit=2&page=${p1.next_page}`);
  expect(p2.data.map((s) => s.id)).toEqual(["skill_c", "skill_d"]); // e (later id) is NOT pulled onto this page
  const p3 = await listSkills(`?limit=2&page=${p2.next_page}`);
  expect(p3.data.map((s) => s.id)).toEqual(["skill_e"]); // e surfaces only at the end, never on an earlier page
  expect(p3.next_page).toBeNull();
});

test("W4 next_page: real id string on a full page, null on a short/empty page", async () => {
  const empty = await listSkills("?limit=2");
  expect(empty.data).toEqual([]);
  expect(empty.next_page).toBeNull(); // empty ⇒ null

  for (const id of ["skill_a", "skill_b"]) mkSkill(id);
  const full = await listSkills("?limit=2");
  expect(full.next_page).toBe("skill_b"); // exactly filled ⇒ the last id (a real string)
  const short = await listSkills("?limit=5");
  expect(short.next_page).toBeNull(); // 2 < 5 ⇒ short ⇒ null
});

test("W4 events route: seq-cursor pages events with no skip (O(log n), ordered by durable seq)", async () => {
  // Events are append-only; the route's opaque `?page=` cursor is the last event's durable seq (the indexed
  // ORDER BY key — no per-page json_extract id-resolve scan). Round-trip the cursor and assert no skip/dup;
  // treat next_page opaquely (never assert its literal value, so the test is not brittle to the encoding).
  for (let i = 1; i <= 3; i++) app.store.appendEvent("sess-ev", { id: `sevt_e${i}`, type: "agent.message", processed_at: "t" });

  const p0 = await (await app.fetch(new Request("http://x/v1/sessions/sess-ev/events?limit=2"))).json();
  expect(p0.data.map((e: { id: string }) => e.id)).toEqual(["sevt_e1", "sevt_e2"]);
  expect(p0.next_page).not.toBeNull(); // full page ⇒ an opaque cursor (its value is the last event's seq)

  const p1 = await (await app.fetch(new Request(`http://x/v1/sessions/sess-ev/events?limit=2&page=${p0.next_page}`))).json();
  expect(p1.data.map((e: { id: string }) => e.id)).toEqual(["sevt_e3"]);
  expect(p1.next_page).toBeNull();
});
