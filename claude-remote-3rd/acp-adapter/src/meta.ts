// Agent identity advertised in the ACP `initialize` handshake.
export const AGENT_NAME = "claude-acp";
export const AGENT_VERSION = "0.1.0";

// Version of our `_meta.claudeCode` enrichment schema. POLICY: incremented on ANY
// additive change to the `_meta.claudeCode` shape (frame-side OR request-side) so an
// enhanced client can pin compatibility (the per-feature `enhanced.*` flags gate
// individual features; this number tracks the schema as a whole). v2 added `content`
// (3.1) + native blocks (3.2) + `subagent` (gap 5); v3 adds the first REQUEST-side
// `_meta.claudeCode.rewind` (gap 8); v4 adds `steered` (frame-side, Phase E) +
// `interrupt` (request-side, Phase E forced interrupt-and-redirect).
export const ENHANCED_VERSION = 4;
