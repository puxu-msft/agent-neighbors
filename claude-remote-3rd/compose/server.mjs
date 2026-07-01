// compose/server.mjs — one Bun listener mounting both adapters over the shared
// engine. Non-overlapping routes go to their owner; the only overlap,
// POST /v1/sessions, is dispatched on anthropic-beta via a registry (rc-bridge
// speaks ccr-byoc/environments betas, managed-agents-api speaks managed-agents-*).
// Default falls through to rc-bridge first (ADR-006: co-mount, never dissolve
// either adapter; honest default, no silent mis-route).
import { createEngine } from "../rc-bridge/engine/index.mjs";
import { handleRcBridge } from "../rc-bridge/api/server.mjs";    // exported request handler
import { buildServer as buildMa } from "../managed-agents-api/routes/server";

// Which adapter owns POST /v1/sessions for a given anthropic-beta. Extend by adding
// a row — a new surface/version is one entry, never a hardcoded switch (ADR-009/010).
// The RC rows are explanatory: RC is already the default below, so only the MA row is
// load-bearing today — the partition is spelled out for future readers.
const SESSIONS_ADAPTER = [
  [/^managed-agents-/i, "ma"],
  [/^ccr-byoc-/i, "rc"],
  [/^environments-/i, "rc"],
];
function sessionsAdapter(beta) {
  // anthropic-beta is comma-joined and order varies; check registry rows in priority
  // order (MA before RC) against any token, so an MA token wins even if listed later.
  const tokens = (beta || "").split(",").map((t) => t.trim()).filter(Boolean);
  for (const [re, who] of SESSIONS_ADAPTER) {
    if (tokens.some((t) => re.test(t))) return who;
  }
  return "rc"; // default: rc-bridge (preserves prior fall-through)
}

export function buildComposed({ dataDir, claudeArgv = [] }) {
  const engine = createEngine(dataDir);
  const ma = buildMa({ claudeArgv, engine, dataDir });    // dataDir persists the MA catalog too (parity with the engine)
  return {
    fetch: async (req) => {
      const url = new URL(req.url);
      // Health: rc-bridge's operator also claims /healthz, so without this both adapters' health
      // would collapse to rc-bridge's and MA's counters would be dark in the co-mount. Merge both.
      if (req.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/readyz")) {
        const maHealth = await ma.fetch(new Request("http://x/healthz")).then((r) => r.json()).catch(() => null);
        // /readyz is honest: degraded if the MA adapter's probe didn't answer. /healthz stays ok (bridge is up).
        const status = url.pathname === "/readyz" && !maHealth ? "degraded" : "ok";
        return Response.json({ status, bridge: { environments: Object.keys(engine._state.environments).length, sessions: Object.keys(engine._state.sessions).length, queued: engine._state.queue.queued.length }, ma: maHealth }, { status: status === "degraded" ? 503 : 200 });
      }
      if (req.method === "POST" && url.pathname === "/v1/sessions" &&
          sessionsAdapter(req.headers.get("anthropic-beta")) === "ma") {
        return ma.fetch(req);                                    // MA public create selected by beta
      }
      const handled = await handleRcBridge(req.clone(), { engine }); // clone: RC drains body, MA still needs it on fall-through
      if (handled) return handled;
      return ma.fetch(req);                                      // MA public API (+ env-type dispatch)
    },
  };
}
