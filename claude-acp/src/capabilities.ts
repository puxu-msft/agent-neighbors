import type { InitializeResponse } from "@agentclientprotocol/sdk";
import { ENHANCED_VERSION } from "./meta.ts";

/**
 * The `_meta.claudeCode.enhanced` capability block, advertised in `initialize` so
 * enhanced clients can opt into our enrichment and neutral clients ignore it.
 * Stage 1 advertises the schema with every enhancement flag OFF — the fork
 * reaches behavioral parity first; later stages flip flags as they ship
 * (`usage` in Stage 2, `events` in Stage 3, …).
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
    usage: false,
    events: false,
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
