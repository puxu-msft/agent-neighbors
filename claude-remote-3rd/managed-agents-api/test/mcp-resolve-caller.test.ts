import { test, expect, afterEach } from "bun:test";
import { resolveCaller, type CallerRuntime } from "../mcp/auth";

// Transparent-id (spec §3.1) — resolveCaller classifies the caller by the NON-SECRET X-MA-Peer-Session id,
// resolved against the server's OWN authoritative runtime (a `runtimeOf` seam: depth/tree_id from ma:runtime,
// status from the top-level SessionObj). No token registry, no Authorization-for-identity. The oracle is the
// RESOLVED Caller, driven by a SEPARATELY-constructed fake runtime map (not the fn's own output round-tripped).

const ENV_KEYS = ["MA_MCP_TOKEN"] as const;
const saved: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) saved[k] = process.env[k];
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const reqWith = (peerSession?: string) =>
  new Request("http://localhost/mcp", { method: "POST", headers: peerSession ? { "x-ma-peer-session": peerSession } : {} });
const fakeRuntime = (map: Record<string, CallerRuntime>) => (id: string) => map[id];

test("a live callback session id → worker identity (sessionId/depth/treeId) from authoritative runtime", () => {
  delete process.env.MA_MCP_TOKEN;
  const rt = fakeRuntime({ session_A: { depth: 2, tree_id: "tree-Z", status: "running", callbackCapable: true } });
  expect(resolveCaller(reqWith("session_A"), rt)).toEqual({ kind: "worker", sessionId: "session_A", depth: 2, treeId: "tree-Z" });
});

test("absent X-MA-Peer-Session header → operator", () => {
  delete process.env.MA_MCP_TOKEN;
  expect(resolveCaller(reqWith(), fakeRuntime({}))).toEqual({ kind: "operator" });
});

test("an unknown id → operator (no existence oracle)", () => {
  delete process.env.MA_MCP_TOKEN;
  const rt = fakeRuntime({ session_other: { depth: 1, tree_id: "t1", status: "running", callbackCapable: true } });
  expect(resolveCaller(reqWith("session_ghost"), rt)).toEqual({ kind: "operator" });
});

test("a terminated session id → operator (status gate rebuilds terminal-revoke; identical to unknown)", () => {
  delete process.env.MA_MCP_TOKEN;
  const rt = fakeRuntime({ session_dead: { depth: 1, tree_id: "T", status: "terminated", callbackCapable: true } });
  expect(resolveCaller(reqWith("session_dead"), rt)).toEqual({ kind: "operator" });
});

test("a non-callback session id (no tree, e.g. a /v1 operator session) → operator", () => {
  delete process.env.MA_MCP_TOKEN;
  const rt = fakeRuntime({ session_v1: { depth: 0, tree_id: "", status: "running", callbackCapable: false } });
  expect(resolveCaller(reqWith("session_v1"), rt)).toEqual({ kind: "operator" });
});

test("resolution is INDEPENDENT of the access gate — a worker id resolves even with MA_MCP_TOKEN set", () => {
  process.env.MA_MCP_TOKEN = "shared-op-tok";
  const rt = fakeRuntime({ session_Q: { depth: 3, tree_id: "tree-Q", status: "running", callbackCapable: true } });
  expect(resolveCaller(reqWith("session_Q"), rt)).toEqual({ kind: "worker", sessionId: "session_Q", depth: 3, treeId: "tree-Q" });
});

test("identity is NEVER derived from the transport mcp-session-id (F2) — an mcp-session-id header alone → operator", () => {
  delete process.env.MA_MCP_TOKEN;
  const rt = fakeRuntime({ session_live: { depth: 2, tree_id: "tree-live", status: "running", callbackCapable: true } });
  // A request carrying a live worker's transport mcp-session-id but NO X-MA-Peer-Session resolves to operator.
  const req = new Request("http://localhost/mcp", { method: "POST", headers: { "mcp-session-id": "session_live" } });
  expect(resolveCaller(req, rt)).toEqual({ kind: "operator" });
});
