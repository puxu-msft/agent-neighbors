/**
 * ownership.ts — the MCP spawn-ownership seam (S5 P3: a discriminated OWNERSHIP MODEL).
 *
 * `map: Map<maSessionId, OwnerRecord>` records, per spawned ma session, WHO owns it — as one of two
 * discriminated kinds (security NEW-1):
 *   - `operator-conn` (keyed by the spawning MCP connection's `mcp-session-id`): the S4 per-connection
 *     model. An operator caller's peers are owned by its transport connection and reaped when that
 *     connection closes.
 *   - `worker-tree` (keyed by the spawning worker's `tree_id`): a peer spawned by an in-worker `spawn_peer`
 *     callback. It belongs to the worker's TREE, not to any one transport connection — so a worker's
 *     transport drop+reconnect (new `mcp-session-id`, SAME token/tree) does NOT trip the connection-close
 *     reap (the reap respec, F7/D4). Such a peer is reaped only on its own terminal / idle-TTL.
 *
 * `spawn_peer` populates it after a successful `createSessionInternal`, tagging the model by the resolved
 * caller identity; the terminal-release hook (routes/server.ts) deletes an entry when its session reaches
 * terminal. The drive/observe tools enforce SCOPE against it (operator → per-connection; worker → per-tree
 * via `treeIdOf`), and `reapConnection` iterates it to reap ONLY the `operator-conn` peers of a closing
 * connection. The map is exposed (`.map`) so the reap can iterate + tests can assert.
 */

/** The discriminated owner of a spawned ma session: an operator's transport connection, or a worker tree. */
export type OwnerRecord =
  | { model: "operator-conn"; mcpSessionId: string }
  | { model: "worker-tree"; treeId: string; workerSessionId: string };

export type Ownership = {
  /** Record who owns this ma session (the discriminated model tagged by the resolved caller). */
  record(maSessionId: string, owner: OwnerRecord): void;
  /** The owner record for `maSessionId`, or undefined if unowned. */
  ownerOf(maSessionId: string): OwnerRecord | undefined;
  /** Whether this ma session was spawned via an MCP connection. */
  has(maSessionId: string): boolean;
  /** Terminal-release: drop the ownership record (no-op for a non-mcp session). */
  delete(maSessionId: string): void;
  /** The raw map, exposed for reap iteration + test assertions. */
  readonly map: Map<string, OwnerRecord>;
};

export function createOwnership(): Ownership {
  const map = new Map<string, OwnerRecord>();
  return {
    record: (maSessionId, owner) => void map.set(maSessionId, owner),
    ownerOf: (maSessionId) => map.get(maSessionId),
    has: (maSessionId) => map.has(maSessionId),
    delete: (maSessionId) => void map.delete(maSessionId),
    map,
  };
}
