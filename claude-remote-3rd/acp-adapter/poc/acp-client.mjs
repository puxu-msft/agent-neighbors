#!/usr/bin/env node
// acp-client.mjs — minimal hand-rolled ACP client to drive the stock claude-agent-acp adapter and
// prove the enhancement seams. Hand-rolled JSON-RPC/NDJSON (no dep) so the wire is transparent.
//
// It runs ONE prompt and records THREE views of the same turn:
//   1) ACP view      — the session/update notifications + prompt response the editor would see (lossy)
//   2) raw-via-ACP   — _claude/sdkMessage ext-notifications (emitRawSDKMessages escape hatch)
//   3) raw-under-wire — captured separately by the CLAUDE_CODE_EXECUTABLE proto-sniff shim
//
// Usage: node acp-client.mjs <adapter dist/index.js> <cwd> "<prompt>"

import { spawn } from "node:child_process";

const [adapter, cwd, promptText] = process.argv.slice(2);
const child = spawn("node", [adapter], {
  stdio: ["pipe", "pipe", "inherit"],
  env: {
    ...process.env,
    CLAUDE_CODE_EXECUTABLE: "/home/xp/src/neighbors/claude-remote-3rd/acp-adapter/poc/claude-shim.sh",
    CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: "test-acp-poc",
  },
});

let nextId = 1;
const pending = new Map();
function rpc(method, params) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return new Promise((res, rej) => pending.set(id, { res, rej }));
}

const acpUpdates = []; // (1) session/update variants
const rawSdk = [];     // (2) _claude/sdkMessage
let buf = "";
child.stdout.on("data", (d) => {
  buf += d.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) {
      const p = pending.get(m.id); pending.delete(m.id);
      if (p) (m.error ? p.rej(m.error) : p.res(m.result));
    } else if (m.method === "session/update") {
      acpUpdates.push(m.params?.update?.sessionUpdate ?? m.params?.sessionUpdate ?? "?");
    } else if (m.method === "_claude/sdkMessage") {
      const sdk = m.params?.message ?? m.params;
      rawSdk.push(sdk?.type === "system" ? `system:${sdk.subtype}` : sdk?.type);
    }
    // requests from the agent (e.g. fs/* or session/request_permission) — answer minimally
    if (m.method && m.id !== undefined) {
      let result = {};
      if (m.method === "session/request_permission")
        result = { outcome: { outcome: "selected", optionId: m.params?.options?.[0]?.optionId ?? "allow" } };
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\n");
    }
  }
});

const collected = { cost: null, usageMeta: false, rawCost: null, rawSubtypes: new Set() };

try {
  const init = await rpc("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
  });
  console.error("[init] agent caps:", JSON.stringify(init?.agentCapabilities ?? init)?.slice(0, 300));

  const sess = await rpc("session/new", {
    cwd,
    mcpServers: [],
    _meta: { claudeCode: { emitRawSDKMessages: true } },
  });
  const sessionId = sess.sessionId ?? sess.session_id ?? sess.id;
  console.error("[session/new] id:", sessionId);

  const resp = await rpc("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: promptText }],
  });
  console.error("\n=== (1) ACP view ===");
  console.error("session/update variants:", acpUpdates.join(", "));
  console.error("prompt response:", JSON.stringify(resp));
  console.error("\n=== (2) raw-via-ACP (_claude/sdkMessage) ===");
  console.error("count:", rawSdk.length, " types:", [...new Set(rawSdk)].join(", "));
} catch (e) {
  console.error("ERROR:", e);
} finally {
  child.stdin.end();
  setTimeout(() => child.kill("SIGTERM"), 500);
}
