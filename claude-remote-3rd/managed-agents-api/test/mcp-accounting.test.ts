import { test, expect } from "bun:test";
import { createOwnership } from "../mcp/ownership";
import { createQuota } from "../mcp/quota";

// ─────────────────────────── ownership map ───────────────────────────
// The ownership seam records, per spawned ma session, a discriminated OWNER MODEL (S5 P3): an
// `operator-conn` keyed by the spawning mcp-session-id (S4 per-connection), or a `worker-tree` keyed by
// the spawning worker's tree_id (a worker's tree peer, exempt from connection-close reap). The drive tools
// enforce SCOPE against it; reapConnection reaps only operator-conn peers. Behaviour: record → ownerOf/has,
// delete removes.

test("ownership records the operator-conn model and reads it back", () => {
  const own = createOwnership();
  own.record("sess_1", { model: "operator-conn", mcpSessionId: "mcp_a" });
  own.record("sess_2", { model: "operator-conn", mcpSessionId: "mcp_b" });
  expect(own.has("sess_1")).toBe(true);
  expect(own.ownerOf("sess_1")).toEqual({ model: "operator-conn", mcpSessionId: "mcp_a" });
  expect(own.ownerOf("sess_2")).toEqual({ model: "operator-conn", mcpSessionId: "mcp_b" });
  expect(own.ownerOf("sess_missing")).toBeUndefined();
  // the raw map is exposed for iteration (reap) + test assertions
  expect(own.map.get("sess_1")).toEqual({ model: "operator-conn", mcpSessionId: "mcp_a" });
});

test("ownership records the worker-tree model (keyed by tree_id) — the reap-exempt kind", () => {
  const own = createOwnership();
  own.record("peer_1", { model: "worker-tree", treeId: "tree-T", workerSessionId: "worker-A" });
  expect(own.ownerOf("peer_1")).toEqual({ model: "worker-tree", treeId: "tree-T", workerSessionId: "worker-A" });
  // The two models are distinguishable by the `model` discriminant (reapConnection filters on it).
  own.record("peer_2", { model: "operator-conn", mcpSessionId: "mcp_x" });
  expect(own.ownerOf("peer_1")!.model).toBe("worker-tree");
  expect(own.ownerOf("peer_2")!.model).toBe("operator-conn");
});

test("ownership delete removes an entry (terminal-release hook); missing delete is a no-op", () => {
  const own = createOwnership();
  own.record("sess_1", { model: "operator-conn", mcpSessionId: "mcp_a" });
  own.delete("sess_1");
  expect(own.has("sess_1")).toBe(false);
  expect(own.ownerOf("sess_1")).toBeUndefined();
  // deleting a never-recorded id must not throw (non-mcp sessions hit the same hook)
  expect(() => own.delete("sess_never")).not.toThrow();
});

// ─────────────────────────── quota accounting ───────────────────────────
// The quota seam accounts mcp-spawned sessions. P4 enforces the LIMIT; P2 only
// keeps the accounting correct: reserve BEFORE the await, commit(id) on success,
// rollback() on failure (no slot leak / TOCTOU), release(id) on terminal.

test("quota reserve→commit adds the id to mcpSpawned; total counts the pending reservation", () => {
  const q = createQuota();
  expect(q.count()).toBe(0);
  q.reserve(); // synchronous, before the create await
  expect(q.count()).toBe(1); // the pending reservation is counted (P4 cap sees it)
  expect(q.mcpSpawned.size).toBe(0); // not yet committed to an id
  q.commit("sess_1");
  expect(q.mcpSpawned.has("sess_1")).toBe(true);
  expect(q.count()).toBe(1);
});

test("quota rollback releases a pending reservation with no id (create failed/threw)", () => {
  const q = createQuota();
  q.reserve();
  q.rollback(); // createSession returned {ok:false} or threw before an id existed
  expect(q.count()).toBe(0);
  expect(q.mcpSpawned.size).toBe(0);
});

test("quota release(id) drops a committed session on terminal; count shrinks", () => {
  const q = createQuota();
  q.reserve();
  q.commit("sess_1");
  q.reserve();
  q.commit("sess_2");
  expect(q.count()).toBe(2);
  q.release("sess_1"); // terminal-release hook
  expect(q.mcpSpawned.has("sess_1")).toBe(false);
  expect(q.mcpSpawned.has("sess_2")).toBe(true);
  expect(q.count()).toBe(1);
  // releasing an unknown id (a non-mcp session hitting the same hook) is a harmless no-op
  q.release("sess_never");
  expect(q.count()).toBe(1);
});

test("quota reserve() succeeds under the cap and returns a discriminated ok result (P4 enforcement)", () => {
  process.env.MA_MCP_SPAWN_QUOTA = "5";
  try {
    const q = createQuota();
    for (let i = 0; i < 5; i++) {
      const r = q.reserve();
      expect(r.ok).toBe(true);
      q.commit(`sess_${i}`);
    }
    // the 6th reservation trips the global cap (committed=5 ≥ 5) and reports which one.
    const over = q.reserve();
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.which).toBe("global");
  } finally {
    delete process.env.MA_MCP_SPAWN_QUOTA;
  }
});
