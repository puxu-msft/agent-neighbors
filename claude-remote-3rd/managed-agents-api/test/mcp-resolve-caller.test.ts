import { test, expect, afterEach } from "bun:test";
import { resolveCaller } from "../mcp/auth";
import { createWorkerTokenRegistry } from "../mcp/worker-tokens";

// S5 P1 Deliverable 1 — DECOUPLE the access-gate (mcpAuthGuard) from identity-resolution (resolveCaller).
// resolveCaller ALWAYS inspects the Authorization Bearer, regardless of whether MA_MCP_TOKEN is set — the
// fix for auth.ts's `if(!token) return undefined` short-circuit, under which a worker Bearer was NEVER
// inspected in the permissive tokenless-loopback default. The oracle is the RESOLVED Caller, independent
// of the registry internals (a separately-constructed identity, not the fn's own output round-tripped).

const ENV_KEYS = ["MA_MCP_TOKEN"] as const;
const saved: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) saved[k] = process.env[k];
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const reqWith = (bearer?: string) =>
  new Request("http://localhost/mcp", { method: "POST", headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });

test("a registered worker token → worker identity (sessionId/depth/treeId), even with MA_MCP_TOKEN UNSET", () => {
  delete process.env.MA_MCP_TOKEN; // the permissive tokenless-loopback default — the #1 fix path
  const reg = createWorkerTokenRegistry();
  const token = reg.mint("ma-worker-9", 2, "tree-Z");
  expect(resolveCaller(reqWith(token), reg)).toEqual({ kind: "worker", sessionId: "ma-worker-9", depth: 2, treeId: "tree-Z" });
});

test("the shared MA_MCP_TOKEN → operator", () => {
  process.env.MA_MCP_TOKEN = "shared-op-tok";
  const reg = createWorkerTokenRegistry();
  expect(resolveCaller(reqWith("shared-op-tok"), reg)).toEqual({ kind: "operator" });
});

test("tokenless-loopback (MA_MCP_TOKEN unset, no Bearer) → operator (anonymous, identity still resolves)", () => {
  delete process.env.MA_MCP_TOKEN;
  const reg = createWorkerTokenRegistry();
  expect(resolveCaller(reqWith(), reg)).toEqual({ kind: "operator" });
});

test("an unknown Bearer (permissive, MA_MCP_TOKEN unset) → operator (not a worker)", () => {
  delete process.env.MA_MCP_TOKEN;
  const reg = createWorkerTokenRegistry();
  reg.mint("someone-else", 1, "t1"); // a different token exists — the presented one is not it
  expect(resolveCaller(reqWith("bogus-unregistered"), reg)).toEqual({ kind: "operator" });
});

test("a REVOKED worker token resolves identically to an unknown one → operator (no existence oracle)", () => {
  delete process.env.MA_MCP_TOKEN;
  const reg = createWorkerTokenRegistry();
  const token = reg.mint("ma-worker-1", 1, "t1");
  reg.revoke("ma-worker-1");
  expect(resolveCaller(reqWith(token), reg)).toEqual({ kind: "operator" }); // same as unknown
});

test("worker token wins over the shared-token match — a worker Bearer is a worker even when MA_MCP_TOKEN is set", () => {
  process.env.MA_MCP_TOKEN = "shared-op-tok";
  const reg = createWorkerTokenRegistry();
  const token = reg.mint("ma-worker-3", 3, "tree-Q");
  // The registry is consulted FIRST; a registered worker token resolves to the worker, not operator.
  expect(resolveCaller(reqWith(token), reg)).toEqual({ kind: "worker", sessionId: "ma-worker-3", depth: 3, treeId: "tree-Q" });
  // And the shared token still resolves to operator alongside it.
  expect(resolveCaller(reqWith("shared-op-tok"), reg)).toEqual({ kind: "operator" });
});

test("a non-matching Bearer with MA_MCP_TOKEN set → operator (resolveCaller never 401s; the ACCESS gate does)", () => {
  // resolveCaller is IDENTITY-only: it classifies, it does not reject. mcpAuthGuard owns the 401. An
  // unknown token that matches neither the registry nor the shared token is simply an anonymous operator
  // here — the guard independently 401s it when MA_MCP_TOKEN is set (asserted in mcp-auth.test.ts).
  process.env.MA_MCP_TOKEN = "shared-op-tok";
  const reg = createWorkerTokenRegistry();
  expect(resolveCaller(reqWith("neither-worker-nor-shared"), reg)).toEqual({ kind: "operator" });
});

test("no Bearer + a worker's mcp-session-id header → operator (identity is TOKEN-derived, never session-id-derived, F2)", () => {
  // A request carrying a live worker's transport mcp-session-id but NO Authorization Bearer resolves to
  // operator — resolveCaller keys off the Bearer alone, never the mcp-session-id, so presenting another
  // connection's session id (without its token) can NEVER borrow the worker identity.
  delete process.env.MA_MCP_TOKEN;
  const reg = createWorkerTokenRegistry();
  reg.mint("ma-worker-live", 2, "tree-live"); // a real worker + token exists in the registry
  const req = new Request("http://localhost/mcp", { method: "POST", headers: { "mcp-session-id": "worker-live-conn" } }); // its session id, but NO Bearer
  expect(resolveCaller(req, reg)).toEqual({ kind: "operator" });
});
