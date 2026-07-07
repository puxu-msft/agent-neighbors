import { describe, expect, it } from "bun:test";
import { ServerRegistry } from "../src/server/registry.ts";

const noopTeardown = async () => {};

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

  it("serialized concurrent admits never evict a just-admitted active session (TOCTOU)", async () => {
    let clock = 0;
    const r = new ServerRegistry({ maxSessions: 1, now: () => clock });
    const torn: string[] = [];
    const td = (id: string) => async () => {
      torn.push(id);
      r.release(id, "c");
    };
    // An idle spawned victim V occupies the single slot.
    clock = 10;
    r.claim("V", "c", td("V"));
    await r.admitSpawn("V");
    r.markActive("V", false);
    // Two sessions race to spawn. The manager marks each ACTIVE before admitting
    // (session.ts order), so neither can be evicted as the other's victim — only V is.
    clock = 20;
    r.claim("sB", "c", td("sB"));
    r.claim("sA", "c", td("sA"));
    r.markActive("sB", true);
    r.markActive("sA", true);
    const [rB, rA] = await Promise.all([r.admitSpawn("sB"), r.admitSpawn("sA")]);
    expect(torn).toEqual(["V"]); // ONLY the idle victim — never sB or sA
    expect([rB, rA].filter((x) => x === "ok")).toHaveLength(1);
    expect([rB, rA].filter((x) => x === "at-capacity")).toHaveLength(1);
  });
});
