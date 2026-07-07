// Reference client helper for the claude-acp `_meta.claudeCode` enrichment.
// Generic and dependency-free so any ACP client can adopt it; ships with the
// package as the concrete consumer of the enrichment schema.

export { decodeUsageMeta, collectUsage, renderUsage, summarizeTurn } from "./usage.ts";
export { decodeEventMeta, decodeEventNotification, renderEvent } from "./events.ts";
export { decodeContentMeta, contentResultText } from "./content.ts";
export { decodeSubagentMeta, isSubagentFrame } from "./subagent.ts";
export { decodeSteered, isSteeredResponse } from "./steered.ts";
export type {
  ClaudeUsageMeta,
  ClaudeCodeMeta,
  ClaudeEvent,
  ClaudeContentMeta,
  ClaudeSubagentMeta,
  ClaudeSteeredMeta,
  FrameMeta,
} from "../meta-schema.ts";
