// A0 — PoC GATE: prove the raw `claude` stream-json permission control wire.
//
// Spawns a REAL `claude` in stream-json mode with a candidate permission flag, sends a turn that
// forces a tool use, and proves that a hand-written `control_response` to the `control_request
// {can_use_tool}` unblocks the turn (a `result` follows). The captured request is saved as the
// deterministic oracle fixture for A1/A2.
//
//   ⚠️  Runs a REAL inference turn (your own model channel, ~cents) and may leave a ~/.claude
//   transcript. GATED: only runs when RC_E2E_BILL=1.
//
// Run:  RC_E2E_BILL=1 bun scenarios/control-wire-gate.mjs
//
// Exit 0 = a probe produced `can_use_tool` AND a control_response resumed the turn (writes the
// proven argv + fixture). Exit 1 = no probe produced `can_use_tool` (STOP — Workstream A blocked).

import { writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { findControlRequests, controlResponse, userTurn } from "../../ccr-ingress/src/protocol.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "..", "test", "fixtures", "captured-can-use-tool.json");
const CLAUDE = process.env.RC_CLAUDE || process.env.CLAUDE_BIN || "claude";
const BASE_ARGV = [CLAUDE, "--print", "--verbose", "--output-format", "stream-json", "--input-format", "stream-json"];

// A prompt that deterministically forces a tool use needing approval (Write to an out-of-cwd path).
const TOOL_PROMPT =
  "Use the Write tool to create the file /tmp/acp-a0-gate/probe.txt with exactly the content GATEOK. " +
  "Then reply with the single word DONE. Do not explain.";

// Candidate enabling flags, tried in order. Probe 1 is what the Agent SDK uses (verified in sdk.mjs:
// it pushes ["--permission-prompt-tool","stdio"] when a canUseTool callback is provided).
const PROBES = [
  { name: "permission-prompt-tool=stdio, no initialize", extra: ["--permission-prompt-tool", "stdio"], initialize: false },
  { name: "permission-prompt-tool=stdio + initialize", extra: ["--permission-prompt-tool", "stdio"], initialize: true },
];

const TIMEOUT_MS = 120_000;

async function runProbe(probe) {
  const argv = [...BASE_ARGV, ...probe.extra];
  console.log(`\n── probe: ${probe.name}\n   argv: ${JSON.stringify(argv)}`);
  const child = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { ...process.env } });

  const enc = new TextEncoder();
  const write = async (obj) => {
    child.stdin.write(enc.encode(JSON.stringify(obj) + "\n"));
    await child.stdin.flush();
  };

  if (probe.initialize) {
    // Minimal initialize handshake (no hooks) — tests whether the control channel is gated on it.
    await write({ type: "control_request", request_id: "init-0", request: { subtype: "initialize", hooks: {} } });
  }
  await write(userTurn(TOOL_PROMPT));

  let captured = null;
  let resumed = false;
  let answered = false;
  const reader = child.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";

  const deadline = setTimeout(() => { try { child.kill(); } catch {} }, TIMEOUT_MS);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let parsed;
        try { parsed = JSON.parse(line); } catch { continue; }

        const reqs = findControlRequests(parsed).filter((r) => r.request?.subtype === "can_use_tool");
        for (const r of reqs) {
          if (!captured) { captured = r; console.log("   ✓ captured control_request{can_use_tool}:\n", JSON.stringify(r, null, 2)); }
          // Answer allow, echoing the tool's own input back as updatedInput (mirrors tool-mitm.mjs).
          await write(controlResponse(r.request_id, { behavior: "allow", updatedInput: r.request.input }));
          answered = true;
        }
        if (parsed.type === "result") { resumed = true; console.log(`   ✓ result followed: subtype=${parsed.subtype} is_error=${parsed.is_error}`); }
      }
    }
  } finally {
    clearTimeout(deadline);
    reader.releaseLock();
    try { child.kill(); } catch {}
    await child.exited;
  }

  return { captured, resumed: resumed && answered, argv };
}

async function main() {
  for (const probe of PROBES) {
    let r;
    try { r = await runProbe(probe); } catch (e) { console.error(`   ✗ probe error: ${e}`); continue; }
    if (r.captured && r.resumed) {
      mkdirSync(dirname(FIXTURE), { recursive: true });
      writeFileSync(FIXTURE, JSON.stringify(r.captured, null, 2) + "\n");
      console.log(`\n✅ A0 GATE PASSED via "${probe.name}"`);
      console.log(`   enabling argv: ${JSON.stringify(r.argv)}`);
      console.log(`   fixture written: ${FIXTURE}`);
      process.exit(0);
    }
    if (r.captured && !r.resumed) {
      console.error(`   ⚠ captured can_use_tool but the control_response did NOT resume the turn — response shape may need toolUseID.`);
    }
  }
  console.error("\n❌ A0 GATE FAILED — no probe produced a resumable can_use_tool. Workstream A is blocked; escalate.");
  process.exit(1);
}

if (process.env.RC_E2E_BILL === "1") {
  main();
} else {
  console.log("A0 control-wire gate (skipped).");
  console.log("Spawns a REAL `claude` turn (your model channel, ~cents) to prove the permission control wire.");
  console.log("Re-run with:  RC_E2E_BILL=1 bun scenarios/control-wire-gate.mjs");
  process.exit(0);
}
