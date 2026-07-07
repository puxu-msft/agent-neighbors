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
