/**
 * Server-level cross-connection session admission control (plan §11 Amendment B).
 * The SDK builds ONE agent (and thus one per-connection `SessionManager` with its
 * own `sessions` map) per connection, so bounding the GLOBAL `claude` subprocess
 * count and enforcing single-owner-per-`sessionId` (two connections must not resume
 * the same id into two subprocesses) require shared state ABOVE the managers. This
 * registry is that shared state — pure bookkeeping + a teardown hook; the owning
 * manager still owns its session objects. Injected (optional) into `createAgent`/
 * `createSessionManager`; **undefined in stdio → the manager never calls it → zero
 * behaviour change**.
 */

interface Entry {
  ownerConnId: string;
  /** True once the session has a live `claude` subprocess (counts toward the ceiling). */
  spawned: boolean;
  /** True while a turn is in flight — never evicted mid-turn. */
  active: boolean;
  lastActivity: number;
  /** The owning manager's teardown for THIS session (aborts the subprocess). CONTRACT:
   *  best-effort — it MUST NOT throw/reject (the bare `await teardown()` in `admitSpawn`
   *  and `evictIdle` relies on this; a rejecting hook would abort the eviction loop and
   *  strand later victims). The sole registrant, `session.ts`'s `teardownSession`, catches
   *  its own runtime-teardown failures. */
  teardown: () => Promise<void>;
}

export interface ServerRegistryOptions {
  /** Global ceiling on live `claude` subprocesses across all connections. */
  maxSessions: number;
  /** Injectable clock for deterministic LRU tests. */
  now?: () => number;
}

/** The narrow surface a per-connection `SessionManager` consults (stdio passes none). */
export interface SessionRegistry {
  claim(
    sessionId: string,
    ownerConnId: string,
    teardown: () => Promise<void>,
  ): "ok" | "in-use-elsewhere";
  release(sessionId: string, ownerConnId: string): void;
  markActive(sessionId: string, active: boolean): void;
  admitSpawn(sessionId: string): Promise<"ok" | "at-capacity">;
  releaseSpawn(sessionId: string): void;
}

export class ServerRegistry implements SessionRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly maxSessions: number;
  private readonly clock: () => number;
  /** Serializes `admitSpawn` so the ceiling check + eviction + reservation stay
   *  consistent across the eviction `await` (a concurrent admit must not slip
   *  through, breach the ceiling, or evict a just-admitted sibling — review HIGH). */
  private admitChain: Promise<unknown> = Promise.resolve();

  constructor(opts: ServerRegistryOptions) {
    this.maxSessions = opts.maxSessions;
    this.clock = opts.now ?? Date.now;
  }

  /** Claim ownership of a sessionId for a connection (on newSession / adopt). A
   *  sessionId already owned by a DIFFERENT live connection is rejected (the
   *  double-spawn guard). Re-claiming by the same owner refreshes the teardown hook. */
  claim(
    sessionId: string,
    ownerConnId: string,
    teardown: () => Promise<void>,
  ): "ok" | "in-use-elsewhere" {
    const existing = this.entries.get(sessionId);
    if (existing && existing.ownerConnId !== ownerConnId) {
      return "in-use-elsewhere";
    }
    if (existing) {
      existing.teardown = teardown;
      existing.lastActivity = this.clock();
      return "ok";
    }
    this.entries.set(sessionId, {
      ownerConnId,
      spawned: false,
      active: false,
      lastActivity: this.clock(),
      teardown,
    });
    return "ok";
  }

  /** Release ownership (on session teardown / connection dispose). No-op if another
   *  owner has since claimed the id (identity guard). */
  release(sessionId: string, ownerConnId: string): void {
    const existing = this.entries.get(sessionId);
    if (existing && existing.ownerConnId === ownerConnId) {
      this.entries.delete(sessionId);
    }
  }

  /** Mark a session active (turn in flight) or idle; refreshes last-activity. */
  markActive(sessionId: string, active: boolean): void {
    const e = this.entries.get(sessionId);
    if (e) {
      e.active = active;
      e.lastActivity = this.clock();
    }
  }

  /** Admit a subprocess spawn under the global ceiling. Serialized (see
   *  `admitChain`) so the check + eviction + reservation are atomic w.r.t. other
   *  admits. If at capacity, LRU-evict an IDLE spawned session (never an active one)
   *  and retry; if none is evictable, refuse. Called by the runtime before it creates
   *  its `query()` (lazy, D6). The caller marks the session active BEFORE calling this
   *  (session.ts) so it cannot be chosen as an eviction victim mid-admit. */
  admitSpawn(sessionId: string): Promise<"ok" | "at-capacity"> {
    const run = this.admitChain.then(() => this.doAdmitSpawn(sessionId));
    // Chain the next admit after this one settles (swallow errors so one failed
    // admit can't wedge the chain).
    this.admitChain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private async doAdmitSpawn(sessionId: string): Promise<"ok" | "at-capacity"> {
    const e = this.entries.get(sessionId);
    if (!e || e.spawned) {
      return "ok"; // unregistered (stdio) or already counted
    }
    while (this.spawnedCount() >= this.maxSessions) {
      const victim = this.lruIdleSpawned(sessionId);
      if (!victim) {
        return "at-capacity";
      }
      await victim.teardown(); // → the manager tears the session down → release/releaseSpawn
    }
    e.spawned = true;
    return "ok";
  }

  /** A spawned session's subprocess is gone (teardown / eviction / process-death). */
  releaseSpawn(sessionId: string): void {
    const e = this.entries.get(sessionId);
    if (e) {
      e.spawned = false;
    }
  }

  /**
   * Time-based idle eviction (plan §5/M2 — REQUIRED for the HTTP leg's correctness):
   * a vanished client (an HTTP client that never sent a `DELETE`, or any long-idle
   * session) leaves its `claude` subprocess alive with no capacity pressure to reclaim
   * it (the documented WSL orphan-accumulation crash vector, [[wsl-windows-commit-
   * exhaustion-crash]]). Sweep every SPAWNED, IDLE (never mid-turn) session that has been
   * idle for AT LEAST `ttlMs` (last activity `<= now - ttlMs`) and tear it down (its
   * `dispose()` aborts the subprocess and releases the slot). A reconnect re-materialises
   * state via `session/load` from the on-disk transcript (design §8: Idle → Evicted →
   * Resuming). `ttlMs <= 0` disables the sweep.
   *
   * Collects victim IDS first, then RE-VALIDATES each against the live entry right before
   * its teardown: a teardown `await` yields the event loop, during which an incoming
   * prompt could re-activate or refresh a pending victim (markActive), or a reconnect
   * could replace the entry — tearing it down then would cancel a fresh turn (a TOCTOU).
   * Re-checking identity + `active` + expiry against the current entry closes that window.
   * Before awaiting, it OPTIMISTICALLY RESERVES the victim (`spawned = false`) so neither a
   * concurrent `admitSpawn` (off the `admitChain` mutex — the sweep is not on it) nor an
   * overlapping sweep can re-select the same session for a double teardown; this makes the
   * registry correct regardless of when the caller's teardown releases the slot.
   */
  async evictIdle(ttlMs: number): Promise<void> {
    if (ttlMs <= 0) {
      return;
    }
    const victims: string[] = [];
    const cutoff = this.clock() - ttlMs;
    for (const [id, e] of this.entries) {
      if (e.spawned && !e.active && e.lastActivity <= cutoff) {
        victims.push(id);
      }
    }
    for (const id of victims) {
      const e = this.entries.get(id);
      // Skip if the entry vanished (already torn down) or was re-activated / refreshed
      // during an earlier teardown's await — never tear down a now-active session.
      if (!e || !e.spawned || e.active || e.lastActivity > this.clock() - ttlMs) {
        continue;
      }
      e.spawned = false; // reserve BEFORE the await → no concurrent admit/sweep re-selects it
      await e.teardown();
    }
  }

  private spawnedCount(): number {
    let n = 0;
    for (const e of this.entries.values()) {
      if (e.spawned) n++;
    }
    return n;
  }

  private lruIdleSpawned(exclude: string): (Entry & { id: string }) | undefined {
    let best: (Entry & { id: string }) | undefined;
    for (const [id, e] of this.entries) {
      if (id === exclude || !e.spawned || e.active) {
        continue;
      }
      if (!best || e.lastActivity < best.lastActivity) {
        best = { ...e, id };
      }
    }
    return best;
  }
}
