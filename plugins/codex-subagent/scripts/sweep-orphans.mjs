// scripts/sweep-orphans.mjs — SessionStart: reap orphaned codex app-server children.
//
// The MCP host normally reaps its app-server on disconnect (mcp/_exit-on-disconnect.mjs).
// But if the host is SIGKILL'd (uncatchable), its detached app-server is reparented to
// init (WSL /init) and leaks — no future session reuses it (each session spawns its own).
// This sweep runs at SessionStart, reads the per-session pidfiles the manager wrote
// (${CLAUDE_PLUGIN_DATA}/app-server-<sid>.pid = { hostPid, appServerPid }), and reaps
// orphans: host DEAD + app-server ALIVE + verified-codex → group-kill. A live host = an
// active session → skip (no cross-session friendly-fire). pid-reuse is guarded by a
// /proc cmdline check (kill only a verified codex app-server).
//
// node: zero-dep (runs before deps may be installed). Review P2.
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

const DATA = process.env.CLAUDE_PLUGIN_DATA;
if (!DATA) process.exit(0); // dev / no plugin data — nothing to sweep

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM"; // exists but not signalable by us
  }
}

// Verify a pid is actually a codex app-server (pid-reuse guard). Linux /proc; on a
// platform without /proc we conservatively return false (never kill what we can't
// verify). Match on the EXECUTABLE identity (argv[0] basename === "codex") + an
// "app-server" arg — NOT a loose substring anywhere in the cmdline, so a recycled
// pid whose command merely mentions those words (e.g. `vim codex app-server.md`,
// `node codex-app-server-mock.js`) is never group-killed.
function isCodexAppServer(pid) {
  try {
    const parts = readFileSync(`/proc/${pid}/cmdline`).toString("utf8").split("\0").filter(Boolean);
    return parts.length > 0 && basename(parts[0]) === "codex" && parts.slice(1).includes("app-server");
  } catch {
    return false;
  }
}

function killGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL"); // the app-server is spawned detached → its own group
    return;
  } catch {
    /* not a group leader / already gone — fall back to a direct kill */
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* best-effort */
  }
}

let files = [];
try {
  files = readdirSync(DATA).filter((f) => /^app-server-.*\.pid$/.test(f));
} catch {
  process.exit(0);
}

let reaped = 0;
for (const f of files) {
  const p = join(DATA, f);
  let rec = null;
  try {
    rec = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    rec = null;
  }
  if (!rec || typeof rec.appServerPid !== "number") {
    try { rmSync(p, { force: true }); } catch { /* best-effort */ }
    continue;
  }
  if (alive(rec.hostPid)) continue; // owning MCP host still running → active session, leave it
  // Host is dead. If its app-server is still alive AND verified codex → it's an orphan.
  if (alive(rec.appServerPid) && isCodexAppServer(rec.appServerPid)) {
    killGroup(rec.appServerPid);
    reaped++;
  }
  try { rmSync(p, { force: true }); } catch { /* best-effort — stale either way */ }
}

if (reaped > 0) process.stderr.write(`[codex-subagent] swept ${reaped} orphaned codex app-server(s)\n`);
process.exit(0);
