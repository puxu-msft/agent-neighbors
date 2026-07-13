/**
 * probe-push-emit — billed real-machine validation of the P-D push emit path against the
 * ACTUAL stdio MCP server + REAL codex (not the $0 fake-transport oracle, not the manager
 * shortcut e2e-mcp-faces uses). Drives `plugins/codex-subagent/mcp/codex-server.mjs` over
 * raw stdio JSON-RPC, runs one tiny real turn, and asserts the server emits exactly one
 * real `notifications/claude/channel` wake-nudge (nudge-only, no codex body) on turn-complete.
 * The ONLY part this does NOT cover is CC's client-side rendering/routing (needs the plugin
 * installed + `--dangerously-load-development-channels server:codex`). GATED on
 * CODEX_BROKER_E2E_BILL=1. 2026-07-10 real-machine PASS captured:
 *   <codex handle="codex_1"><completion delivery="nudge">…ll_poll…</completion></codex>
 *
 * Run (billed): CODEX_BROKER_E2E_BILL=1 bun scenarios/probe-push-emit.mjs
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import process from "node:process";

if (process.env.CODEX_BROKER_E2E_BILL !== "1") {
  console.log("probe-push-emit: SKIPPED (billed). Set CODEX_BROKER_E2E_BILL=1 to run a real Codex turn (~$0.1).");
  process.exit(0);
}

// repo root = <root>/claude-remote-3rd/codex-broker/scenarios/ -> up 3
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SERVER = join(REPO_ROOT, "plugins/codex-subagent/mcp/codex-server.mjs");

const server = spawn("node", [SERVER], {
  cwd: REPO_ROOT,
  env: { ...process.env, CODEX_MCP_CWD: REPO_ROOT },
  stdio: ["pipe", "pipe", "pipe"]
});

let buf = "";
const frames = [];
const nudges = [];
server.stdout.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    frames.push(msg);
    if (msg.method === "notifications/claude/channel") {
      nudges.push(msg);
      console.log("★ NUDGE FRAME:", JSON.stringify(msg.params));
    }
  }
});
server.stderr.on("data", (d) => process.stderr.write("[server stderr] " + d));

const send = (obj) => server.stdin.write(JSON.stringify(obj) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (pred, timeoutMs) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (pred()) return true; await sleep(200); }
  return false;
};
const resultFor = (id) => frames.find((f) => f.id === id && f.result);
const toolText = (id) => { const r = resultFor(id); return r?.result?.content?.map((c) => c.text).join("\n") ?? null; };

let idc = 0;
const call = (name, args) => { const id = ++idc; send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }); return id; };

async function run() {
  send({ jsonrpc: "2.0", id: ++idc, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "probe", version: "0" } } });
  await waitFor(() => resultFor(1), 8000);
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  await sleep(300);

  const startId = call("ll_open", {});
  await waitFor(() => resultFor(startId), 40000);
  const startText = toolText(startId) ?? "";
  const handle = (startText.match(/handle\s+([A-Za-z0-9_]+)/) || [])[1] || "codex_1";
  console.log("ll_open:", startText.slice(0, 120), "| handle:", handle);

  const modeId = call("ll_recv_mode", { handle, mode: "push", push_body: false });
  await waitFor(() => resultFor(modeId), 10000);

  const sendId = call("ll_send", { handle, text: "Reply with exactly: OK" });
  await waitFor(() => resultFor(sendId), 30000);

  let completed = false;
  for (let k = 0; k < 60 && !completed; k++) {
    const pId = call("ll_poll", { handle });
    await waitFor(() => resultFor(pId), 10000);
    const txt = toolText(pId) ?? "";
    if (/<completion\b/i.test(txt)) completed = true;
    await sleep(600);
  }
  console.log("turn completed:", completed);
  await sleep(500);

  const stopId = call("ll_stop", { handle });
  await waitFor(() => resultFor(stopId), 10000);

  const pass = nudges.length === 1 && /<completion\b[^>]*delivery="nudge"/.test(nudges[0]?.params?.content ?? "") && !/OK/.test(nudges[0]?.params?.content ?? "");
  console.log("\n=== RESULT ===");
  console.log("nudge frames:", nudges.length, "| capability was advertised at initialize (see server initialize result)");
  console.log("PROBE:", pass ? "PASS (real server emitted exactly one nudge-only claude/channel frame on turn-complete)" : `FAIL (nudges=${nudges.length})`);
  server.stdin.end();
  server.kill("SIGTERM");
  setTimeout(() => process.exit(pass ? 0 : 1), 1000);
}
run().catch((e) => { console.error("probe crashed:", e); server.kill("SIGKILL"); process.exit(1); });
