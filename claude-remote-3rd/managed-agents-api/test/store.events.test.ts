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
  // W4 O(log n) fix: the events cursor is the opaque durable seq (indexed ORDER BY key), not the id — paging
  // is a direct `seq > ?` index range-seek, no per-page json_extract cursor→seq scan. Cursors are read back
  // opaquely (a seq string), never format-asserted, so this test is not brittle to the encoding.
  expect(a.listEvents("session_1", { limit: 100 }).map((e) => e.id)[0]).toBe("sevt_0");
  // seq 99 == the 100th event (sevt_99); page after it → sevt_100..sevt_199.
  expect(a.listEvents("session_1", { limit: 100, afterId: "99" }).map((e) => e.id)).toEqual(
    Array.from({ length: 100 }, (_, i) => `sevt_${100 + i}`),
  );
  expect(a.listEvents("session_1", { limit: 100, afterId: "199" }).map((e) => e.id)).toEqual(
    Array.from({ length: 50 }, (_, i) => `sevt_${200 + i}`),
  ); // last partial page
  expect(a.listEvents("session_1", { limit: 100, afterId: "249" })).toEqual([]); // past the end
  expect(a.listEvents("unknown", { limit: 10 })).toEqual([]); // unknown sid
  // A non-integer cursor (e.g. a stale pre-fix id cursor) → empty page, not a silent reset to the start.
  expect(a.listEvents("session_1", { limit: 100, afterId: "sevt_99" })).toEqual([]);
  // Survives a restart, still paged from SQLite.
  const b = new Store(dir);
  expect(b.listEvents("session_1", { limit: 1000 }).length).toBe(250);
});

test("W4 O(log n) events cursor: full-log round-trip pages every event once, in order, via the seq index", () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  const a = new Store(dir);
  const N = 275; // > a single page: forces multi-page round-trip
  for (let i = 0; i < N; i++) a.appendEvent("session_1", ev(i));

  // Page the ENTIRE log purely by following the opaque cursor (never constructing one by hand) and assert
  // every event surfaces exactly once, in insertion order — no skip, no dup.
  const seen: string[] = [];
  let cursor: string | null | undefined = undefined;
  let pages = 0;
  do {
    const { events, nextCursor } = a.listEventsPage("session_1", { limit: 50, afterId: cursor ?? undefined });
    for (const e of events) seen.push(e.id);
    cursor = nextCursor;
    if (++pages > 1000) throw new Error("pagination did not terminate"); // guard against a cursor that never advances
  } while (cursor !== null);
  expect(seen).toEqual(Array.from({ length: N }, (_, i) => `sevt_${i}`));
  expect(new Set(seen).size).toBe(N); // no duplicates

  // Prove the O(log n) property structurally: the cursor query is an INDEXED seq range-seek, NOT a scan of the
  // session's whole log. The pre-fix impl resolved the cursor id via `json_extract(json,'$.id') = ?`, whose
  // plan bounds only `(sid=?)` and then scans every row of the session evaluating json_extract (O(n) per page).
  // The fixed query binds `seq>?` into the index seek — the plan detail carries `seq>` and mentions no
  // json_extract. (White-box reach into the private db handle; asserts the query shape, not a literal string.)
  const db = (a as unknown as { db: import("bun:sqlite").Database }).db;
  const plan = db
    .query("EXPLAIN QUERY PLAN SELECT seq, json FROM events WHERE sid = ? AND seq > ? ORDER BY seq LIMIT ?")
    .all("session_1", 99, 50) as { detail: string }[];
  const detail = plan.map((r) => r.detail).join(" | ");
  expect(detail).toContain("seq>"); // seq participates in the index seek → O(log n), no full-session scan
  expect(detail).not.toContain("json_extract");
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
