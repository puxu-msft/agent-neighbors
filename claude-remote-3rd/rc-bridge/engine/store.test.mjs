import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "./store.mjs";

const dir = () => mkdtempSync(join(tmpdir(), "rcb-store-"));

test("a fresh store on an empty dir starts with the canonical empty shape", () => {
  const s = createStore(dir());
  expect(s.state).toEqual({ environments: {}, sessions: {}, queue: { queued: [], claimed: [] }, notifications: null });
});

test("environment persists to disk and a fresh instance reloads it (survives restart)", () => {
  const d = dir();
  const a = createStore(d);
  a.putEnvironment({ id: "env_1", secret: "s" });

  const b = createStore(d); // "restart": new instance, same dir
  expect(b.state.environments["env_1"]?.secret).toBe("s");
});

test("deleteEnvironment removes the row (gone after restart)", () => {
  const d = dir();
  const a = createStore(d);
  a.putEnvironment({ id: "env_1", secret: "s" });
  a.deleteEnvironment("env_1");

  const b = createStore(d);
  expect(b.state.environments["env_1"]).toBeUndefined();
});

test("a session persists and a fresh instance reloads it", () => {
  const d = dir();
  createStore(d).putSession({ id: "sess_1", status: "created" });

  const b = createStore(d);
  expect(b.state.sessions["sess_1"]?.status).toBe("created");
});

test("notifications persist and a fresh instance reloads them", () => {
  const d = dir();
  createStore(d).putNotifications({ prefs: { x: 1 }, lastDecision: { sessionId: "s1", push: true } });

  const b = createStore(d);
  expect(b.state.notifications?.lastDecision?.sessionId).toBe("s1");
  expect(b.state.notifications?.prefs?.x).toBe(1);
});

// The write-through invariant (ADR-023): get returns the SAME cached object reference, and an
// in-place mutation through that reference is observed by a later get WITHOUT an intervening put.
// A fresh-deserialize-per-get implementation fails this even though the persist-then-reload tests pass.
test("getSession returns the live cached reference (in-place mutation visible, no put)", () => {
  const s = createStore(dir());
  const put = s.putSession({ id: "sess_1", status: "created" });
  expect(s.getSession("sess_1")).toBe(put);              // same reference put wrote
  expect(s.getSession("sess_1")).toBe(s.getSession("sess_1")); // stable across calls
  s.getSession("sess_1").status = "archived";            // in-place, no putSession
  expect(s.getSession("sess_1").status).toBe("archived");
});

test("getEnvironment-equivalent: state.environments[id] is the same object putEnvironment wrote", () => {
  const s = createStore(dir());
  const env = { id: "env_1", secret: "s" };
  s.putEnvironment(env);
  expect(s.state.environments["env_1"]).toBe(env);
});

test("queue persists via save() and reloads", () => {
  const d = dir();
  const a = createStore(d);
  a.state.queue = { queued: [{ id: "w1", sessionId: "sess_1" }], claimed: [] };
  a.save();

  const b = createStore(d);
  expect(b.state.queue.queued).toEqual([{ id: "w1", sessionId: "sess_1" }]);
});

test("a corrupt db file is set aside and the store starts empty (no crash-loop)", () => {
  const d = dir();
  writeFileSync(join(d, "engine.sqlite"), "this is not a sqlite database"); // torn/garbage file
  const s = createStore(d); // must not throw
  expect(s.state).toEqual({ environments: {}, sessions: {}, queue: { queued: [], claimed: [] }, notifications: null });
  expect(existsSync(join(d, "engine.sqlite.corrupt"))).toBe(true);
});

test("a legacy engine-state.json is imported once (lossless) and then marked .migrated", () => {
  const d = dir();
  writeFileSync(
    join(d, "engine-state.json"),
    JSON.stringify({
      environments: { env_1: { id: "env_1", secret: "s" } },
      sessions: { sess_1: { id: "sess_1", status: "created" } },
      notifications: { prefs: { x: 1 }, lastDecision: { sessionId: "sess_1" } },
      queue: { queued: [{ id: "w1" }], claimed: [] },
    }),
  );

  const a = createStore(d);
  expect(a.state.environments["env_1"]?.secret).toBe("s");
  expect(a.state.sessions["sess_1"]?.status).toBe("created");
  expect(a.state.notifications?.prefs?.x).toBe(1);
  expect(a.state.queue.queued).toEqual([{ id: "w1" }]);
  expect(existsSync(join(d, "engine-state.json"))).toBe(false);
  expect(existsSync(join(d, "engine-state.json.migrated"))).toBe(true);

  // restart: state comes from SQLite now; import does not run again (tables non-empty).
  const b = createStore(d);
  expect(b.state.environments["env_1"]?.secret).toBe("s");
  expect(b.state.sessions["sess_1"]?.status).toBe("created");
});

test("a corrupt legacy engine-state.json is skipped (no crash), store starts empty", () => {
  const d = dir();
  writeFileSync(join(d, "engine-state.json"), "{ truncated");
  const s = createStore(d); // must not throw
  expect(s.state).toEqual({ environments: {}, sessions: {}, queue: { queued: [], claimed: [] }, notifications: null });
});

// A parseable-but-non-object legacy file (valid JSON `null`, `42`, `"x"`) must NOT throw out of the
// import: the throw would be outside the parse try, propagate through open()'s unguarded recovery
// reopen, and re-run the import against the still-present file every boot — a permanent crash-loop.
test("a non-object legacy engine-state.json (valid JSON null) is skipped once, no crash-loop", () => {
  const d = dir();
  writeFileSync(join(d, "engine-state.json"), "null");
  const a = createStore(d); // must not throw
  expect(a.state).toEqual({ environments: {}, sessions: {}, queue: { queued: [], claimed: [] }, notifications: null });
  expect(existsSync(join(d, "engine-state.json"))).toBe(false); // marked processed exactly once
  expect(existsSync(join(d, "engine-state.json.migrated"))).toBe(true);
  const b = createStore(d); // second boot: no legacy file left → no re-import, no throw
  expect(b.state.environments).toEqual({});
});
