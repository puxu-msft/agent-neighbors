import { test, expect } from "bun:test";
import { makeIdGen } from "../core/ids";

test("ids carry the requested prefix and are unique + monotonic", () => {
  const gen = makeIdGen("tst");
  const a = gen("agent");
  const b = gen("agent");
  expect(a.startsWith("agent_")).toBe(true);
  expect(b.startsWith("agent_")).toBe(true);
  expect(a).not.toBe(b);
});

test("each prefix maps to its wire form", () => {
  const gen = makeIdGen("tst");
  expect(gen("env").startsWith("env_")).toBe(true);
  expect(gen("session").startsWith("session_")).toBe(true);
  expect(gen("sevt").startsWith("sevt_")).toBe(true);
});

test("same salt + call order is deterministic (no Date.now/Math.random)", () => {
  const g1 = makeIdGen("fixed");
  const g2 = makeIdGen("fixed");
  expect(g1("agent")).toBe(g2("agent"));
});

// P0-2: production (no salt) mints ULID-backed ids that never collide across a
// restart. The old salt+counter reset to 0 each process, so two fresh generators
// produced identical ids — the durability-breaking collision this replaces.
test("no salt yields ULID-shaped ids (prefix + 26 Crockford chars)", () => {
  const gen = makeIdGen();
  expect(gen("session")).toMatch(/^session_[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(gen("agent")).toMatch(/^agent_[0-9A-HJKMNP-TV-Z]{26}$/);
});

test("no id collision across a restart boundary (fresh no-salt generators)", () => {
  const before = new Set<string>();
  const g1 = makeIdGen();
  for (let i = 0; i < 1000; i++) before.add(g1("session"));
  const g2 = makeIdGen(); // simulate a process restart: brand-new generator
  for (let i = 0; i < 1000; i++) expect(before.has(g2("session"))).toBe(false);
});

// W4 GUARD — the id-cursor pagination in Store.listAgents/listSessions + SkillsStore.listSkills/
// listSkillVersions compares ids as STRINGS (`id > afterId`) and relies on that matching INSERTION order.
// That holds ONLY while minted ids are FIXED-LENGTH + lexicographically-monotonic. A future makeIdGen
// refactor to an unpadded/variable-length id (e.g. a plain counter where "9" > "10" as a string) would
// SILENTLY break prod pagination with no ROUTE test catching it (only the events route self-defends via
// seq-resolution). These guards pin the invariant at its source so such a refactor trips HERE.
test("W4 cursor invariant: prod ULID ids are fixed-length + strictly ascending in mint order", () => {
  const gen = makeIdGen(); // prod path (no salt) — the real ULID generator the catalog cursor depends on
  const ids = Array.from({ length: 50 }, () => gen("skill"));
  // (a) FIXED length — every id is the same length (prefix + 26 Crockford chars). A variable-length refactor trips.
  const len = ids[0]!.length;
  for (const id of ids) expect(id.length).toBe(len);
  // (b) strictly ASCENDING as STRINGS in mint (== insertion) order — the exact property `id > afterId` needs.
  for (let i = 1; i < ids.length; i++) expect(ids[i]! > ids[i - 1]!).toBe(true);
  // (c) a lexicographic sort is identical to mint order (no reordering) — the cursor's core assumption.
  expect([...ids].sort()).toEqual(ids);
});

test("W4 cursor invariant: salt-path ids (test catalogs) are also fixed-length + strictly ascending", () => {
  const gen = makeIdGen("inv"); // salt path = deterministic counter, base36 zero-padded to 8 (padStart(8))
  const ids = Array.from({ length: 50 }, () => gen("skill")); // crosses the 1-digit→2-digit boundary (n=35→36)
  const len = ids[0]!.length;
  for (const id of ids) expect(id.length).toBe(len);
  for (let i = 1; i < ids.length; i++) expect(ids[i]! > ids[i - 1]!).toBe(true);
  expect([...ids].sort()).toEqual(ids);
});
