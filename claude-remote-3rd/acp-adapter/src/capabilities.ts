import type { InitializeResponse } from "@agentclientprotocol/sdk";
import { ENHANCED_VERSION } from "./meta.ts";

/**
 * The `_meta.claudeCode.enhanced` capability block, advertised in `initialize` so
 * enhanced clients can opt into our enrichment and neutral clients ignore it.
 * `usage` (Stage 2), `events` (Stage 3), `subagent` (v1.1 gap 5), `rewind`
 * (v1.1 gap 8), and `steering` (Phase E — in-flight steer + forced interrupt) are
 * ON; the rest flip on as later stages ship.
 */
export interface EnhancedCapabilities {
  version: number;
  usage: boolean;
  events: boolean;
  subagent: boolean;
  rewind: boolean;
  steering: boolean;
  governance: boolean;
  audit: boolean;
}

export function enhancedCapabilities(): EnhancedCapabilities {
  return {
    version: ENHANCED_VERSION,
    usage: true,
    events: true,
    subagent: true,
    rewind: true,
    steering: true,
    governance: false,
    audit: false,
  };
}

/** Agent capabilities for the `initialize` response (incl. the `_meta` block). */
export function buildAgentCapabilities(): NonNullable<InitializeResponse["agentCapabilities"]> {
  return {
    // gap 8: advertise the session-control surface we implement (per-handler
    // guarded by the ACP router — no obligation to also do list/delete/close).
    loadSession: true,
    sessionCapabilities: { fork: {}, resume: {} },
    _meta: { claudeCode: { enhanced: enhancedCapabilities() } },
  } as NonNullable<InitializeResponse["agentCapabilities"]>;
}
