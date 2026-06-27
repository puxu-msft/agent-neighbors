import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngine } from "./index.mjs";

test("engine persists environments + queue and resumes after restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "rcb-engine-"));

  const a = createEngine(dir);
  a.registerEnvironment({ id: "env_1", secret: "s", body: {} });
  a.enqueueWork({ id: "w1", sessionId: "sess_1" });

  const b = createEngine(dir); // restart
  expect(b.getEnvironment("env_1")?.secret).toBe("s");
  const claimed = b.claimWork(1000, 0);
  expect(claimed?.id).toBe("w1");          // queued item survived the restart
});

test("a reclaimed work item is re-claimable through the engine", () => {
  const dir = mkdtempSync(join(tmpdir(), "rcb-engine-"));
  const e = createEngine(dir);
  e.enqueueWork({ id: "w9" });
  e.claimWork(1000, 0);
  expect(e.reclaimWork(2000)).toEqual(["w9"]);
  expect(e.claimWork(1000, 2000)?.id).toBe("w9");
});

test("a CLAIMED item survives a restart and is reclaimable cross-instance (worker death + server restart)", () => {
  const dir = mkdtempSync(join(tmpdir(), "rcb-engine-"));

  const a = createEngine(dir);
  a.enqueueWork({ id: "w5", sessionId: "sess_5" });
  a.claimWork(1000, 0);                              // claimed under a lease; the worker then "dies"

  const b = createEngine(dir);                       // server restart: fresh instance from disk
  expect(b.claimWork(1000, 0)).toBeNull();           // claimed state survived the restart -> not re-dispatched while the lease holds
  expect(b.reclaimWork(2000)).toEqual(["w5"]);       // lease expired across the restart -> reclaimed, never lost
  expect(b.claimWork(1000, 2000)?.id).toBe("w5");    // re-claimable from the restarted server
});
