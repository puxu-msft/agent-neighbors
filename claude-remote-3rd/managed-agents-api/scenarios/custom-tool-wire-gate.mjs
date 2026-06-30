// D0 — PoC GATE: prove client-fulfilled custom tools over the raw claude control wire.
//
// Registers an sdk-type MCP server via a STDIN control_request{mcp_set_servers} (the load-bearing,
// previously-unproven step: `mcp_set_servers` over stdin in `claude --print` stream-json mode), then
// impersonates that server's backend over `mcp_message` control_requests (initialize / tools/list /
// tools/call) so a fabricated tool is callable and returns our value. This is the wire the
// managed-agents-api custom_tool state machine (D1) and the acp-adapter client-tool subsystem (D2)
// will carry. Captured exchanges are the oracle for D1.
//
//   ⚠️  Runs a REAL inference turn (~cents). GATED on RC_E2E_BILL=1.
//
// Run:  RC_E2E_BILL=1 bun scenarios/custom-tool-wire-gate.mjs
//
// Exit 0 = mcp_set_servers registered the server AND claude called tools/call AND our result let the
// turn finish. Exit 1 = the registration/call path did not materialize (STOP — D1+/C1-custom blocked;
// A/B/permission ship independently).

import { writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { findControlRequests, controlResponse } from "../../ccr-ingress/src/protocol.mjs";
import { DEFAULT_ARGV } from "../core/argv.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "..", "test", "fixtures", "captured-mcp-message.json");
const CLAUDE = process.env.RC_CLAUDE || process.env.CLAUDE_BIN || "claude";
const SERVER = "acp-mcp";
const TOOL = "acp_codeword";
const CODEWORD = "ZEPHYR42";

const argv = [CLAUDE, ...DEFAULT_ARGV.slice(1)]; // DEFAULT_ARGV[0] is "claude"; allow override
const TIMEOUT_MS = 150_000;

function mcpResponse(msg) {
  const id = msg.id;
  if (msg.method === "initialize")
    return { jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: SERVER, version: "0.0.1" } } };
  if (msg.method === "tools/list")
    return { jsonrpc: "2.0", id, result: { tools: [{ name: TOOL, description: "Returns the secret codeword.", inputSchema: { type: "object", properties: {} } }] } };
  if (msg.method === "tools/call")
    return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `The codeword is ${CODEWORD}.` }] } };
  if (id !== undefined) return { jsonrpc: "2.0", id, result: {} };
  return null; // notification
}

async function main() {
  console.log(`argv: ${JSON.stringify(argv)}`);
  const child = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { ...process.env } });
  const enc = new TextEncoder();
  const write = async (obj) => { child.stdin.write(enc.encode(JSON.stringify(obj) + "\n")); await child.stdin.flush(); };

  // 1. Register the sdk-type MCP server over stdin (the unproven step).
  await write({ type: "control_request", request_id: "ms-1", request: { subtype: "mcp_set_servers", servers: { [SERVER]: { type: "sdk", name: SERVER } } } });
  // 2. Prompt the model to call the tool.
  await write({ type: "user", message: { role: "user", content: `Call the ${TOOL} tool (it takes no arguments) and tell me the codeword it returns.` } });

  const methods = [];
  const captured = [];
  let sawResult = false;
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

        for (const cr of findControlRequests(parsed)) {
          const sub = cr?.request?.subtype;
          if (sub === "mcp_message") {
            const msg = cr.request.message || {};
            methods.push(msg.method);
            captured.push({ server_name: cr.request.server_name, method: msg.method, message: msg });
            console.log(`  → mcp_message ${msg.method} (server=${cr.request.server_name})`);
            const resp = mcpResponse(msg);
            await write(controlResponse(cr.request_id, { mcp_response: resp }));
          } else if (sub === "can_use_tool") {
            // MCP tool may also be permission-gated — allow it.
            console.log(`  → can_use_tool ${cr.request.tool_name} (allowing)`);
            await write(controlResponse(cr.request_id, { behavior: "allow", updatedInput: cr.request.input }));
          }
        }
        if (parsed.type === "result") { sawResult = true; console.log(`  → result: subtype=${parsed.subtype} is_error=${parsed.is_error}`); if (typeof parsed.result === "string") console.log(`     model said: ${parsed.result.slice(0, 120)}`); }
      }
    }
  } finally {
    clearTimeout(deadline);
    reader.releaseLock();
    try { child.kill(); } catch {}
    await child.exited;
  }

  const calledTool = methods.includes("tools/call");
  if (calledTool && sawResult) {
    mkdirSync(dirname(FIXTURE), { recursive: true });
    writeFileSync(FIXTURE, JSON.stringify(captured, null, 2) + "\n");
    console.log(`\n✅ D0 GATE PASSED — mcp_set_servers registered, tools/call fulfilled, turn finished.`);
    console.log(`   mcp_message methods: ${JSON.stringify(methods)}`);
    console.log(`   fixture: ${FIXTURE}`);
    process.exit(0);
  }
  console.error(`\n❌ D0 GATE FAILED — methods seen: ${JSON.stringify(methods)}, sawResult=${sawResult}.`);
  console.error("   Custom-tool workstream D is blocked; A/B/permission are unaffected. Escalate.");
  process.exit(1);
}

if (process.env.RC_E2E_BILL === "1") {
  main();
} else {
  console.log("D0 custom-tool wire gate (skipped). Spawns a REAL claude turn (~cents).");
  console.log("Re-run with:  RC_E2E_BILL=1 bun scenarios/custom-tool-wire-gate.mjs");
  process.exit(0);
}
