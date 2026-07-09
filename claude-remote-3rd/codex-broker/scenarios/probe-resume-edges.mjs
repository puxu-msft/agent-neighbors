/**
 * probe-resume-edges — billed probe for codex_resume edge semantics + registry field
 * wire口径 (spec 2026-07-10 P-B). GATED: only runs real Codex turns when
 * CODEX_BROKER_E2E_BILL=1; otherwise prints how to run and exits 0 ($0 selfcheck).
 *
 * Probes against REAL codex (each independently, so a wedge in one doesn't hide the rest):
 *   (1) unknown-thread_id — resume a thread_id the app-server never wrote; observe the
 *       real error shape (vs guessing). Should FAIL LOUD, not hang / silently succeed.
 *   (2) gate-replay-on-resume (best-effort) — raise a requires-action gate, detach WITHOUT
 *       answering, resume by thread_id, observe whether the gate re-surfaces as
 *       requires-action (spec P1-8). Inconclusive if codex doesn't re-raise on a tiny prompt.
 *   (3) sessionId / rolloutPath field口径 — after a real thread/start, inspect
 *       session.sessionId + session.rolloutPath. The durable registry (P-C) stores these;
 *       this pins whether they are actually populated on the real wire or defensively null.
 *
 * Run (billed): CODEX_BROKER_E2E_BILL=1 bun scenarios/probe-resume-edges.mjs
 */
import process from "node:process";
import { McpCodexManager } from "../src/mcp/manager.mjs";

if (process.env.CODEX_BROKER_E2E_BILL !== "1") {
  console.log("probe-resume-edges: SKIPPED (billed). Set CODEX_BROKER_E2E_BILL=1 to run real Codex turns (~$0.3).");
  process.exit(0);
}

function withTimeout(p, ms, label) {
  let t;
  return Promise.race([
    Promise.resolve(p).then((v) => { clearTimeout(t); return v; }, (e) => { clearTimeout(t); throw e; }),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms); })
  ]);
}

async function runTurn(mgr, handle, { answerGates = true, timeoutMs = 60_000 } = {}) {
  const messages = [];
  const kinds = new Set();
  const gates = [];
  const started = Date.now();
  let done = false;
  while (Date.now() - started < timeoutMs) {
    for (const e of mgr.poll(handle)) {
      kinds.add(e.kind);
      if (e.kind === "message" && e.text) messages.push(e.text);
      if (e.kind === "requires-action") { gates.push(e); if (answerGates) mgr.answer(handle, e.gate_id, "approve"); }
      if (e.kind === "turn-completed") done = true;
    }
    if (done) { for (const e of mgr.poll(handle)) { kinds.add(e.kind); if (e.kind === "message" && e.text) messages.push(e.text); } break; }
    if (!answerGates && gates.length) break; // stop at first unanswered gate
    await new Promise((r) => setTimeout(r, 400));
  }
  return { text: messages.join("\n"), kinds: [...kinds], gates, done };
}

async function run() {
  const findings = {};

  // (1) unknown-thread_id — separate manager so its app-server death doesn't taint others
  {
    const mgr = new McpCodexManager({ cwd: process.cwd() });
    let err = null, res = null;
    try { res = await withTimeout(mgr.resume({ thread_id: "does-not-exist-probe-0000" }), 40_000, "unknown-resume"); }
    catch (e) { err = e; }
    findings.unknown_thread_id = { errored: !!err, error_message: err ? String(err.message) : null, result: res ?? null };
    console.log("[1] unknown-thread_id:", JSON.stringify(findings.unknown_thread_id));
    await mgr.teardown().catch(() => {});
  }

  // (3) sessionId / rolloutPath field口径 — after a real thread/start (do this before the
  //     gate probe so we get the fields even if the gate probe wedges)
  {
    const mgr = new McpCodexManager({ cwd: process.cwd() });
    try {
      const r = await withTimeout(mgr.start({}), 40_000, "field-start");
      const handle = mgr.handles.get(r.handle);
      const s = handle?.session;
      findings.fields = {
        thread_id: r.thread_id ?? null,
        session_id: s?.sessionId ?? null,
        rollout_path: s?.rolloutPath ?? null,
        session_id_type: typeof s?.sessionId,
        rollout_path_type: typeof s?.rolloutPath
      };
      console.log("[3] fields after thread/start:", JSON.stringify(findings.fields));
      await mgr.stop(r.handle).catch(() => {});
    } finally { await mgr.teardown().catch(() => {}); }
  }

  // (2) gate-replay-on-resume (best-effort) — induce a gate, detach unanswered, resume, observe
  {
    const mgr = new McpCodexManager({ cwd: process.cwd() });
    try {
      // approval_policy on-request + a command request should raise an APPROVAL gate.
      const r = await withTimeout(mgr.start({ approval_policy: "on-request", sandbox: "workspace-write" }), 40_000, "gate-start");
      await withTimeout(mgr.send(r.handle, "Run the shell command: echo probe-gate. Ask approval first."), 30_000, "gate send");
      const t = await runTurn(mgr, r.handle, { answerGates: false, timeoutMs: 45_000 });
      const raisedGate = t.gates.length > 0;
      const threadId = r.thread_id;
      await mgr.stop(r.handle).catch(() => {}); // detach WITHOUT answering the gate
      let rr = null, resumeErr = null;
      try { rr = await withTimeout(mgr.resume({ thread_id: threadId }), 40_000, "gate-resume"); } catch (e) { resumeErr = e; }
      let replayGate = null;
      if (rr) {
        // poll once (no send) to see if a requires-action re-surfaces on resume
        await new Promise((res) => setTimeout(res, 800));
        const evs = mgr.poll(rr.handle);
        replayGate = evs.some((e) => e.kind === "requires-action");
        await mgr.stop(rr.handle).catch(() => {});
      }
      findings.gate_replay = { raised_gate_before_detach: raisedGate, gate_kinds: t.gates.map((g) => g.action_type), resumed: !!rr, resume_error: resumeErr ? String(resumeErr.message) : null, gate_replayed_on_resume: replayGate };
      console.log("[2] gate-replay:", JSON.stringify(findings.gate_replay));
    } finally { await mgr.teardown().catch(() => {}); }
  }

  console.log("\n=== PROBE FINDINGS (feed into P-C registry + ADR-034 amendment) ===");
  console.log(JSON.stringify(findings, null, 2));
  process.exit(0);
}

run().catch((err) => { console.error("probe-resume-edges crashed:", err); process.exit(1); });
