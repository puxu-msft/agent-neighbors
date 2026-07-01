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
