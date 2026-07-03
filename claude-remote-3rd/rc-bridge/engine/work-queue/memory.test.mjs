import { test, expect } from "bun:test";
import { createMemoryWorkQueue } from "./memory.mjs";

test("reclaims a claimed item whose lease expired, never losing it", () => {
  const q = createMemoryWorkQueue();
  q.enqueue({ id: "w1", sessionId: "sess_1" });

  const claimed = q.claim(1000, 0);             // claim at t=0 under a 1000ms lease
  expect(claimed.id).toBe("w1");
  expect(q.claim(1000, 0)).toBeNull();          // nothing left to claim

  expect(q.reclaim(500)).toEqual([]);           // lease still valid
  expect(q.reclaim(1001)).toEqual(["w1"]);      // lease expired -> reclaimed to queued
  expect(q.claim(1000, 1001).id).toBe("w1");    // re-claimable (NOT lost, unlike shift())
});

test("heartbeat extends a lease so a live worker is not reclaimed", () => {
  const q = createMemoryWorkQueue();
  q.enqueue({ id: "w2" });
  q.claim(1000, 0);
  expect(q.heartbeat("w2", 1000, 900)).toBe(true); // extend lease to 1900
  expect(q.reclaim(1001)).toEqual([]);             // not expired anymore
  expect(q.ack("w2")).toBe(true);
  expect(q.reclaim(5000)).toEqual([]);             // acked -> gone
});
