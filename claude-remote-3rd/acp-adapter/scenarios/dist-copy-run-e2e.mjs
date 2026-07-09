// scenarios/dist-copy-run-e2e.mjs — the REAL-claude proof that copy-and-run actually works.
//
//   build → copy dist/claude-acp.js to a bare /tmp dir (NO node_modules, outside the repo)
//     → editor (TestAcpClient) --ACP/stdio--> the COPIED bundle --Agent SDK--> real claude
//
// This is the end-to-end the deterministic test/dist-smoke.test.ts cannot cover: dist-smoke
// proves the CLAUDE_CODE_EXECUTABLE override wiring with a stub (no real inference); THIS gate
// proves a copied bundle, run from /tmp with NO env var, resolves the real `claude` on its own
// (under bun: via bun's global install cache / auto-install) and drives a full turn to end_turn.
// It is the runtime confirmation of the corrected premise (see docs/plan/2026-07-08-…): the bundle
// is NOT stranded without CLAUDE_CODE_EXECUTABLE.
//
// Billed (spends a few cents on real inference) + NOT CI. Run:
//   ISO=/tmp/dist-e2e-cfg; mkdir -p "$ISO"; cp ~/.claude/.credentials.json "$ISO/"
//   CLAUDE_CONFIG_DIR="$ISO" RC_E2E_BILL=1 timeout 240 bun scenarios/dist-copy-run-e2e.mjs
//   rm -rf "$ISO"

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TestAcpClient } from "../test/acp-client.ts";

const BILL = process.env.RC_E2E_BILL === "1";
if (!BILL) {
  console.log("dist-copy-run-e2e: SKIPPED — real-claude billed gate. Set RC_E2E_BILL=1 to run.");
  process.exit(0);
}

const ROOT = fileURLToPath(new URL("..", import.meta.url)); // acp-adapter/

// 1. Build the real artifact (self-contained gate — don't assume a prior build).
console.log("building dist/…");
const b = spawnSync("bun", ["run", "build"], { cwd: ROOT, encoding: "utf8" });
if (b.status !== 0) {
  console.error("bun run build failed:\n" + b.stderr + b.stdout);
  process.exit(1);
}

// 2. Copy JUST the bundle to a bare temp dir OUTSIDE the repo tree — the actual copy-and-run
//    scenario (no node_modules to walk into; import.meta.url lives under /tmp).
const clean = fs.mkdtempSync(path.join(os.tmpdir(), "dist-copy-run-"));
const copied = path.join(clean, "claude-acp.js");
fs.copyFileSync(path.join(ROOT, "dist/claude-acp.js"), copied);
console.log(`running the copied bundle from ${copied} (no CLAUDE_CODE_EXECUTABLE)…`);

let failures = 0;
const check = (cond, msg) => {
  console.log(`${cond ? "✓" : "✗"} ${msg}`);
  if (!cond) failures++;
};

const client = new TestAcpClient({
  command: process.execPath, // bun (ship runtime); the copied bundle is --target=bun
  args: [copied],
  cwd: clean, // run entirely outside the repo tree
  // Deliberately NO CLAUDE_CODE_EXECUTABLE: the point is that bun resolves claude on its own.
  env: { CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: "test-dist-copy-run-e2e" },
});
client.start();

try {
  const init = await client.initialize();
  check(init.protocolVersion === 1, "ACP initialize handshake (copied bundle boots)");

  const { sessionId } = await client.newSession({ cwd: clean });
  check(typeof sessionId === "string", "newSession from the copied bundle");

  // A trivial no-tool text turn — the cheapest real turn that still spawns claude and streams
  // a real assistant reply. Reaching end_turn here means the SDK resolved and drove the real
  // native claude from /tmp with no env var — the headline proof.
  const res = await client.prompt({
    sessionId,
    prompt: [{ type: "text", text: "Reply with exactly the single word READY and nothing else." }],
  });
  check(res.stopReason === "end_turn", `real turn resolved (stopReason=${res.stopReason})`);

  const gotAssistantText = client.updates.some((u) => u.sessionUpdate === "agent_message_chunk");
  check(gotAssistantText, "a real assistant message streamed back (agent_message_chunk)");
  check(
    client.malformedStdoutLines.length === 0,
    `no stdout pollution (${client.malformedStdoutLines.length} bad lines)`,
  );

  // Soft (best-effort): the model actually said READY. Split from the hard wiring assertions
  // above so a model wording drift can't fail the gate's core claim.
  const saidReady = JSON.stringify(client.updates).includes("READY");
  console.log(`${saidReady ? "✓" : "·"} (soft) assistant text contains READY`);
} catch (e) {
  console.error("scenario error:", e);
  failures++;
} finally {
  await client.close();
  fs.rmSync(clean, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nDIST-COPY-RUN-E2E-OK" : `\nDIST-COPY-RUN-E2E-FAIL (${failures} check(s))`);
process.exit(failures === 0 ? 0 : 1);
