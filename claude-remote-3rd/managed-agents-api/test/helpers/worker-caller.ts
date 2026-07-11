// Transparent-id test harness — simulate a WORKER caller for /mcp integration tests.
//
// Replaces the retired token-registry harness (`app.mcp.workerTokens.mint(sid, depth, tree)` + an
// `Authorization: Bearer <token>` header). Under transparent-id, a worker caller is identified by the
// NON-SECRET `X-MA-Peer-Session` header carrying its own ma session id, which the server resolves against
// its OWN store (runtimeOf → getSession → ma:runtime). So a test simulates a worker by:
//   1. seeding a minimal store session whose ma:runtime carries the desired {tree_id, depth} (seedWorker), and
//   2. connecting/requesting with that sid in the X-MA-Peer-Session header (peerHeader).
//
// The seeded session need only satisfy runtimeOf's reads (status + ma:runtime.{tree_id,depth}); other
// SessionObj fields are filler. `callbackCapable` is implied by the presence of a tree_id.
import type { SessionObj, SessionStatus } from "../../core/types";

/** Seed a minimal store session so runtimeOf(id) resolves the presented X-MA-Peer-Session id to a worker
 *  caller carrying {tree_id, depth}. A tree_id present ⟺ callback-capable (resolves as worker). */
export function seedWorker(
  app: { store: { putSession: (s: SessionObj) => void } },
  id: string,
  treeId: string,
  depth = 0,
  status: SessionStatus = "running",
): string {
  app.store.putSession({
    type: "session",
    id,
    title: null,
    status,
    created_at: "t",
    updated_at: "t",
    archived_at: null,
    environment_id: "env-seed",
    agent: { type: "agent", id: "a", name: "a", model: "m" } as unknown as SessionObj["agent"],
    resources: [],
    outcome_evaluations: [],
    stats: {},
    usage: {},
    vault_ids: [],
    metadata: { "ma:runtime": JSON.stringify({ tree_id: treeId, depth, parent: "operator" }) },
  });
  return id;
}

/** The MCP-client transport `requestInit` that presents a worker identity id as the X-MA-Peer-Session
 *  header (replaces the `Authorization: Bearer <token>` worker-caller header). */
export function peerRequestInit(id: string): { requestInit: { headers: Record<string, string> } } {
  return { requestInit: { headers: { "x-ma-peer-session": id } } };
}

/** The raw header object for a hand-rolled fetch (DELETE/GET) presenting a worker identity. */
export function peerHeaders(id: string): Record<string, string> {
  return { "x-ma-peer-session": id };
}
