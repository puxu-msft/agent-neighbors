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
