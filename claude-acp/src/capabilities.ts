import type { InitializeResponse } from "@agentclientprotocol/sdk";
import { ENHANCED_VERSION } from "./meta.ts";

/**
 * The `_meta.claudeCode.enhanced` capability block, advertised in `initialize` so
 * enhanced clients can opt into our enrichment and neutral clients ignore it.
 * `usage` (Stage 2) and `events` (Stage 3) are ON; the rest flip on as later
 * stages ship.
 */
export interface EnhancedCapabilities {
  version: number;
  usage: boolean;
  events: boolean;
  subagent: boolean;
  governance: boolean;
  audit: boolean;
}

export function enhancedCapabilities(): EnhancedCapabilities {
  return {
    version: ENHANCED_VERSION,
    usage: true,
    events: true,
    subagent: false,
    governance: false,
    audit: false,
  };
}

/** Agent capabilities for the `initialize` response (incl. the `_meta` block). */
export function buildAgentCapabilities(): NonNullable<InitializeResponse["agentCapabilities"]> {
  return {
    loadSession: false,
    _meta: { claudeCode: { enhanced: enhancedCapabilities() } },
  } as NonNullable<InitializeResponse["agentCapabilities"]>;
}
