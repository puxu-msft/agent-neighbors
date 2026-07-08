/**
 * Form-B test double for the real `claude` CLI (Phase 3.0, plan-review T1).
 *
 * This is the INDEPENDENT ORACLE that Phases 3 (standalone bin) and 4 (hybrid
 * spawn-hook) lean on to prove graceful-teardown vs orphan behavior. Its whole
 * reason to exist is TWO mutually-exclusive, observable markers written to
 * `FAKE_CLAUDE_MARKER`:
 *
 *   - stdin `'end'` (EOF)         → marker `graceful`, `process.exit(0)`
 *   - SIGTERM / SIGINT (a kill,   → marker `killed`,   `process.exit(1)`
 *     incl. the SDK's forwarded signal via `opts.signal`)
 *
 * If a kill could ever leave a `graceful` marker, every downstream teardown
 * oracle would silently lie — so the marker is written ONLY inside the two
 * specific handlers below (never from a generic/unconditional exit hook), and a
 * one-shot latch makes the first path win exclusively.
 *
 * On start it also records, for later assertions:
 *   - `process.env` as JSON        → `FAKE_CLAUDE_ENVDUMP` (§9.4 child-env checks)
 *   - `process.pid`                → `FAKE_CLAUDE_PIDFILE` (OS `kill(pid,0)` probes)
 *
 * Replay: it reads the stream-json out-frames from `FAKE_CLAUDE_FIXTURE`
 * (default: the real recorded `test/fixtures/simple-turn.wire.out.jsonl`) and
 * writes those exact bytes to stdout, so a tap sees real claude→SDK frames.
 *
 * Runtime-agnostic (node + bun); tests spawn it via `process.execPath`, never a
 * literal "node" (§11).
 */
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

const marker = process.env.FAKE_CLAUDE_MARKER;
const envdump = process.env.FAKE_CLAUDE_ENVDUMP;
const pidfile = process.env.FAKE_CLAUDE_PIDFILE;
const fixture =
  process.env.FAKE_CLAUDE_FIXTURE ||
  fileURLToPath(new URL("../fixtures/simple-turn.wire.out.jsonl", import.meta.url));

// --- start-up records (written synchronously so a fast kill can't race them) ---
if (envdump) fs.writeFileSync(envdump, JSON.stringify(process.env), { mode: 0o600 });

// --- OPTIONAL stderr flood (regression fixture for the hybrid stderr-deadlock bug) ---
// If FAKE_CLAUDE_STDERR_BYTES>0, blast that many bytes to fd 2 BEFORE the stdout replay.
// A `pipe`d stderr with NO reader (the pre-fix hybrid) blocks `writeSync(2)` once the
// ~64KB OS pipe fills → the child wedges HERE and never reaches the stdout replay below,
// deadlocking the turn. With stderr `inherit`ed (the fix), fd 2 drains → this returns →
// the replay proceeds. Off by default, so every other test is unaffected.
const stderrBytes = Number(process.env.FAKE_CLAUDE_STDERR_BYTES || 0);
if (Number.isFinite(stderrBytes) && stderrBytes > 0) {
  fs.writeSync(2, Buffer.alloc(stderrBytes, 0x2e /* '.' */));
}

// --- replay: emit the recorded out-frames as raw bytes so a tap sees real, ---
// --- byte-identical stream-json frames. writeSync(fd=1) guarantees the bytes ---
// --- reach the stdout pipe before we ever reach an exit path. ---
try {
  const bytes = fs.readFileSync(fixture);
  fs.writeSync(1, bytes);
} catch (err) {
  process.stderr.write(`fake-claude: replay failed: ${String(err)}\n`);
}

// One-shot latch: whichever path fires first writes its marker and exits; the
// other can never overwrite it. This is what keeps `graceful` and `killed`
// mutually exclusive.
let settled = false;
function settle(kind, code) {
  if (settled) return;
  settled = true;
  if (marker) fs.writeFileSync(marker, kind, { mode: 0o600 });
  process.exit(code);
}

// Kill path — SIGTERM/SIGINT (a real kill, or the SDK's forwarded signal) must
// leave `killed`, NEVER `graceful`.
process.on("SIGTERM", () => settle("killed", 1));
process.on("SIGINT", () => settle("killed", 1));

// Graceful path — stdin EOF is how a well-behaved parent asks us to shut down.
process.stdin.on("end", () => settle("graceful", 0));
// Consume stdin so the stream reaches 'end'; ignore frame contents (replay is
// start-driven). Swallow read errors (e.g. EPIPE on abrupt teardown) — those
// are not the graceful path and must not synthesize a `graceful` marker.
process.stdin.on("data", () => {});
process.stdin.on("error", () => {});
process.stdin.resume();

// The pidfile is the LAST start-up write: its presence proves the process is up
// AND the signal/EOF handlers are registered, so a test can safely deliver a
// signal only after seeing it.
if (pidfile) fs.writeFileSync(pidfile, String(process.pid), { mode: 0o600 });
