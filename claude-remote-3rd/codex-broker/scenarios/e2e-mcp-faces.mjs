/**
 * e2e-mcp-faces — billed end-to-end for the §5 additions (identity passthrough,
 * spawn, ll_resume). GATED: only runs real Codex turns when
 * CODEX_BROKER_E2E_BILL=1 (turns cost money on your own channel); otherwise prints
 * how to run and exits 0 (so selfcheck stays $0). Prompts are tiny to bound cost.
 *
 * Proves against REAL codex:
 *   (1) identity passthrough — developer_instructions reach the worker (it obeys a
 *       distinctive marker instruction)
 *   (2) spawn — asynchronous delegation (approval_policy=never) returns a handle;
 *       ll_await observes state changes and poll collects its completion frame
 *   (3) ll_resume — a thread detached by ll_stop is reattached by thread_id and
 *       its conversation CONTEXT is intact (the worker recalls an earlier secret)
 *
 * Run (billed): CODEX_BROKER_E2E_BILL=1 bun scenarios/e2e-mcp-faces.mjs
 */
import process from "node:process";
import { McpCodexManager } from "../src/mcp/manager.mjs";

if (process.env.CODEX_BROKER_E2E_BILL !== "1") {
  console.log("e2e-mcp-faces: SKIPPED (billed). Set CODEX_BROKER_E2E_BILL=1 to run real Codex turns (~$0.3).");
  process.exit(0);
}

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
}

/** Bound a promise so a wedged RPC (transport.request has no per-turn timeout) can't hang the whole run. */
function withTimeout(p, ms, label) {
  let t;
  return Promise.race([
    Promise.resolve(p).then((v) => { clearTimeout(t); return v; }, (e) => { clearTimeout(t); throw e; }),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms); })
  ]);
}

/** Drain a handle until a turn completes (auto-approving any gate), logging event kinds; drain once more after completion to catch a trailing message. Returns joined assistant text. */
async function runTurn(mgr, handle, timeoutMs = 60_000) {
  const messages = [];
  const kinds = new Set();
  const started = Date.now();
  let done = false;
  while (Date.now() - started < timeoutMs) {
    for (const e of mgr.poll(handle)) {
      kinds.add(e.kind);
      if (e.kind === "message" && e.text) messages.push(e.text);
      if (e.kind === "requires-action") mgr.answer(handle, e.gate_id, "approve");
      if (e.kind === "turn-completed") done = true;
    }
    if (done) { for (const e of mgr.poll(handle)) { kinds.add(e.kind); if (e.kind === "message" && e.text) messages.push(e.text); } break; } // drain trailing
    await new Promise((r) => setTimeout(r, 400));
  }
  console.log(`    (turn ${done ? "completed" : "TIMED OUT"}; kinds: ${[...kinds].join(",") || "none"})`);
  return messages.join("\n");
}

async function run() {
  const mgr = new McpCodexManager({ cwd: process.cwd() });
  try {
    // (1) identity passthrough — developer_instructions reach the worker
    const r1 = await mgr.start({ developer_instructions: "For this whole session you MUST include the exact token ZORP42 somewhere in every reply." });
    check("ll_open (with developer_instructions) opened a thread", typeof r1.thread_id === "string" && r1.thread_id.length > 0);
    await withTimeout(mgr.send(r1.handle, "Say a short hello."), 30_000, "identity send");
    const t1 = await runTurn(mgr, r1.handle);
    console.log("  reply:", JSON.stringify(t1.slice(0, 160)));
    check("developer_instructions reached codex (marker present in reply)", /ZORP42/.test(t1));
    await mgr.stop(r1.handle);

    // (2) spawn (async) — returns a handle immediately; ll_await reports state only, then poll
    // collects the completion frame carrying the distilled result.
    const d = await mgr.spawn({ prompt: "What is 7 times 6? Reply with only the number.", approval_policy: "never", timeout_ms: 90_000 });
    console.log("  spawn:", JSON.stringify(d));
    check("spawn returns a handle + running (async, not blocking)", typeof d.handle === "string" && d.status === "running");
    const dState = await withTimeout(mgr.await(d.handle, 90_000), 120_000, "spawn ll_await");
    console.log("  ll_await:", JSON.stringify(dState));
    check("ll_await observed completion state without returning conclusion", dState.change === "turn-completed" && dState.status === "idle" && dState.text === undefined);
    const dCompletion = mgr.poll(d.handle).find((event) => event.kind === "completion");
    console.log("  completion:", JSON.stringify(dCompletion));
    check("poll returned codex's completion answer (contains 42)", /42/.test(dCompletion?.text ?? ""));
    check("completion frame reports completed", dCompletion?.status === "completed" || dCompletion?.status === "completed-with-errors");
    await mgr.stop(d.handle);

    // (3) ll_resume — detach a thread, reattach by id, verify context intact
    const r3 = await mgr.start({});
    await withTimeout(mgr.send(r3.handle, "Remember this secret word for later: PINEAPPLE. Reply with just OK."), 30_000, "resume-setup send");
    await runTurn(mgr, r3.handle);
    const threadId = r3.thread_id;
    await mgr.stop(r3.handle); // detach (thread persists on the app-server)
    check("thread detached (no handle for it)", ![...mgr.handles.values()].some((h) => h.threadId === threadId));
    let rr = null, resumeErr = null;
    try { rr = await withTimeout(mgr.resume({ thread_id: threadId }), 40_000, "ll_resume"); } catch (e) { resumeErr = e; }
    check("ll_resume reattached the thread", rr && rr.thread_id === threadId);
    if (rr) {
      let sendErr = null;
      try { await withTimeout(mgr.send(rr.handle, "What was the secret word I told you earlier? Reply with just the word."), 30_000, "post-resume send"); } catch (e) { sendErr = e; }
      check("post-resume send returned (no wedge)", !sendErr);
      if (!sendErr) {
        const t3 = await runTurn(mgr, rr.handle);
        console.log("  resumed reply:", JSON.stringify(t3.slice(0, 160)));
        check("resumed thread retained conversation context (recalls PINEAPPLE)", /PINEAPPLE/i.test(t3));
      } else {
        console.log("  post-resume send wedged:", String(sendErr.message));
      }
      await mgr.stop(rr.handle).catch(() => {});
    } else {
      console.log("  ll_resume failed:", String(resumeErr && resumeErr.message));
    }
  } finally {
    await mgr.teardown();
    check("teardown reaped the app-server child", mgr.connection === null);
  }

  console.log(failures === 0 ? "\nE2E-FACES: PASS" : `\nE2E-FACES FAIL: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error("e2e-mcp-faces crashed:", err);
  process.exit(1);
});
