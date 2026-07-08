// SHIM-E2E GATE — a MANUAL real-`claude` smoke for the Form-B hybrid tap (Stage 6).
//
// Proves the in-process `spawnClaudeCodeProcess` tap actually sits on the below-SDK
// stream-json wire on a REAL claude turn, end to end, with TWO independent gates:
//
//   (a) WIRING  — the JSONL sink captured at least one below-SDK frame that ALWAYS
//                 appears: the `control_request` handshake (SDK → claude) OR the
//                 `system:init` frame (claude → SDK). We do NOT key on `hook_*`
//                 (config-dependent / flaky). This is the proof the tap is on the wire.
//   (b) FIDELITY — the turn still completes normally (ACP `end_turn`): interposing the
//                 tap did not corrupt the wire / break graceful teardown (§6b).
//
// Never asserts exact frame counts — real-claude output is nondeterministic.
//
// This drives `createLocalQueryFactory` (which reads `CLAUDE_ACP_SHIM=on` from the env at
// factory-creation time and installs the hybrid tap) through `createSessionRuntime` — the
// same shape as `dc-smoke.ts`, no ACP wire, just the runtime + the real Agent SDK.
//
// Behind the real-claude gate (like `ma-e2e.mjs`): spends credits + spawns a real
// subprocess, so it runs ONLY with `--live` or `RC_E2E_BILL=1`; otherwise it SKIPS.
//
// Run (isolated config dir so it doesn't pollute the real session store):
//   ISO=/tmp/shim-e2e-cfg; mkdir -p "$ISO"; cp ~/.claude/.credentials.json "$ISO/"
//   CLAUDE_CONFIG_DIR="$ISO" RC_E2E_BILL=1 bun scenarios/shim-e2e.mjs
//   rm -rf "$ISO"
//
// NOT part of CI (real subprocess + credits). Reusable gate tool.
//
// CI-GATING CONTRACT: a SKIP also exits 0, so the exit code ALONE is NOT a pass signal —
// any CI/automation wiring this in MUST gate on stdout containing the literal `SHIM-E2E-OK`
// (printed only on the all-checks-passed path below). A SKIP prints `SHIM-E2E-SKIP` and a
// failure prints `SHIM-E2E-FAIL`; neither contains `SHIM-E2E-OK`, so grepping for that
// marker cannot be masqueraded by a skipped or failed run.

import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LIVE = process.argv.includes("--live") || process.env.RC_E2E_BILL === "1";
if (!LIVE) {
  // Exits 0 (so a manual run isn't a "failure"), but prints SHIM-E2E-SKIP — NOT
  // SHIM-E2E-OK. CI must gate on the SHIM-E2E-OK marker, never on the exit code (see the
  // CI-GATING CONTRACT in the header): a skip must never masquerade as a pass.
  console.log(
    "SHIM-E2E-SKIP — billed real-claude gate; re-run with --live or RC_E2E_BILL=1 (needs a logged-in claude).",
  );
  process.exit(0);
}

// A secure 0700 temp dir for the capture file. mkdtemp yields 0700, which the JSONL sink's
// group/other-writable refusal accepts — a bare /tmp (1777, world-writable) would be REFUSED.
const outDir = mkdtempSync(join(tmpdir(), "shim-e2e-"));
const outFile = join(outDir, "capture.jsonl");

// Arm the operator-locked config BEFORE the factory is built — `resolveShimContext()` reads
// `process.env` once at factory-creation time. CAPTURE=frames exercises the content path too,
// but the WIRING gate keys only on frameType/frameSubtype (present regardless of capture).
process.env.CLAUDE_ACP_SHIM = "on";
process.env.CLAUDE_ACP_SHIM_CAPTURE = "frames";
process.env.CLAUDE_ACP_SHIM_OUT = outFile;

// Import AFTER the env is set (module side effects are none, but keep the ordering honest).
const { createSessionRuntime } = await import("../src/consumer.ts");
const { createLocalQueryFactory, defaultAgentSdk } = await import("../src/driver/local-sdk.ts");
const { createInitialState } = await import("../src/reducer/state.ts");

const cwd = process.env.SHIM_E2E_CWD ?? outDir;

function log(...a) {
  console.error("[shim-e2e]", ...a);
}

const connection = {
  async sessionUpdate() {},
  async requestPermission() {
    return { outcome: { outcome: "selected", optionId: "allow" } };
  },
  async notify() {},
};
// Auto-allow any tool (a one-word reply shouldn't need one, but be safe).
const allow = async () => ({ behavior: "allow" });

// ONE factory (built once → resolves the shim context once, opens the JSONL sink once).
const createQuery = createLocalQueryFactory(defaultAgentSdk);

function makeRuntime(sessionId) {
  const state = createInitialState();
  state.cwd = cwd;
  return createSessionRuntime({
    sessionId,
    cwd,
    connection,
    state,
    index: { byAcpId: new Map(), order: [] },
    createQuery,
    canUseTool: allow,
    forceCancelGraceMs: 30_000,
  });
}

let failures = 0;
const check = (cond, msg) => {
  console.log(`${cond ? "✓" : "✗"} ${msg}`);
  if (!cond) failures++;
};

async function main() {
  const rt = makeRuntime(randomUUID());
  try {
    log("real prompt through the CLAUDE_ACP_SHIM=on hybrid tap →", outFile);
    const res = await rt.submit("Reply with exactly one word: pong");
    log("turn settled:", JSON.stringify(res));

    // (b) FIDELITY — the tap didn't corrupt the wire / break graceful teardown.
    check(res.stopReason === "end_turn", `FIDELITY: turn completed (stopReason=${res.stopReason})`);
  } catch (e) {
    log("FAIL: turn threw:", e);
    failures++;
  } finally {
    // Teardown ends the query → the tap's EOF linchpin fires + the child self-closes; the
    // JSONL sink's writes are synchronous O_APPEND (already durable on disk for the read below).
    await rt.teardown();
  }

  // (a) WIRING — read the JSONL sink and confirm a below-SDK frame that ALWAYS appears.
  let lines = [];
  try {
    lines = readFileSync(outFile, "utf8").split("\n").filter((l) => l.trim() !== "");
  } catch (e) {
    log("FAIL: could not read capture file:", e);
    failures++;
  }
  const records = lines.map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return undefined;
    }
  });
  check(records.length > 0, `WIRING: sink captured below-SDK frames (${records.length} records)`);

  // The always-present anchors: the SDK's `control_request` handshake (in) OR `system:init`
  // (out). Deliberately NOT `hook_*` (config-dependent). No count assertion (nondeterministic).
  const sawControlRequest = records.some((r) => r && r.frameType === "control_request");
  const sawSystemInit = records.some(
    (r) => r && r.frameType === "system" && r.frameSubtype === "init",
  );
  check(
    sawControlRequest || sawSystemInit,
    `WIRING: below-SDK anchor frame present (control_request=${sawControlRequest}, system:init=${sawSystemInit})`,
  );

  // Cleanup — the capture file may hold content (CAPTURE=frames); it is a temp secret.
  try {
    rmSync(outDir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }

  console.log(failures === 0 ? "\nSHIM-E2E-OK" : `\nSHIM-E2E-FAIL (${failures} check(s))`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
