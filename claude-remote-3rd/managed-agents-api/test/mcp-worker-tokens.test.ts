import { test, expect } from "bun:test";
import { createWorkerTokenRegistry } from "../mcp/worker-tokens";

// S5 P1 — the per-worker token registry (F6/F10). mint → an unforgeable, ≥128-bit random token bound to
// a worker identity {sessionId, depth, treeId}; resolve → that identity (or undefined for unknown/revoked,
// identical outcome — no existence oracle); revoke(sessionId) drops it (wired into onSessionTerminal).
// In-memory; the token is never persisted/logged (asserted structurally by the registry surface itself).

test("mint → resolve round-trips the worker identity", () => {
  const reg = createWorkerTokenRegistry();
  const token = reg.mint("ma-sess-1", 2, "tree-A");
  expect(reg.resolve(token)).toEqual({ sessionId: "ma-sess-1", depth: 2, treeId: "tree-A" });
});

test("minted token is ≥128-bit random (high-entropy, unique, unguessable)", () => {
  const reg = createWorkerTokenRegistry();
  const a = reg.mint("s1", 0, "t1");
  const b = reg.mint("s2", 0, "t2");
  expect(a).not.toBe(b); // distinct sessions → distinct tokens
  // ≥128 bits of entropy: a base64url of ≥16 random bytes is ≥22 chars. We mint 32 bytes (256-bit) → ≥43.
  expect(a.length).toBeGreaterThanOrEqual(22);
  expect(/^[A-Za-z0-9_-]+$/.test(a)).toBe(true); // url-safe, no padding
});

test("resolve of an unknown token → undefined (no existence oracle)", () => {
  const reg = createWorkerTokenRegistry();
  reg.mint("s1", 1, "t1");
  expect(reg.resolve("never-minted")).toBeUndefined();
  expect(reg.resolve("")).toBeUndefined();
});

test("revoke(sessionId) drops the token — a revoked token resolves identically to an unknown one", () => {
  const reg = createWorkerTokenRegistry();
  const token = reg.mint("s1", 1, "t1");
  expect(reg.resolve(token)).toBeDefined();
  reg.revoke("s1");
  expect(reg.resolve(token)).toBeUndefined(); // same outcome as an unknown token
  // revoke of an unknown session is a harmless no-op (mirrors quota.release / ownership.delete).
  expect(() => reg.revoke("never")).not.toThrow();
});

test("re-mint for the same session supersedes the old token (F6 reawaken re-mint)", () => {
  const reg = createWorkerTokenRegistry();
  const first = reg.mint("s1", 1, "t1");
  const second = reg.mint("s1", 1, "t1"); // reawaken mints a fresh token for the same session
  expect(second).not.toBe(first);
  expect(reg.resolve(first)).toBeUndefined(); // the stale token no longer resolves
  expect(reg.resolve(second)).toEqual({ sessionId: "s1", depth: 1, treeId: "t1" });
  // revoke by session drops the CURRENT token (no stale mapping left behind).
  reg.revoke("s1");
  expect(reg.resolve(second)).toBeUndefined();
});

test("distinct sessions are independent — revoking one leaves the other intact", () => {
  const reg = createWorkerTokenRegistry();
  const ta = reg.mint("sA", 1, "tA");
  const tb = reg.mint("sB", 2, "tB");
  reg.revoke("sA");
  expect(reg.resolve(ta)).toBeUndefined();
  expect(reg.resolve(tb)).toEqual({ sessionId: "sB", depth: 2, treeId: "tB" });
});
