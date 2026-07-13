/**
 * e2e-mcp-subagent — the billed end-to-end scenario for the MCP face. GATED:
 * only runs a real Codex turn when CODEX_BROKER_E2E_BILL=1 (a turn costs money on
 * your own channel). Without the flag it prints how to run and exits 0 (so
 * selfcheck stays $0).
 *
 * Drives the REAL McpCodexManager (real connectCodex + a configured/usable codex)
 * through the full tool loop and proves the load-bearing lifetime seam:
 *   (a) ll_open opens a real task-scoped thread on a real app-server child
 *   (b) ll_send starts a turn; a mid-turn ll_send steers it (best-effort)
 *   (c) ll_poll drains real assistant output
 *   (d) a real requires-action gate (best-effort) is answered via ll_answer
 *   (e) [criterion #6] ll_stop closes ONLY that thread; the app-server child
 *       SURVIVES (same pid, client not closed); a second ll_open REUSES the
 *       same child (identical pid, no re-spawn)
 *   (f) teardown reaps the child (criterion #5)
 *
 * Run (billed): CODEX_BROKER_E2E_BILL=1 bun scenarios/e2e-mcp-subagent.mjs
 */
import process from "node:process";
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { CATEGORY } from "../src/codex/events.mjs";

if (process.env.CODEX_BROKER_E2E_BILL !== "1") {
  console.log("e2e-mcp-subagent: SKIPPED (billed). Set CODEX_BROKER_E2E_BILL=1 to run a real Codex turn (~$0.3).");
  process.exit(0);
}

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
}

/** Drain a handle until `pred(events)` or timeout; returns all events seen. */
async function pollUntil(mgr, handle, pred, timeoutMs = 60_000) {
  const seen = [];
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const events = mgr.poll(handle);
    for (const e of events) seen.push(e);
    // opportunistically answer any real gate so the turn can progress
    for (const e of events) {
      if (e.kind === "requires-action") {
        console.log(`  (answering gate ${e.gate_id}: ${e.action_type})`);
        mgr.answer(handle, e.gate_id, "approve");
      }
    }
    if (pred(seen)) return seen;
    await new Promise((r) => setTimeout(r, 400));
  }
  return seen;
}

async function run() {
  const mgr = new McpCodexManager({ cwd: process.cwd() });

  // (a) real start
  const r1 = await mgr.start({});
  mgr.recvMode(r1.handle, { categories: [CATEGORY.TEXT] });
  check("ll_open opened a real thread", typeof r1.thread_id === "string" && r1.thread_id.length > 0);
  const pid1 = mgr.connection.pid;
  check("app-server child has a pid", typeof pid1 === "number" && pid1 > 0);

  // diagnostic: log every raw session event so a failure shows routing vs filter
  const h1 = mgr.handles.get(r1.handle);
  h1.session.onEvent((e) => console.log(`  evt: ${e.kind}${e.text ? " " + JSON.stringify(e.text.slice(0, 50)) : ""}${e.turnId ? " turn=" + e.turnId : ""}`));

  // (b/c/d) send -> steer (best-effort) -> poll real output, answering any gate
  await mgr.send(r1.handle, "Reply with the single word READY and nothing else.");
  if (h1.session.isRunning) {
    await mgr.send(r1.handle, "Actually reply with the single word STEERED instead.");
    check("mid-turn steer accepted while running", true);
  }
  const seen = await pollUntil(mgr, r1.handle, (s) => s.some((e) => e.kind === "turn-completed"), 90_000);
  console.log("  poll saw kinds:", [...new Set(seen.map((e) => e.kind))].join(", ") || "(none)");
  check("real non-directed assistant work output flowed back as text via ll_poll", seen.some((e) => e.kind === "text" && e.text));
  check("turn completed", seen.some((e) => e.kind === "turn-completed"));
  const gateSeen = seen.some((e) => e.kind === "requires-action");
  console.log(gateSeen ? "  (a real gate was surfaced + answered)" : "  (no gate surfaced this run — approval path not exercised)");

  // (e) criterion #6: stop closes the thread; child survives; reuse same child
  await mgr.stop(r1.handle);
  check("after ll_stop the app-server client is NOT closed (child survives)", mgr.connection && mgr.connection.client.closed === false);
  check("after ll_stop the app-server pid is unchanged", mgr.connection.pid === pid1);
  const r2 = await mgr.start({});
  check("a second ll_open REUSES the same app-server child (identical pid, no re-spawn)", mgr.connection.pid === pid1);
  check("reused child opened a fresh distinct thread", r2.thread_id && r2.thread_id !== r1.thread_id);

  // (f) teardown reaps the child
  await mgr.teardown();
  check("teardown closed the connection (child reaped)", mgr.connection === null);

  console.log(failures === 0 ? "\nE2E: PASS" : `\nE2E FAIL: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error("e2e crashed:", err);
  process.exit(1);
});
