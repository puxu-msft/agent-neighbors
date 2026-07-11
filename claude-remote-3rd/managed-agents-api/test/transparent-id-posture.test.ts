import { test, expect } from "bun:test";
import { resolveCaller, type CallerRuntime } from "../mcp/auth";

// Transparent-id HONEST POSTURE (spec §3.3) — white-box oracles that ENCODE the accepted give-ups, NOT a
// false "unforgeable" invariant. The credential is the enumerable sid; the caller chooses which sid to
// present; the server pins what a given sid MEANS (its depth/tree from ma:runtime), not which sid is shown.
// These tests document the posture the user explicitly accepted (quota is the real fork bound; identity is a
// capability). They must NOT be read as security guarantees the design does not make.

const req = (id?: string) =>
  new Request("http://x/mcp", { method: "POST", headers: id ? { "x-ma-peer-session": id } : {} });
const rt = (m: Record<string, CallerRuntime>) => (id: string) => m[id];

test("GIVE-UP 1: presenting a SHALLOWER sibling sid resets the derived depth (the ceiling is bypassable — documented, accepted; quota is the real fork bound)", () => {
  const runtime = rt({
    root: { depth: 0, tree_id: "T", status: "running", callbackCapable: true }, // operator-rooted, depth 0
    leaf: { depth: 3, tree_id: "T", status: "running", callbackCapable: true }, // near MA_MCP_MAX_DEPTH
  });
  // A depth-3 worker can list its tree, obtain the depth-0 root's sid, and present it → resolves to depth 0.
  // The depth ceiling is thus NON-authoritative against a caller that presents a shallower same-tree sid.
  expect(resolveCaller(req("root"), runtime)).toMatchObject({ kind: "worker", depth: 0 });
  expect(resolveCaller(req("leaf"), runtime)).toMatchObject({ kind: "worker", depth: 3 });
  // (The hard fork/DoS bound is `quota`, keyed on the transport connection — NOT depth. Asserted in the
  //  quota suite; here we only document that depth is caller-selectable.)
});

test("GIVE-UP 2/3: identity is a CAPABILITY — presenting any KNOWN sid acts as that identity (co-drive / cross-tree entry is intentional)", () => {
  const runtime = rt({
    treeA: { depth: 1, tree_id: "A", status: "running", callbackCapable: true },
    treeB: { depth: 1, tree_id: "B", status: "running", callbackCapable: true },
  });
  // Presenting treeB's sid resolves to a worker in tree B — a caller that knows a sid can act as it. This is
  // the deliberate id-as-capability posture (co-drive a tree by sharing its id; cross-tree entry via a known
  // sid). The server still pins tree_id from ITS OWN ma:runtime — a forged sid cannot invent a NEW tree.
  expect(resolveCaller(req("treeB"), runtime)).toEqual({ kind: "worker", sessionId: "treeB", depth: 1, treeId: "B" });
});

test("server authority: an UNKNOWN sid cannot fabricate an identity out of thin air → operator", () => {
  const runtime = rt({ real: { depth: 2, tree_id: "T", status: "running", callbackCapable: true } });
  // The one thing that survives: a caller cannot present a sid the server doesn't know and get a worker
  // identity — an unknown sid resolves to operator (no fabricated tree/depth).
  expect(resolveCaller(req("does-not-exist"), runtime)).toEqual({ kind: "operator" });
});

test("status gate (terminal-revoke rebuilt): a TERMINATED sid resolves to operator, not the worker", () => {
  const runtime = rt({ dead: { depth: 1, tree_id: "T", status: "terminated", callbackCapable: true } });
  // A dead sid stops resolving as a live worker — the transparent-id equivalent of the old terminal-revoke.
  expect(resolveCaller(req("dead"), runtime)).toEqual({ kind: "operator" });
});

test("a non-callback session (no tree_id) resolves to operator — only a callback-capable peer is a worker", () => {
  const runtime = rt({ v1: { depth: 0, tree_id: "", status: "running", callbackCapable: false } });
  expect(resolveCaller(req("v1"), runtime)).toEqual({ kind: "operator" });
});
