// shared/log.mjs — a tiny zero-dependency structured logger shared across the pillars.
// One JSON object per line to stderr (so stdout stays clean for protocol/CLI output), with a
// numeric-gated level. Consumed by both managed-agents-api (TS) and rc-bridge (mjs).
//
//   const log = createLogger("managed-agents-api");
//   log.info("session.create", { sessionId, reqId });
//   const reqLog = log.child({ reqId });   // bind fields for a request's lifetime
//
// Level via LOG_LEVEL (debug|info|warn|error, default info), read ONCE at module load — set it in
// the environment before importing (it is not re-read per call, so a test can't toggle it mid-run).
// Output is intentionally stderr-only and append-per-call (no buffering) so a crash never loses the last line.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function thresholdFromEnv() {
  const raw = (typeof process !== "undefined" && process.env && process.env.LOG_LEVEL || "info").toLowerCase();
  return LEVELS[raw] ?? LEVELS.info;
}

// A monotonically-resolved threshold read once at module load; cheap and stable for a process.
const THRESHOLD = thresholdFromEnv();

// `silent` disables emission entirely (tests that don't want log noise can set LOG_LEVEL=silent).
const SILENT = (typeof process !== "undefined" && process.env && process.env.LOG_LEVEL || "").toLowerCase() === "silent";

function emit(level, component, bound, msg, fields) {
  if (SILENT || LEVELS[level] < THRESHOLD) return;
  const rec = { t: new Date().toISOString(), level, component, msg, ...bound, ...(fields || {}) };
  // stderr keeps stdout free for protocol output; one line, no partial flush risk.
  try { process.stderr.write(JSON.stringify(rec) + "\n"); } catch { /* logging must never throw */ }
}

export function createLogger(component, bound = {}) {
  const make = (level) => (msg, fields) => emit(level, component, bound, msg, fields);
  return {
    debug: make("debug"),
    info: make("info"),
    warn: make("warn"),
    error: make("error"),
    // child(fields) returns a logger with those fields merged into every record (e.g. a reqId).
    child: (extra) => createLogger(component, { ...bound, ...extra }),
  };
}

// newRequestId() — a short, collision-resistant correlation id for one HTTP request. No crypto
// dependency required; time + random is plenty for log correlation (not a security token).
export function newRequestId() {
  const rand = Math.random().toString(36).slice(2, 10);
  return `req_${Date.now().toString(36)}${rand}`;
}
