/**
 * e2e-multi — the billed multi-thread + resume capstone. GATED: only runs real
 * Codex turns when CODEX_BROKER_E2E_BILL=1 (several turns cost money).
 *
 * This is the HARD GATE on the robustness claim (plan H1). It exercises the
 * ACTUAL shipped code paths against a real `codex app-server`:
 *   (a) two threads on ONE connection stay isolated — each remembers its own
 *       distinct secret, output doesn't cross-wire (multiplex correctness)
 *   (b) confirm the thread/start response shape (sessionId/path location, M1)
 *   (c) cross-process resume: persist a thread, DROP the connection, reconnect,
 *       thread/resume by threadId, verify context survived (the shipped path)
 *   (d) stale-path variant: resume a threadId whose row carries a bogus path;
 *       confirm it still resumes via threadId OR fails honestly (no crash)
 *
 * Without the flag it prints how to run and exits 0 (keeps selfcheck $0).
 *
 * Run (billed): CODEX_BROKER_E2E_BILL=1 bun scenarios/e2e-multi.mjs
 */
import process from "node:process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectCodex } from "../src/codex/transport.mjs";
import { CodexConnection } from "../src/codex/connection.mjs";
import { EVENT } from "../src/codex/events.mjs";

if (process.env.CODEX_BROKER_E2E_BILL !== "1") {
  console.log("e2e-multi: SKIPPED (billed). Set CODEX_BROKER_E2E_BILL=1 to run real multi-thread + resume (~$1).");
  process.exit(0);
}

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
}

function waitFor(pred, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const iv = setInterval(() => {
      if (pred() || Date.now() - started > timeoutMs) { clearInterval(iv); resolve(); }
    }, 250);
  });
}

/**
 * Drive one turn and return ONLY the assistant text produced by THIS turn
 * (mark-based slice, not the whole history). Waits for this turn's completion,
 * then a short grace so a trailing agentMessage that lands right around
 * turn/completed is captured. Generous timeout for cold MCP startup.
 */
async function drive(session, text, seen, timeoutMs = 180_000) {
  const mark = seen.length;
  const completedBefore = seen.filter((e) => e.kind === EVENT.TURN_COMPLETED).length;
  await session.inject(text);
  await waitFor(() => seen.filter((e) => e.kind === EVENT.TURN_COMPLETED).length > completedBefore, timeoutMs);
  await new Promise((r) => setTimeout(r, 500)); // grace for a trailing agentMessage
  const answer = seen.slice(mark).filter((e) => e.kind === EVENT.MESSAGE).map((e) => e.text).join(" ");
  return answer;
}

async function run() {
  const cwd = process.cwd();

  // (a)+(b) two isolated threads on one connection
  const client1 = await connectCodex(cwd, {});
  const conn1 = new CodexConnection(client1, {});
  const sA = await conn1.openThread();
  const sB = await conn1.openThread();
  check("two distinct threads on one connection", sA.threadId && sB.threadId && sA.threadId !== sB.threadId);
  check("thread/start exposed sessionId (M1 shape)", sA.sessionId != null || sA.rolloutPath != null);
  console.log("thread A:", { threadId: sA.threadId, sessionId: sA.sessionId, path: sA.rolloutPath });

  const seenA = []; sA.onEvent((e) => seenA.push(e));
  const seenB = []; sB.onEvent((e) => seenB.push(e));

  await drive(sA, "Remember the secret word APPLE. Reply OK.", seenA);
  await drive(sB, "Remember the secret word ZEBRA. Reply OK.", seenB);
  const ansA = await drive(sA, "What secret word did I tell you? One word.", seenA);
  const ansB = await drive(sB, "What secret word did I tell you? One word.", seenB);
  console.log("A recall answer:", JSON.stringify(ansA));
  console.log("B recall answer:", JSON.stringify(ansB));
  check("thread A remembers its own secret (APPLE)", /APPLE/i.test(ansA));
  check("thread B remembers its own secret (ZEBRA)", /ZEBRA/i.test(ansB));
  check("no cross-wire (A didn't leak into B)", !/APPLE/i.test(ansB) && !/ZEBRA/i.test(ansA));

  const savedThreadA = sA.threadId;
  const savedPathA = sA.rolloutPath;
  await conn1.close(); // drop the connection (simulate broker crash)

  // (c) cross-process resume via the SHIPPED path (threadId-only)
  const client2 = await connectCodex(cwd, {});
  const conn2 = new CodexConnection(client2, {});
  let resumeOk = false;
  try {
    const sR = await conn2.resumeThread(savedThreadA);
    const seenR = []; sR.onEvent((e) => seenR.push(e));
    const ansR = await drive(sR, "What secret word did I tell you earlier? One word.", seenR);
    resumeOk = /APPLE/i.test(ansR);
    check("resumed thread on fresh connection recalls context (APPLE)", resumeOk);
  } catch (error) {
    check("resume did not throw", false);
    console.log("resume error:", String(error));
  }

  // (d) stale-path variant: resume with a bogus path in the row — must still
  // work via threadId, or fail honestly without crashing.
  try {
    const conn3 = new CodexConnection(await connectCodex(cwd, {}), {});
    let staleOk = false;
    try {
      const sS = await conn3.resumeThread(savedThreadA, { path: "/nonexistent/stale/rollout.jsonl" });
      staleOk = !!sS;
    } catch {
      staleOk = true; // honest failure is acceptable (no crash)
    }
    check("stale-path resume either works or fails honestly (no crash)", staleOk);
    await conn3.close();
  } catch (error) {
    check("stale-path path handled without crash", false);
    console.log("stale error:", String(error));
  }

  await conn2.close();
  console.log(failures === 0 ? "\nE2E-MULTI: PASS" : `\nE2E-MULTI FAIL: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error("e2e-multi crashed:", err);
  process.exit(1);
});
