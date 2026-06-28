// compose/server.mjs — one Bun listener mounting both adapters over the shared
// engine. Non-overlapping routes go to their owner; the only overlap,
// POST /v1/sessions, is dispatched on anthropic-beta via managed-agents-api/api-compat
// (ADR-006: co-mount, never dissolve either adapter).
import { createEngine } from "../rc-bridge/engine/index.mjs";
import { handleRcBridge } from "../rc-bridge/api/server.mjs";    // exported request handler
import { buildServer as buildMa } from "../managed-agents-api/routes/server";

export function buildComposed({ dataDir, claudeArgv = [] }) {
  const engine = createEngine(dataDir);
  const ma = buildMa({ claudeArgv, engine });
  return {
    fetch: async (req) => {
      const handled = await handleRcBridge(req, { engine });   // RC-native + work-queue + bridge sessions-create
      if (handled) return handled;
      return ma.fetch(req);                                    // MA public API (+ env-type dispatch)
    },
  };
}
