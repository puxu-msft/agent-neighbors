// Agent identity advertised in the ACP `initialize` handshake.
export const AGENT_NAME = "claude-acp";
export const AGENT_VERSION = "0.1.0";

// Version of our `_meta.claudeCode` enrichment schema. Additive + versioned so
// enhanced clients can negotiate; bumped when the _meta shape changes.
export const ENHANCED_VERSION = 1;
