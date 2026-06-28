import { test, expect } from "bun:test";
import { negotiate, register } from "../api-compat";

test("unknown/2026-04 beta is identity passthrough to canonical", () => {
  const compat = negotiate("managed-agents-2026-04-01");
  const req = { agent: "agent_1", environment_id: "env_1" };
  expect(compat.toCanonical(req)).toEqual(req);
  expect(compat.fromCanonical({ ok: true })).toEqual({ ok: true });
});

test("a registered version's mappers are used (the point-fix seam)", () => {
  register("test-2000-01-01", {
    toCanonical: (r: any) => ({ ...r, mapped: true }),
    fromCanonical: (r: any) => ({ ...r, out: true }),
  });
  const compat = negotiate("test-2000-01-01");
  expect(compat.toCanonical({ a: 1 })).toEqual({ a: 1, mapped: true });
  expect(compat.fromCanonical({ b: 2 })).toEqual({ b: 2, out: true });
});
