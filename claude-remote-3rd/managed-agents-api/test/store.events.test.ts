import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../core/store";

const ev = (i: number) => ({ id: `sevt_${i}`, type: "agent.message", processed_at: "t" });

test("appending events is durable, ordered, and does not disturb catalog entities", () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  const a = new Store(dir);
  a.putAgent({ type: "agent", id: "agent_1", name: "x", model: { id: "m", speed: "standard" }, version: 1,
    description: null, system: null, tools: [], skills: [], mcp_servers: [], metadata: {}, multiagent: null,
    created_at: "t", updated_at: "t", archived_at: null });
  for (let i = 0; i < 50; i++) a.appendEvent("session_1", ev(i));

  const b = new Store(dir); // restart
  // The catalog entity is untouched by the event stream (event appends do not rewrite/relock it)...
  expect(b.getAgent("agent_1")?.name).toBe("x");
  // ...and all 50 events replay in order.
  expect(b.listEvents("session_1", { limit: 1000 }).map((e) => e.id)).toEqual(
    Array.from({ length: 50 }, (_, i) => `sevt_${i}`),
  );
});

test("events replay across a restart, in order", () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  const a = new Store(dir);
  for (let i = 0; i < 5; i++) a.appendEvent("session_1", ev(i));

  const b = new Store(dir); // restart
  expect(b.listEvents("session_1", { limit: 1000 }).map((e) => e.id)).toEqual(
    ["sevt_0", "sevt_1", "sevt_2", "sevt_3", "sevt_4"],
  );
});

test("events are durable on write without a clean close (crash-safe)", () => {
  // The jsonl torn-tail case is gone; the SQLite analog is that each append is its own
  // committed insert, so an abrupt exit (no checkpoint/close) never loses committed events.
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  const a = new Store(dir);
  a.appendEvent("session_1", ev(0));
  a.appendEvent("session_1", ev(1));
  // No explicit close of `a` — simulate an abrupt process exit (WAL not checkpointed).
  const b = new Store(dir); // must not throw; committed events survive
  expect(b.listEvents("session_1", { limit: 1000 }).map((e) => e.id)).toEqual(["sevt_0", "sevt_1"]);
});

test("no dataDir: events stay in memory, nothing written to disk", () => {
  const s = new Store(); // pure in-memory
  s.appendEvent("session_1", ev(0));
  expect(s.listEvents("session_1", { limit: 10 }).length).toBe(1);
});

test("events page correctly from SQLite across many entries (P2-10: no full in-RAM array)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  const a = new Store(dir);
  for (let i = 0; i < 250; i++) a.appendEvent("session_1", ev(i));
  // The W4 id cursor resolves the given id to its durable seq (id string format is irrelevant), then reads
  // strictly-later events — a stable page even under concurrent mutation elsewhere.
  expect(a.listEvents("session_1", { limit: 100 }).map((e) => e.id)[0]).toBe("sevt_0");
  expect(a.listEvents("session_1", { limit: 100, afterId: "sevt_99" }).map((e) => e.id)).toEqual(
    Array.from({ length: 100 }, (_, i) => `sevt_${100 + i}`),
  );
  expect(a.listEvents("session_1", { limit: 100, afterId: "sevt_199" }).map((e) => e.id)).toEqual(
    Array.from({ length: 50 }, (_, i) => `sevt_${200 + i}`),
  ); // last partial page
  expect(a.listEvents("session_1", { limit: 100, afterId: "sevt_249" })).toEqual([]); // past the end
  expect(a.listEvents("unknown", { limit: 10 })).toEqual([]); // unknown sid
  // Survives a restart, still paged from SQLite.
  const b = new Store(dir);
  expect(b.listEvents("session_1", { limit: 1000 }).length).toBe(250);
});

test("appendEvent returns the assigned per-session seq (0-based, monotonic)", () => {
  const s = new Store();
  expect(s.appendEvent("session_1", ev(0))).toBe(0);
  expect(s.appendEvent("session_1", ev(1))).toBe(1);
  expect(s.appendEvent("session_2", ev(0))).toBe(0); // per-session, not global
  expect(s.appendEvent("session_1", ev(2))).toBe(2);
});

test("listEventsSince returns events with seq > afterSeq, in order, each carrying its seq", () => {
  const s = new Store();
  for (let i = 0; i < 5; i++) s.appendEvent("session_1", ev(i)); // seq 0..4
  // resume after seq 1 → seq 2,3,4
  const rows = s.listEventsSince("session_1", 1, 100);
  expect(rows.map((r) => r.seq)).toEqual([2, 3, 4]);
  expect(rows.map((r) => r.event.id)).toEqual(["sevt_2", "sevt_3", "sevt_4"]);
  // limit clamps; negative limit → empty (match listEvents clamp, not SQLite's "unlimited")
  expect(s.listEventsSince("session_1", 1, 2).map((r) => r.seq)).toEqual([2, 3]);
  expect(s.listEventsSince("session_1", 1, -1)).toEqual([]);
  // afterSeq past the end → empty; unknown sid → empty
  expect(s.listEventsSince("session_1", 99, 100)).toEqual([]);
  expect(s.listEventsSince("nope", 0, 100)).toEqual([]);
});
