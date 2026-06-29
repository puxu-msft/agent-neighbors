import { test, expect } from "bun:test";
import { installLifecycle } from "./lifecycle.mjs";

// Drive the lifecycle by emitting signals on a throwaway emitter shape: we stub process.exit and
// process.on so the test never actually exits and never leaks real signal handlers.
async function withStubbedProcess(fn) {
  const handlers = {};
  const origOn = process.on.bind(process);
  const origExit = process.exit.bind(process);
  const exits = [];
  // @ts-ignore test shim
  process.on = (ev, h) => { (handlers[ev] ||= []).push(h); return process; };
  // @ts-ignore test shim
  process.exit = (code) => { exits.push(code); };
  try { return await fn(handlers, exits); } finally { process.on = origOn; process.exit = origExit; }
}

test("SIGTERM runs the shutdown hook then exits 0", async () => {
  let shut = 0;
  await withStubbedProcess(async (handlers, exits) => {
    installLifecycle({ logger: null, shutdown: async () => { shut++; } });
    await handlers["SIGTERM"][0]();
    expect(shut).toBe(1);
    expect(exits).toEqual([0]);
  });
});

test("a second signal during shutdown is ignored (idempotent)", async () => {
  let shut = 0;
  await withStubbedProcess(async (handlers, exits) => {
    installLifecycle({ logger: null, shutdown: async () => { shut++; await new Promise((r) => setTimeout(r, 10)); } });
    await Promise.all([handlers["SIGTERM"][0](), handlers["SIGINT"][0]()]);
    expect(shut).toBe(1); // only the first ran
  });
});

test("unhandledRejection is logged, not fatal (no exit); uncaughtException exits 1 after cleanup", async () => {
  let shut = 0; const logged = [];
  await withStubbedProcess(async (handlers, exits) => {
    installLifecycle({ logger: { error: (m) => logged.push(m), info() {}, warn() {} }, shutdown: async () => { shut++; } });
    handlers["unhandledRejection"][0](new Error("stray"));
    expect(logged).toContain("unhandledRejection");
    expect(exits).toEqual([]); // not fatal
    handlers["uncaughtException"][0](new Error("boom"));
    await new Promise((r) => setTimeout(r, 20)); // let the (fire-and-forget) cleanup run
    expect(logged).toContain("uncaughtException");
    expect(shut).toBe(1);
    expect(exits).toEqual([1]);
  });
});
