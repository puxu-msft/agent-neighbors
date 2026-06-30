// scenarios/ma-e2e.mjs — Form C, the 3-deep local stack, end to end:
//
//   editor (TestAcpClient) --ACP/stdio--> acp-adapter (MANAGED-AGENTS backend)
//     --/v1/sessions + SSE--> managed-agents-api --stream-json + control--> claude
//
// Drives a TOOL-USING turn so the full permission round-trip is exercised across every seam — the
// integration the deferred Form C plan could never cover (and the test that would have caught the
// managed-agents-api permission gap). Deterministic by default (fake-claude-tool); `--live` (or
// RC_E2E_BILL=1) swaps in the real `claude` for a true real-inference run.
//
// Run:  bun scenarios/ma-e2e.mjs            (deterministic, no cost)
//       RC_E2E_BILL=1 bun scenarios/ma-e2e.mjs --live   (real claude, ~cents)

import { fileURLToPath } from "node:url";
import { buildServer } from "../../managed-agents-api/routes/server.ts";
import { DEFAULT_ARGV } from "../../managed-agents-api/core/argv.ts";
import { TestAcpClient } from "../test/acp-client.ts";

const LIVE = process.argv.includes("--live") || process.env.RC_E2E_BILL === "1";
const fakeTool = fileURLToPath(new URL("../../managed-agents-api/test/fixtures/fake-claude-tool.mjs", import.meta.url));
const claudeArgv = LIVE ? DEFAULT_ARGV : ["node", fakeTool];

const app = buildServer({ claudeArgv, salt: "mae2e" });
const server = Bun.serve({ port: 0, fetch: app.fetch });
const base = `http://localhost:${server.port}`;

const AGENT_ENTRY = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const client = new TestAcpClient({
  command: process.execPath,
  args: [AGENT_ENTRY],
  env: { CLAUDE_ACP_BACKEND: "managed-agents", CLAUDE_ACP_MA_BASE_URL: base, CLAUDE_ACP_API_KEY: "sk-e2e" },
  // Approve the tool (the "Allow" / allow_once option).
  onPermission: () => ({ outcome: "selected", optionId: "allow" }),
});
client.start();

let failures = 0;
const check = (cond, msg) => { console.log(`${cond ? "✓" : "✗"} ${msg}`); if (!cond) failures++; };

try {
  const init = await client.initialize();
  check(init.protocolVersion === 1, "ACP initialize handshake");

  const { sessionId } = await client.newSession({ cwd: process.cwd() });
  check(typeof sessionId === "string", "newSession over the managed-agents backend");

  const promptText = LIVE
    ? "Use the Write tool to create /tmp/ma-e2e-live.txt with content OK, then reply DONE."
    : "USE_TOOL";
  const res = await client.prompt({ sessionId, prompt: [{ type: "text", text: promptText }] });
  check(res.stopReason === "end_turn", `prompt resolved (stopReason=${res.stopReason})`);

  const permReqs = client.agentRequests.filter((r) => r.method === "session/request_permission");
  check(permReqs.length === 1, `exactly one session/request_permission (got ${permReqs.length})`);

  const kinds = client.updates.map((u) => u.sessionUpdate);
  check(kinds.includes("tool_call"), "a tool_call update surfaced to the editor");
  check(client.malformedStdoutLines.length === 0, `no stdout pollution (${client.malformedStdoutLines.length} bad lines)`);
} catch (e) {
  console.error("scenario error:", e);
  failures++;
} finally {
  await client.close();
  server.stop(true);
}

console.log(failures === 0 ? "\nMA-E2E-OK" : `\nMA-E2E-FAIL (${failures} check(s))`);
process.exit(failures === 0 ? 0 : 1);
