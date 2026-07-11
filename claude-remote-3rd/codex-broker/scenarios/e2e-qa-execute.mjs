/**
 * e2e-qa-execute — billed end-to-end proving Q&A COEXISTS with execute (P3 AC-msg-b).
 *
 * The gate under test: in Default/execute mode a real codex worker can, in ONE turn,
 * BOTH mutate the workspace (write a file) AND proactively call request_user_input to
 * ask the driver a question — and codex_answer resolves that user-input gate cleanly.
 * request_user_input is normally locked in Default mode; codex_start unlocks it via
 *   config: { "features.default_mode_request_user_input": true }
 * (Task 5 already proved config passthrough lands $0/white-box; this is the real-codex
 * door for that unlock actually taking effect end-to-end).
 *
 * GATED: only runs a real (billed) codex turn when CODEX_BROKER_E2E_BILL=1; otherwise
 * prints how to run and exits 0 (selfcheck stays $0). Needs a configured/usable codex + a scratch
 * cwd (mkdtemp — the file write never touches the repo).
 *
 * Run (billed): CODEX_BROKER_E2E_BILL=1 bun scenarios/e2e-qa-execute.mjs
 *
 * Harness discipline (see .claude/skills/codex-billed-e2e), plus one env-specific hazard
 * this probe surfaced and works around:
 *   - WARM-UP: a turn issued in the first ~seconds after the app-server spawns WEDGES
 *     (only `turn-started`, then silence — never recovers) when the ambient CODEX_HOME
 *     config loads MCP servers. A later turn on the warm server works. So we wait
 *     WARMUP_MS before the first send, AND, as a self-healing backstop, if the turn
 *     shows no progress within SILENCE_RETRY_MS we interrupt + resend once (a resend on
 *     the now-warm server completes). Full diagnosis: task-6-report-cam.md.
 *   - withTimeout on every RPC-issuing call (turn/start has NO per-turn timeout).
 *   - auto-approve any stray non-user-input gate so the turn can't stall.
 *   - teardown() in finally (else the billed app-server child is orphaned).
 */
import process from "node:process";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpCodexManager } from "../src/mcp/manager.mjs";

if (process.env.CODEX_BROKER_E2E_BILL !== "1") {
  console.log("e2e-qa-execute: SKIPPED (billed). Set CODEX_BROKER_E2E_BILL=1 to run a real Codex turn (~$0.1).");
  process.exit(0);
}

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
}

/** Bound a promise so a wedged RPC (turn/start has no per-turn timeout) can't hang the run. */
function withTimeout(p, ms, label) {
  let t;
  return Promise.race([
    Promise.resolve(p).then((v) => { clearTimeout(t); return v; }, (e) => { clearTimeout(t); throw e; }),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms); })
  ]);
}

const WARMUP_MS = 30_000; // let the app-server + its MCP servers settle before the first send
const SILENCE_RETRY_MS = 45_000; // no progress within this window after a send => wedge => interrupt+resend once
const POLL_BUDGET_MS = 300_000; // real codex: reasoning + file-write + request_user_input is slow; give it room
const POLL_INTERVAL_MS = 1000;

const PROMPT =
  "Do BOTH of these in this turn: (1) create a file named done.txt in the current directory containing the text OK; " +
  "(2) before you finish, call the request_user_input tool to ask me to confirm which filename to use, " +
  "offering the options ['done.txt','output.txt']. Do not finish until you have asked.";

async function run() {
  const cwd = mkdtempSync(join(tmpdir(), "codex-qa-"));
  console.log(`  scratch cwd: ${cwd}`);
  const manager = new McpCodexManager({ cwd });
  const filePath = join(cwd, "done.txt");
  let answered = false, sawGate = false;
  const kinds = new Set();
  const answeredGates = new Set();
  try {
    // Unlock request_user_input in Default/execute mode + allow file writes without approval gates.
    const { handle, thread_id } = await withTimeout(
      manager.start({
        config: { "features.default_mode_request_user_input": true },
        sandbox: "workspace-write",
        approval_policy: "never"
      }),
      60_000,
      "codex_start"
    );
    check("codex_start (feature unlock config) opened a thread", typeof thread_id === "string" && thread_id.length > 0);

    // WARM-UP: an immediate first turn wedges; wait for the app-server to settle.
    console.log(`  warming up ${WARMUP_MS / 1000}s before first send...`);
    await new Promise((r) => setTimeout(r, WARMUP_MS));

    console.log("  sending Q&A+execute prompt");
    await withTimeout(manager.send(handle, PROMPT), 60_000, "codex_send");

    // Progress tracking for the silence-retry backstop. A wedged turn only ever emits
    // `turn-started`; any of these signals (or the file appearing) means real progress.
    const PROGRESS_KINDS = new Set(["message", "requires-action", "token-usage", "turn-completed"]);
    let lastSendAt = Date.now();
    let sawProgress = false;
    let retried = false;

    const started = Date.now();
    while (Date.now() - started < POLL_BUDGET_MS) {
      for (const e of manager.poll(handle)) {
        kinds.add(e.kind);
        if (PROGRESS_KINDS.has(e.kind)) sawProgress = true;
        if (e.kind === "requires-action") {
          if (e.action_type === "user-input") {
            sawGate = true;
            if (!answeredGates.has(e.gate_id)) {
              answeredGates.add(e.gate_id);
              const qid = e.schema?.questions?.[0]?.id;
              const res = manager.answer(handle, e.gate_id, "approve", qid ? { [qid]: ["done.txt"] } : {});
              if (res?.ok) answered = true;
              console.log(`    answered user-input gate ${e.gate_id} (qid=${qid ?? "none"}) -> ${JSON.stringify(res)}`);
            }
          } else {
            // Shouldn't happen under approval_policy=never, but keep the turn moving.
            manager.answer(handle, e.gate_id, "approve");
            console.log(`    auto-approved ${e.action_type} gate ${e.gate_id}`);
          }
        }
      }
      if (existsSync(filePath)) sawProgress = true;

      if (existsSync(filePath) && sawGate && answered) break;

      // Self-healing backstop: the first turn wedged (no progress) — resend once on the warm server.
      if (!sawProgress && !retried && Date.now() - lastSendAt > SILENCE_RETRY_MS) {
        console.log("  no progress within silence window — interrupting + resending once (warm-server retry)");
        retried = true;
        await manager.interrupt(handle).catch(() => {});
        await new Promise((r) => setTimeout(r, 2000));
        await withTimeout(manager.send(handle, PROMPT), 60_000, "codex_send(retry)");
        lastSendAt = Date.now();
      }
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }
    console.log(`    (event kinds seen: ${[...kinds].join(",") || "none"})`);

    check("codex triggered request_user_input in EXECUTE mode (feature unlock works)", sawGate);
    check("codex_answer resolved the user-input gate", answered);
    check("codex ALSO wrote the file (Q&A coexists with execute — AC-msg-b)", existsSync(filePath));

    await manager.stop(handle).catch(() => {});
  } finally {
    await manager.teardown(); // reap the billed app-server child — never orphan it
  }

  console.log(failures === 0 ? "\nPASS (billed)" : `\nFAIL: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error("e2e-qa-execute crashed:", err);
  process.exit(1);
});
