/**
 * worker-tokens.ts — the per-worker MCP callback-token registry (S5 P1, F6/F10).
 *
 * A spawned "callback-capable" cloud worker calls back into `/mcp` bearing a per-worker Bearer token that
 * proves its identity to the SERVER (unforgeable attribution — the token is minted server-side, never
 * derived from anything the worker controls). This registry is the token→identity store:
 *
 *   mint(sessionId, depth, treeId) → token   a ≥128-bit crypto-random token bound to the worker identity
 *   resolve(token) → identity | undefined     the bound identity, or undefined for unknown/revoked
 *   revoke(sessionId)                          drop the session's token (wired into onSessionTerminal)
 *
 * LIFECYCLE (matching the quota's hold-through-hibernate): the entry is minted when a callback-capable peer
 * is spawned and SURVIVES hibernation (a reawakened worker must still call back), revoked only on genuine
 * TERMINAL via the same `onSessionTerminal` hook quota/ownership use. A reawaken RE-MINTS a fresh token for
 * the same session (F6) — `mint` supersedes any prior token for that sessionId so no stale token lingers.
 *
 * SECURITY. The token is 256-bit (`randomBytes(32)`, base64url) — far beyond the ≥128-bit floor — so a
 * hashmap lookup (not constant-time) leaks no useful timing signal (an attacker cannot probe key prefixes
 * of a random 256-bit value). Unknown and revoked tokens resolve IDENTICALLY to undefined (no existence
 * oracle). The registry is IN-MEMORY only; the token is never persisted to the store nor logged (only the
 * non-secret {parent, depth, tree_id} tuple lands in `metadata["ma:runtime"]`, done in a later phase).
 * Restart durability is out of scope: Bun.spawn children die with the parent, so every resumable session
 * is reawakened lazily with a FRESH token — there is never an old token to verify post-restart.
 */
import { randomBytes } from "node:crypto";

/** The worker identity a token resolves to — the non-secret attribution tuple (never the token itself). */
export type WorkerIdentity = { sessionId: string; depth: number; treeId: string };

export type WorkerTokenRegistry = {
  /** Mint a fresh ≥128-bit token for this worker session, superseding any prior token for the same id. */
  mint(sessionId: string, depth: number, treeId: string): string;
  /** The identity bound to `token`, or undefined for an unknown/revoked token (identical outcome). */
  resolve(token: string): WorkerIdentity | undefined;
  /** Drop this session's token (terminal-release hook). No-op for a session that never minted one. */
  revoke(sessionId: string): void;
  /** The count of live tokens — exposed for tests + observability (never leaks a token value). */
  readonly size: number;
};

export function createWorkerTokenRegistry(): WorkerTokenRegistry {
  const byToken = new Map<string, WorkerIdentity>();
  // A session→its-current-token index so revoke(sessionId) and re-mint can find + drop the prior token.
  const tokenBySession = new Map<string, string>();
  return {
    mint(sessionId, depth, treeId) {
      // Reawaken re-mint (F6): supersede any prior token for this session so no stale token resolves.
      const prior = tokenBySession.get(sessionId);
      if (prior !== undefined) byToken.delete(prior);
      // 256-bit random (32 bytes), base64url (url-safe, no padding) — an unforgeable, unguessable Bearer.
      const token = randomBytes(32).toString("base64url");
      byToken.set(token, { sessionId, depth, treeId });
      tokenBySession.set(sessionId, token);
      return token;
    },
    resolve(token) {
      if (!token) return undefined; // absent/empty Bearer → not a worker (no lookup)
      return byToken.get(token);
    },
    revoke(sessionId) {
      const token = tokenBySession.get(sessionId);
      if (token !== undefined) {
        byToken.delete(token);
        tokenBySession.delete(sessionId);
      }
      // no-op for a non-worker session (never minted a token) — the terminal hook fires unconditionally
    },
    get size() {
      return byToken.size;
    },
  };
}
