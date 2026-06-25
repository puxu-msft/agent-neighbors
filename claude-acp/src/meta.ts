// Agent identity advertised in the ACP `initialize` handshake.
export const AGENT_NAME = "claude-acp";
export const AGENT_VERSION = "0.1.0";

// Version of our `_meta.claudeCode` enrichment schema. POLICY: incremented on ANY
// additive change to the `_meta.claudeCode` shape so an enhanced client can pin
// compatibility (the per-feature `enhanced.*` flags gate individual features; this
// number tracks the schema as a whole). v2 = the schema after `content` (Stage 3.1),
// native structured ContentBlocks (Stage 3.2), and `subagent` (v1.1 gap 5) were added.
export const ENHANCED_VERSION = 2;
