/**
 * test-selfcheck — the plugin's $0 guard. Two tiers:
 *   1. drift-guard: each vendored file (banner stripped) byte-equals the
 *      codex-broker source (the source of truth). Catches "edited codex-broker
 *      without re-running scripts/sync-core.mjs". SKIPS when codex-broker is
 *      absent (a marketplace-installed copy has no source to diff against).
 *   2. boot smoke: the impl registers the final 17-tool surface, the zod
 *      schema mapping works, and the async reaper tears down before exit.
 *
 * CRITICAL: import `z` from ./mcp/_deps.mjs (the SAME zod instance the impl builds
 * its schemas with) — NOT bare "zod". _deps resolves zod's `require` condition
 * (index.cjs) while a bare import gets the ESM build (index.js); two ZodType class
 * identities would make z.object()'s cross-instance brand checks misbehave.
 *
 * Run: bun test-selfcheck.mjs
 */
import { readFileSync, mkdtempSync, writeFileSync, existsSync, rmSync, cpSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { VENDORED, SRC, PLUGIN_ROOT, stripBanner } from "./scripts/sync-core.mjs";
import { buildServer, paramsToZodShape } from "./mcp/codex-server.impl.mjs";
import { z } from "./mcp/_deps.mjs";
import { exitOnDisconnect } from "./mcp/_exit-on-disconnect.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

// ---- Tier 1: drift-guard (vendored ≡ codex-broker source) ------------------

console.log("Tier 1 — drift-guard (vendored copy ≡ codex-broker source)");
let srcPresent = true;
try {
  readFileSync(join(SRC, VENDORED[0]));
} catch {
  srcPresent = false;
}
if (!srcPresent) {
  console.log("  SKIPPED (codex-broker source absent — a marketplace-installed copy; nothing to diff)");
} else {
  for (const rel of VENDORED) {
    const source = readFileSync(join(SRC, rel)); // Buffer, byte-exact
    const vendored = readFileSync(join(PLUGIN_ROOT, rel)); // Buffer
    const firstLine = vendored.subarray(0, vendored.indexOf(0x0a)).toString("utf8");
    check(`${rel}: provenance banner present`, firstLine.includes("==END=="));
    check(`${rel}: vendored ≡ source (byte-exact)`, stripBanner(vendored).equals(source));
  }
}

// C1=D1-A semantic drift guard for plugin-owned live documentation.
// This intentionally checks nearby semantic anchors rather than byte-pinning mutable prose.
const semanticWindow = (text) => String(text).split(/\n\s*\n|\n(?=#{1,6}\s)/).some((part) => {
  const normalized = part.toLowerCase();
  return /pull/.test(normalized) && /subagent|子代理/.test(normalized) && /top[- ]level|顶层|routing wall|routing-wall|路由墙/.test(normalized);
});
for (const [label, rel] of [
  ["plugin README", "README.md"],
  ["codex-driver instructions", join("agents", "codex-driver.md")],
  ["driving-codex-subagent skill", join("skills", "driving-codex-subagent", "SKILL.md")]
]) {
  check(`${label} preserves subagent pure-pull + top-level channel routing-wall semantics`, semanticWindow(readFileSync(join(PLUGIN_ROOT, rel), "utf8")));
}

// ---- Tier 2: boot smoke (registration + zod mapping + async reaper) --------

console.log("\nTier 2 — boot smoke (final 17-tool registration, zod schema, teardown-before-exit)");
const { server, toolNames } = buildServer({ teardown: async () => {} });
check("buildServer constructs a server", !!server && typeof server === "object");
check(
  "registers exactly the final 17 tools",
  toolNames.slice().sort().join(",") === "ll_answer,ll_await,ll_interrupt,ll_list,ll_open,ll_poll,ll_recv_mode,ll_resume,ll_send,ll_status,ll_stop,poll,recv,resume,send,spawn,stop"
);

const sendShape = z.object(paramsToZodShape({ handle: { type: "string", required: true }, text: { type: "string", required: true } }));
check("required fields reject a missing value", sendShape.safeParse({ handle: "h" }).success === false);
check("all-required-present parses", sendShape.safeParse({ handle: "h", text: "hi" }).success === true);

const startShape = z.object(paramsToZodShape({ cwd: { type: "string" }, thread_options: { type: "object" }, keep_alive: { type: "boolean" } }));
check("optional fields parse when omitted", startShape.safeParse({}).success === true);
check("object param accepts an object", startShape.safeParse({ thread_options: { model: "x" } }).success === true);
check("boolean param accepts a boolean", startShape.safeParse({ keep_alive: true }).success === true);
check("boolean param rejects a non-boolean", startShape.safeParse({ keep_alive: "yes" }).success === false);

const answerShape = z.object(paramsToZodShape({ decision: { type: "string", required: true, enum: ["approve", "decline"] } }));
check("enum param accepts a valid value", answerShape.safeParse({ decision: "approve" }).success === true);
check("enum param rejects an invalid value", answerShape.safeParse({ decision: "maybe" }).success === false);

const order = [];
const realExit = process.exit;
process.exit = (code) => { order.push(`exit:${code ?? 0}`); };
try {
  const manager = { teardown: async () => { await Promise.resolve(); order.push("teardown"); } };
  const transport = { onclose: null };
  exitOnDisconnect(transport, manager);
  transport.onclose();
  await new Promise((r) => setTimeout(r, 10));
  check("teardown runs before exit (app-server child reaped before quit)", order.join(",") === "teardown,exit:0");
} finally {
  process.exit = realExit;
}

// ---- Tier 3: orphan sweep (P2) --------------------------------------------

console.log("\nTier 3 — orphan sweep (scripts/sweep-orphans.mjs)");
const aliveP = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const DEAD_PID = 2147483646; // above pid_max — reliably absent
if (!existsSync("/proc")) {
  console.log("  SKIPPED (no /proc — the sweep's verify step is Linux-only)");
} else {
  const data = mkdtempSync(join(tmpdir(), "codex-sweep-"));
  // orphan: a live process whose /proc cmdline identifies as a codex app-server
  // (argv[0] basename "codex" + an "app-server" arg), owned by a DEAD host.
  const orphan = spawn("sh", ["-c", "exec -a codex node -e 'setInterval(()=>{},1e9)' app-server"], { stdio: "ignore", detached: true });
  const activeStub = spawn("sleep", ["300"], { stdio: "ignore" }); // an active session's app-server
  await new Promise((r) => setTimeout(r, 250));
  writeFileSync(join(data, "app-server-orphan.pid"), JSON.stringify({ hostPid: DEAD_PID, appServerPid: orphan.pid }));
  writeFileSync(join(data, "app-server-active.pid"), JSON.stringify({ hostPid: process.pid, appServerPid: activeStub.pid }));
  writeFileSync(join(data, "app-server-stale.pid"), JSON.stringify({ hostPid: DEAD_PID, appServerPid: DEAD_PID - 1 }));

  spawnSync(process.execPath, [join(PLUGIN_ROOT, "scripts", "sweep-orphans.mjs")], { env: { ...process.env, CLAUDE_PLUGIN_DATA: data }, encoding: "utf8" });
  await new Promise((r) => setTimeout(r, 250));

  check("orphan (dead host + live codex app-server) was reaped", !aliveP(orphan.pid));
  check("orphan pidfile removed", !existsSync(join(data, "app-server-orphan.pid")));
  check("active session (live host) NOT swept — pidfile survives", existsSync(join(data, "app-server-active.pid")));
  check("active session's app-server left alive", aliveP(activeStub.pid));
  check("stale pidfile (dead app-server) removed", !existsSync(join(data, "app-server-stale.pid")));

  try { process.kill(activeStub.pid, "SIGKILL"); } catch { /* cleanup */ }
  try { if (aliveP(orphan.pid)) process.kill(orphan.pid, "SIGKILL"); } catch { /* cleanup */ }
  rmSync(data, { recursive: true, force: true });
}

// ---- Tier 4: plugin metadata + production config ---------------------------
// The .mcp.json injects ${user_config.MAX_HANDLES} as CODEX_MAX_HANDLES, which OVERRIDES the
// code constant — so plugin.json.userConfig.MAX_HANDLES.default is the production source of truth.
// PUSH_NUDGES became dead once ll_open/ll_resume always initialized in pull and ll_recv_mode
// became the sole runtime owner of receive mode; guard against reintroducing that inert knob.
console.log("\nTier 4 — plugin metadata + production config");
{
  const pj = JSON.parse(readFileSync(join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"), "utf8"));
  const mcp = JSON.parse(readFileSync(join(PLUGIN_ROOT, ".mcp.json"), "utf8"));
  check("plugin.json describes the final 17-tool high/low surface", pj.description.includes("17") && pj.description.includes("ll_open") && !pj.description.includes("ll_start"));
  check("plugin.json userConfig.MAX_HANDLES.default === 1024 (production source of truth)", pj.userConfig?.MAX_HANDLES?.default === 1024);
  check("plugin.json does not expose dead PUSH_NUDGES config", !("PUSH_NUDGES" in (pj.userConfig ?? {})));
  check(".mcp.json does not inject dead CODEX_PUSH_NUDGES env", !("CODEX_PUSH_NUDGES" in (mcp.mcpServers?.codex?.env ?? {})));
  const vendoredManager = readFileSync(join(PLUGIN_ROOT, "mcp", "manager.mjs"), "utf8");
  if (srcPresent) {
    const brokerManager = readFileSync(join(SRC, "mcp", "manager.mjs"), "utf8");
    check("broker manager has no dead PUSH_NUDGES reader/default", !/CODEX_PUSH_NUDGES|pushNudges/.test(brokerManager));
    check("broker manager reads and injects the orphan-gate timeout", /CODEX_GATE_TIMEOUT_MS/.test(brokerManager) && /sessionDefaults:\s*\{\s*gateTimeoutMs: this\.gateTimeoutMs\s*\}/.test(brokerManager));
  }
  check("vendored manager has no dead PUSH_NUDGES reader/default", !/CODEX_PUSH_NUDGES|pushNudges/.test(vendoredManager));
  check("plugin.json exposes GATE_TIMEOUT_MS with the 30-minute orphan/unmanaged backstop default", pj.userConfig?.GATE_TIMEOUT_MS?.default === 1800000);
  check(".mcp.json injects CODEX_GATE_TIMEOUT_MS from userConfig", mcp.mcpServers?.codex?.env?.CODEX_GATE_TIMEOUT_MS === "${user_config.GATE_TIMEOUT_MS}");
  check("vendored manager reads and injects the orphan-gate timeout", /CODEX_GATE_TIMEOUT_MS/.test(vendoredManager) && /sessionDefaults:\s*\{\s*gateTimeoutMs: this\.gateTimeoutMs\s*\}/.test(vendoredManager));
}

// A marketplace install contains only the plugin directory. Exercise that layout in a
// temporary copy so every source-reader guard above must tolerate an absent broker SRC.
// The child marker prevents the copied selfcheck from recursively copying itself.
if (process.env.CODEX_SELFCHECK_INSTALLED_COPY !== "1") {
  const installedRoot = mkdtempSync(join(tmpdir(), "codex-plugin-installed-"));
  try {
    cpSync(PLUGIN_ROOT, installedRoot, { recursive: true });
    const installed = spawnSync(process.execPath, [join(installedRoot, "test-selfcheck.mjs")], {
      env: { ...process.env, CLAUDE_PLUGIN_DATA: "", CODEX_SELFCHECK_INSTALLED_COPY: "1" },
      encoding: "utf8"
    });
    check(
      "marketplace-installed copy selfcheck passes without codex-broker source",
      installed.status === 0 && installed.stdout.includes("codex-broker source absent")
    );
  } finally {
    rmSync(installedRoot, { recursive: true, force: true });
  }
}

console.log(failures === 0 ? "\nSELF-CONSISTENCY: PASS (plugin drift-guard + boot smoke)" : `\nFAIL: ${failures} check(s)`);
process.exit(failures === 0 ? 0 : 1);