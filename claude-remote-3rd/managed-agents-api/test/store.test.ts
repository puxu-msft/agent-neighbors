import { test, expect } from "bun:test";
import { Store } from "../core/store";
import type { MaEvent } from "../core/types";

test("put/get round-trips agents, envs, sessions", () => {
  const s = new Store();
  s.putAgent({
    type: "agent",
    id: "agent_1",
    name: "n",
    model: { id: "m", speed: "standard" },
    version: 1,
    description: null,
    system: null,
    tools: [],
    skills: [],
    mcp_servers: [],
    metadata: {},
    multiagent: null,
    created_at: "t",
    updated_at: "t",
    archived_at: null,
  });
  expect(s.getAgent("agent_1")?.name).toBe("n");
  expect(s.getAgent("missing")).toBeUndefined();
});

test("event log appends and lists newest-last with the seq cursor", () => {
  const s = new Store();
  const mk = (i: number): MaEvent => ({ id: `sevt_${i}`, type: "agent.message", processed_at: "t" });
  for (let i = 0; i < 5; i++) s.appendEvent("session_1", mk(i));
  expect(s.listEvents("session_1", { limit: 1000 }).map((e) => e.id)).toEqual([
    "sevt_0", "sevt_1", "sevt_2", "sevt_3", "sevt_4",
  ]);
  // The events cursor is the opaque durable seq (W4 O(log n) fix). Round-trip: page 1 hands back its cursor,
  // feed it back → the next slice in order, no skip/dup. Assert the ROUND-TRIP, not a specific cursor string.
  const p1 = s.listEventsPage("session_1", { limit: 2 });
  expect(p1.events.map((e) => e.id)).toEqual(["sevt_0", "sevt_1"]);
  expect(p1.nextCursor).not.toBeNull();
  const p2 = s.listEventsPage("session_1", { limit: 2, afterId: p1.nextCursor! });
  expect(p2.events.map((e) => e.id)).toEqual(["sevt_2", "sevt_3"]);
  expect(s.listEvents("unknown", { limit: 10 })).toEqual([]);
});
