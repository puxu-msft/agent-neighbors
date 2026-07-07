import { describe, expect, it } from "bun:test";
import { ServerRegistry } from "../src/server/registry.ts";

const noopTeardown = async () => {};
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("ServerRegistry — single-owner claim", () => {
  it("rejects a claim for a sessionId owned by another live connection", () => {
    const r = new ServerRegistry({ maxSessions: 10 });
    expect(r.claim("s1", "connA", noopTeardown)).toBe("ok");
    expect(r.claim("s1", "connB", noopTeardown)).toBe("in-use-elsewhere");
  });
  it("lets the same owner re-claim (reconnect/refresh)", () => {
    const r = new ServerRegistry({ maxSessions: 10 });
    r.claim("s1", "connA", noopTeardown);
    expect(r.claim("s1", "connA", noopTeardown)).toBe("ok");
  });
  it("frees the id on release by the owner, allowing a new owner", () => {
    const r = new ServerRegistry({ maxSessions: 10 });
    r.claim("s1", "connA", noopTeardown);
    r.release("s1", "connA");
    expect(r.claim("s1", "connB", noopTeardown)).toBe("ok");
  });
  it("ignores release by a non-owner (identity guard)", () => {
    const r = new ServerRegistry({ maxSessions: 10 });
    r.claim("s1", "connA", noopTeardown);
    r.release("s1", "connB"); // stale/late release from a former owner
    expect(r.claim("s1", "connB", noopTeardown)).toBe("in-use-elsewhere");
  });
});

describe("ServerRegistry — spawn ceiling + LRU eviction", () => {
  it("admits spawns under the ceiling and counts them", async () => {
    const r = new ServerRegistry({ maxSessions: 2 });
    r.claim("s1", "c", noopTeardown);
    r.claim("s2", "c", noopTeardown);
    expect(await r.admitSpawn("s1")).toBe("ok");
    expect(await r.admitSpawn("s2")).toBe("ok");
  });

  it("admitSpawn is idempotent for an already-spawned session", async () => {
    const r = new ServerRegistry({ maxSessions: 1 });
    r.claim("s1", "c", noopTeardown);
    expect(await r.admitSpawn("s1")).toBe("ok");
    expect(await r.admitSpawn("s1")).toBe("ok"); // still ok, not double-counted
  });

  it("evicts the LRU idle spawned session when at capacity, then admits", async () => {
    let clock = 100;
    const r = new ServerRegistry({ maxSessions: 1, now: () => clock });
    const torn: string[] = [];
    r.claim("old", "c", async () => {
      torn.push("old");
      r.release("old", "c"); // the manager's teardown releases
    });
    expect(await r.admitSpawn("old")).toBe("ok");
    r.markActive("old", false);
    clock = 200;
    // capacity 1 is full by "old" (idle) → admitting "new" evicts "old".
    r.claim("new", "c", noopTeardown);
    clock = 300;
    expect(await r.admitSpawn("new")).toBe("ok");
    expect(torn).toEqual(["old"]);
  });

  it("refuses when at capacity and every spawned session is active (never evicts mid-turn)", async () => {
    const r = new ServerRegistry({ maxSessions: 1 });
    r.claim("busy", "c", noopTeardown);
    expect(await r.admitSpawn("busy")).toBe("ok");
    r.markActive("busy", true); // a turn is in flight
    r.claim("new", "c", noopTeardown);
    expect(await r.admitSpawn("new")).toBe("at-capacity");
  });

  it("releaseSpawn frees a slot under the ceiling", async () => {
    const r = new ServerRegistry({ maxSessions: 1 });
    r.claim("s1", "c", noopTeardown);
    r.claim("s2", "c", noopTeardown);
    expect(await r.admitSpawn("s1")).toBe("ok");
    r.markActive("s1", true);
    expect(await r.admitSpawn("s2")).toBe("at-capacity");
    r.releaseSpawn("s1");
    expect(await r.admitSpawn("s2")).toBe("ok");
  });

  it("evicts the OLDEST idle session (LRU by last activity)", async () => {
    let clock = 0;
    const r = new ServerRegistry({ maxSessions: 2, now: () => clock });
    const torn: string[] = [];
    const td = (id: string) => async () => {
      torn.push(id);
      r.release(id, "c");
    };
    clock = 10;
    r.claim("a", "c", td("a"));
    await r.admitSpawn("a");
    r.markActive("a", false);
    clock = 20;
    r.claim("b", "c", td("b"));
    await r.admitSpawn("b");
    r.markActive("b", false);
    clock = 30; // "a" (activity 10) is older than "b" (activity 20)
    r.claim("c3", "c", noopTeardown);
    expect(await r.admitSpawn("c3")).toBe("ok");
    expect(torn).toEqual(["a"]);
  });

  it("admitSpawn is a no-op OK for an unregistered session (stdio path)", async () => {
    const r = new ServerRegistry({ maxSessions: 0 });
    expect(await r.admitSpawn("never-claimed")).toBe("ok");
  });

  it("serialized concurrent admits never double-evict the same victim — DEFERRED release (mutex)", async () => {
    const r = new ServerRegistry({ maxSessions: 1 });
    const torn: string[] = [];
    let releaseV!: () => void;
    const vGate = new Promise<void>((res) => (releaseV = res));
    // V's teardown is DEFERRED: it records the eviction but releases the slot only
    // when the test opens `vGate` — so the window between the ceiling check and the
    // release (which the mutex must serialize) is genuinely open. A synchronous
    // release would close the window before it opens (the prior vacuous version).
    r.claim("V", "c", async () => {
      torn.push("V");
      await vGate;
      r.releaseSpawn("V");
      r.release("V", "c");
    });
    await r.admitSpawn("V");
    r.markActive("V", false);
    r.claim("sA", "c", async () => {
      torn.push("sA");
    });
    r.claim("sB", "c", async () => {
      torn.push("sB");
    });
    r.markActive("sA", true);
    r.markActive("sB", true);
    // Both race for the single slot; V's release is gated so both COULD pick V.
    const admits = Promise.all([r.admitSpawn("sA"), r.admitSpawn("sB")]);
    await tick(); // let the first admit reach the gated V teardown
    releaseV();
    const [rA, rB] = await admits;
    // Mutex serializes: exactly ONE admit evicts V (torn === ["V"], never ["V","V"]);
    // the other, running after V is released, finds an active sibling → at-capacity.
    // WITHOUT the mutex both pick V in the open window → double-teardown + ceiling breach.
    expect(torn).toEqual(["V"]);
    expect([rA, rB].filter((x) => x === "ok")).toHaveLength(1);
    expect([rA, rB].filter((x) => x === "at-capacity")).toHaveLength(1);
  });

  it("a session marked active before admitting is never chosen as an eviction victim", async () => {
    // The registry-level guarantee behind session.ts's markActive-BEFORE-admitSpawn
    // ordering: an active session is never the LRU victim, even if it is the oldest.
    let clock = 0;
    const r = new ServerRegistry({ maxSessions: 1, now: () => clock });
    const torn: string[] = [];
    clock = 10;
    r.claim("active-old", "c", async () => {
      torn.push("active-old");
      r.release("active-old", "c");
    });
    await r.admitSpawn("active-old");
    r.markActive("active-old", true); // oldest, but ACTIVE (mid-turn)
    clock = 20;
    r.claim("newcomer", "c", async () => {});
    // At capacity with the only spawned session active → no eviction, refuse.
    expect(await r.admitSpawn("newcomer")).toBe("at-capacity");
    expect(torn).toEqual([]); // the active session was NOT torn down
  });
});

describe("ServerRegistry — time-based idle eviction (Phase 4)", () => {
  /** Build a registry + a teardown that records the id and does the manager's release. */
  function withClock(maxSessions = 10) {
    let clock = 0;
    const r = new ServerRegistry({ maxSessions, now: () => clock });
    const torn: string[] = [];
    const td = (id: string) => async () => {
      torn.push(id);
      r.releaseSpawn(id);
      r.release(id, "c");
    };
    return { r, torn, td, setClock: (t: number) => (clock = t) };
  }

  it("evicts a spawned, idle session whose last activity is older than the TTL", async () => {
    const { r, torn, td, setClock } = withClock();
    setClock(1000);
    r.claim("s1", "c", td("s1"));
    await r.admitSpawn("s1");
    r.markActive("s1", false); // idle, lastActivity=1000
    setClock(1000 + 30_000); // 30s later
    await r.evictIdle(10_000); // TTL 10s → s1 (idle 30s) is evicted
    expect(torn).toEqual(["s1"]);
    // The slot is freed: the id is re-claimable.
    expect(r.claim("s1", "other", noopTeardown)).toBe("ok");
  });

  it("does NOT evict a session still within the TTL", async () => {
    const { r, torn, td, setClock } = withClock();
    setClock(1000);
    r.claim("s1", "c", td("s1"));
    await r.admitSpawn("s1");
    r.markActive("s1", false);
    setClock(1000 + 5_000); // only 5s later
    await r.evictIdle(10_000); // TTL 10s → not expired
    expect(torn).toEqual([]);
  });

  it("never evicts an ACTIVE session even when long past the TTL (no mid-turn teardown)", async () => {
    const { r, torn, td, setClock } = withClock();
    setClock(1000);
    r.claim("busy", "c", td("busy"));
    await r.admitSpawn("busy");
    r.markActive("busy", true); // a turn is in flight (activity refreshed to 1000)
    setClock(1000 + 10 * 60_000); // 10 min later — well past any TTL
    await r.evictIdle(60_000);
    expect(torn).toEqual([]); // active → never evicted
  });

  it("does NOT evict a claimed-but-unspawned session (no subprocess to reclaim)", async () => {
    const { r, torn, td, setClock } = withClock();
    setClock(1000);
    r.claim("cold", "c", td("cold")); // claimed, never admitSpawn'd
    setClock(1000 + 10 * 60_000);
    await r.evictIdle(60_000);
    expect(torn).toEqual([]); // idle eviction targets the process-count vector (spawned only)
  });

  it("evicts every expired idle session in one sweep, keeping fresh + active ones", async () => {
    const { r, torn, td, setClock } = withClock();
    setClock(0);
    for (const id of ["old1", "old2", "fresh", "active"]) {
      r.claim(id, "c", td(id));
      await r.admitSpawn(id);
    }
    // old1/old2 idle since 0; fresh refreshed at 50s; active is mid-turn.
    r.markActive("old1", false);
    r.markActive("old2", false);
    setClock(50_000);
    r.markActive("fresh", false); // lastActivity=50s
    r.markActive("active", true); // mid-turn (activity 50s too, but active)
    setClock(70_000); // TTL 30s: old1/old2 (idle 70s) expired; fresh (idle 20s) not
    await r.evictIdle(30_000);
    expect(torn.sort()).toEqual(["old1", "old2"]);
  });

  it("is a no-op when the TTL is disabled (0)", async () => {
    const { r, torn, td, setClock } = withClock();
    setClock(1000);
    r.claim("s1", "c", td("s1"));
    await r.admitSpawn("s1");
    r.markActive("s1", false);
    setClock(1000 + 10 * 60_000);
    await r.evictIdle(0); // disabled → never sweeps
    expect(torn).toEqual([]);
  });

  it("spares a victim that is RE-ACTIVATED during the sweep's teardown awaits (TOCTOU)", async () => {
    // Two expired idle victims. Tearing down the FIRST re-activates the second (a fresh
    // prompt arriving mid-sweep) — the second must NOT be torn down (no mid-turn kill).
    let clock = 0;
    const r = new ServerRegistry({ maxSessions: 10, now: () => clock });
    const torn: string[] = [];
    clock = 10;
    r.claim("first", "c", async () => {
      torn.push("first");
      r.markActive("second", true); // a turn starts on "second" during the sweep
      r.releaseSpawn("first");
      r.release("first", "c");
    });
    r.claim("second", "c", async () => {
      torn.push("second");
      r.releaseSpawn("second");
      r.release("second", "c");
    });
    await r.admitSpawn("first");
    await r.admitSpawn("second");
    r.markActive("first", false);
    r.markActive("second", false);
    clock = 10 + 60_000; // both idle since ~10, well past the TTL
    await r.evictIdle(30_000);
    // "first" evicted; "second" was re-activated mid-sweep → spared.
    expect(torn).toEqual(["first"]);
  });
});
