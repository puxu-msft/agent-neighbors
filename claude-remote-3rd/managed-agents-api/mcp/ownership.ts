/**
 * ownership.ts — the MCP spawn-ownership seam.
 *
 * `owner: Map<maSessionId, mcpSessionId>` records which MCP connection (identified
 * by its transport `mcp-session-id`) spawned which ma session. `spawn_peer`
 * populates it after a successful `createSessionInternal`; the terminal-release
 * hook (routes/server.ts) deletes an entry when its session reaches terminal.
 *
 * ENFORCEMENT — the P3 drive-tool ownership checks (a peer may only drive/poll a
 * session it spawned) reads this map. P2 only BUILDS + populates + cleans it; the
 * map is exposed (`.map`) so P3/P4 can iterate/enforce and tests can assert.
 */
export type Ownership = {
  /** Record: this MCP connection spawned this ma session. */
  record(maSessionId: string, mcpSessionId: string): void;
  /** The mcp-session-id that spawned `maSessionId`, or undefined if unowned. */
  ownerOf(maSessionId: string): string | undefined;
  /** Whether this ma session was spawned via an MCP connection. */
  has(maSessionId: string): boolean;
  /** Terminal-release: drop the ownership record (no-op for a non-mcp session). */
  delete(maSessionId: string): void;
  /** The raw map, exposed for P4 reap iteration + test assertions. */
  readonly map: Map<string, string>;
};

export function createOwnership(): Ownership {
  const map = new Map<string, string>();
  return {
    record: (maSessionId, mcpSessionId) => void map.set(maSessionId, mcpSessionId),
    ownerOf: (maSessionId) => map.get(maSessionId),
    has: (maSessionId) => map.has(maSessionId),
    delete: (maSessionId) => void map.delete(maSessionId),
    map,
  };
}
