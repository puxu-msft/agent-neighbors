import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../core/store";

const ev = (i: number) => ({ id: `sevt_${i}`, type: "agent.message", processed_at: "t" });

test("appendEvent appends to a per-session jsonl and does NOT rewrite the catalog", () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  const s = new Store(dir);
  s.putAgent({ type: "agent", id: "agent_1", name: "x", model: { id: "m", speed: "standard" }, version: 1,
    description: null, system: null, tools: [], skills: [], mcp_servers: [], metadata: {}, multiagent: null,
    created_at: "t", updated_at: "t", archived_at: null });
  const catalog = join(dir, "ma-catalog.json");
  const before = statSync(catalog).mtimeMs;
  const catalogText = readFileSync(catalog, "utf8");

  for (let i = 0; i < 50; i++) s.appendEvent("session_1", ev(i));

  // The catalog file is untouched by event appends (no whole-catalog rewrite — the O(n^2) fix).
  expect(readFileSync(catalog, "utf8")).toBe(catalogText);
  expect(statSync(catalog).mtimeMs).toBe(before);
  // Events landed in the per-session append-only log, one line each.
  const jsonl = readFileSync(join(dir, "events", "session_1.jsonl"), "utf8").trim().split("\n");
  expect(jsonl.length).toBe(50);
  // And the catalog JSON carries no events key.
  expect(JSON.parse(catalogText)).not.toHaveProperty("events");
});

test("events replay from the jsonl log across a restart, in order", () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  const a = new Store(dir);
  for (let i = 0; i < 5; i++) a.appendEvent("session_1", ev(i));

  const b = new Store(dir); // restart
  expect(b.listEvents("session_1", { limit: 1000, page: 0 }).map((e) => e.id)).toEqual(
    ["sevt_0", "sevt_1", "sevt_2", "sevt_3", "sevt_4"],
  );
});

test("a torn last line (crash mid-append) is skipped, not quarantining the whole session log", () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  const a = new Store(dir);
  a.appendEvent("session_1", ev(0));
  a.appendEvent("session_1", ev(1));
  // Simulate a crash mid-append: a trailing partial JSON line with no newline.
  appendFileSync(join(dir, "events", "session_1.jsonl"), '{"id":"sevt_2","type":"agent.mess');

  const b = new Store(dir); // restart must not throw and must keep the two good events
  expect(b.listEvents("session_1", { limit: 1000, page: 0 }).map((e) => e.id)).toEqual(["sevt_0", "sevt_1"]);
});

test("no dataDir: events stay in memory, nothing written to disk", () => {
  const s = new Store(); // pure in-memory
  s.appendEvent("session_1", ev(0));
  expect(s.listEvents("session_1", { limit: 10, page: 0 }).length).toBe(1);
});
