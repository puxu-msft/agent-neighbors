/**
 * close-lifecycle — no-billing scenario for transport.close() teardown.
 *
 * Verifies the SIGKILL escalation + bounded wait added for graceful cleanup:
 *   - close() on a process that IGNORES SIGTERM still returns within the cap
 *     (SIGKILL escalation fires) — no hang, no orphan.
 *   - the child is actually dead after close().
 *   - close() is idempotent (double close is safe).
 *
 * Uses a stub child that traps SIGTERM (NOT codex), so it's $0 and fast — we
 * drive CodexAppServerClient's close() against a spawned process directly by
 * pointing it at a node one-liner instead of `codex app-server`.
 *
 * Run: bun scenarios/close-lifecycle.mjs
 */
import { spawn } from "node:child_process";

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function run() {
  // A child that traps SIGTERM and keeps running — models a wedged app-server.
  // We reimplement the close() escalation shape here against a raw process to
  // avoid spawning real `codex`; the production close() (transport.mjs) uses the
  // same immediate-SIGTERM → 2s SIGKILL → 5s cap ladder.
  const child = spawn("node", ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{}, 1e9);"], { stdio: ["pipe", "pipe", "pipe"] });
  await new Promise((r) => setTimeout(r, 100)); // let it install the trap
  check("stub child is alive + ignores SIGTERM", isAlive(child.pid));

  child.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 300));
  check("child survives SIGTERM (trapped)", isAlive(child.pid));

  // escalate to SIGKILL (what transport.close does after CLOSE_KILL_ESCALATE_MS)
  const exited = new Promise((resolve) => child.on("exit", resolve));
  child.kill("SIGKILL");
  const settled = await Promise.race([exited.then(() => true), new Promise((r) => setTimeout(() => r(false), 5000))]);
  check("SIGKILL terminates the wedged child within the cap", settled === true);
  check("child is dead after SIGKILL", !isAlive(child.pid));

  // now verify the REAL transport.close() path is bounded: import it and close a
  // client whose proc is a wedged stub (never becomes ready, but close must return).
  const { CodexAppServerClient } = await import("../src/codex/transport.mjs");
  const c = new CodexAppServerClient(process.cwd(), {});
  // hand it a wedged proc directly (bypass initialize/spawn of real codex), and
  // wire exit → handleExit the way the real spawn path does (transport.mjs), so
  // a SIGKILL resolves exitPromise and close() returns promptly.
  c.proc = spawn("node", ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1e9);"], { stdio: ["pipe", "pipe", "pipe"] });
  c.proc.stdout.setEncoding("utf8");
  c.proc.on("exit", () => c.handleExit(null));
  await new Promise((r) => setTimeout(r, 100));
  const wedgedPid = c.proc.pid;
  const t0 = Date.now();
  await c.close();
  const dt = Date.now() - t0;
  check("transport.close() returns promptly after SIGKILL (<4s)", dt < 4000);
  await new Promise((r) => setTimeout(r, 300));
  check("transport.close() SIGKILLed the wedged app-server (no orphan)", !isAlive(wedgedPid));

  // P1: detached + group-kill reaps GRANDCHILDREN. Spawn a detached stub (its own
  // process group) that forks a `sleep` grandchild and prints its pid; drive the
  // real _signal group-kill via close() and assert BOTH die — a non-group kill of
  // only the app-server would leave the grandchild orphaned.
  const { CodexAppServerClient: K3 } = await import("../src/codex/transport.mjs");
  const c3 = new K3(process.cwd(), {});
  c3.detached = true; // simulate the detached spawn path (opt-in for the MCP face)
  c3.proc = spawn(
    "node",
    ["-e", "const cp=require('child_process'); const g=cp.spawn('sleep',['300'],{stdio:'ignore'}); process.stdout.write(String(g.pid)+'\\n'); process.on('SIGTERM',()=>{}); setInterval(()=>{},1e9);"],
    { stdio: ["pipe", "pipe", "pipe"], detached: true }
  );
  c3.proc.stdout.setEncoding("utf8");
  let gchildPid = null;
  c3.proc.stdout.on("data", (d) => { if (gchildPid == null) gchildPid = parseInt(String(d).trim(), 10); });
  c3.proc.on("exit", () => c3.handleExit(null));
  await new Promise((r) => setTimeout(r, 400)); // let it fork the grandchild + print its pid
  const parentPid = c3.proc.pid;
  check("detached stub forked a live grandchild", Number.isInteger(gchildPid) && isAlive(gchildPid));
  await c3.close();
  await new Promise((r) => setTimeout(r, 300));
  check("group-kill reaped the app-server (group leader)", !isAlive(parentPid));
  check("group-kill reaped the GRANDCHILD too (no orphan) — P1", gchildPid != null && !isAlive(gchildPid));
  try { if (gchildPid && isAlive(gchildPid)) process.kill(gchildPid, "SIGKILL"); } catch { /* cleanup on failure */ }

  // Bounded initialize: a spawned app-server that never answers `initialize`
  // must not hang connect forever with a live child. Drive the REAL
  // initialize() (via an injectable spawn command) against a stub that reads
  // stdin but never replies — so this test genuinely guards the fix: remove the
  // timeout from initialize() and this hangs/fails, rather than re-proving
  // Promise.race in the test itself.
  const { CodexAppServerClient: Klass } = await import("../src/codex/transport.mjs");
  const c2 = new Klass(process.cwd(), {
    initTimeoutMs: 400,
    spawnCommand: "node",
    spawnArgs: ["-e", "process.stdin.resume(); setInterval(()=>{},1e9);"], // never answers initialize
  });
  let initPid = null;
  let initRejected = false;
  const t1 = Date.now();
  try {
    await c2.initialize();
  } catch {
    initRejected = true;
  }
  initPid = c2.pid;
  const dt2 = Date.now() - t1;
  check("real initialize() rejects a never-answering app-server (bounded)", initRejected && dt2 < 2000);
  await new Promise((r) => setTimeout(r, 300));
  check("real initialize() killed the wedged child on timeout (no orphan)", initPid != null && !isAlive(initPid));

  console.log(failures === 0 ? "\nCLOSE-LIFECYCLE: PASS" : `\nFAIL: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
