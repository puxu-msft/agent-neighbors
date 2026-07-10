// Public library surface for claude-acp.

export { createAgent } from "./agent.ts";
export { serve, type AgentService } from "./serve.ts";
export {
  buildAgentCapabilities,
  enhancedCapabilities,
  type EnhancedCapabilities,
} from "./capabilities.ts";
export { AGENT_NAME, AGENT_VERSION, ENHANCED_VERSION } from "./meta.ts";

// The deterministic mapping reducer (forked stock core).
export { reduce } from "./reducer/reduce.ts";
export { createInitialState, type SessionState } from "./reducer/state.ts";
export {
  resolveRewindUuid,
  buildMessageIndex,
  userUuidForMessageId,
  messageIdOf,
  type MessageIndex,
  type MessageIndexEntry,
  type SessionMessage,
} from "./reducer/rewind.ts";
export {
  createSessionManager,
  createSessionManagerWithDriver,
  defaultAgentSdk,
  type AgentSdk,
  type SessionManager,
} from "./session.ts";
export { backendFromEnv, type BackendConfig, type BackendKind } from "./driver/config.ts";
export { createLocalSdkDriver } from "./driver/local-sdk.ts";
export { createManagedAgentsDriver } from "./driver/managed-agents.ts";
export {
  createClientToolRegistry,
  type ClientToolRegistry,
  type ClientToolDecl,
  type ClientToolResult,
} from "./driver/client-tools.ts";
export type { Driver, RunTurnParams, ResolvePermission } from "./driver/types.ts";
export {
  buildPermissionRequest,
  mapPermissionOutcome,
  describeAlwaysAllow,
} from "./reducer/permission.ts";
export { toolInfoFromToolUse, toolKindFor } from "./reducer/tools.ts";
export type { SdkMessage, ReduceResult, TurnSettle, ResponseUsage } from "./reducer/types.ts";

// The _meta.claudeCode enrichment schema + the reference client helper.
export type {
  ClaudeUsageMeta,
  ClaudeCodeMeta,
  ClaudeEvent,
  ClaudeContentMeta,
  ClaudeSubagentMeta,
  ClaudeSteeredMeta,
  ClaudeRewindRequest,
  ClaudeRequestMeta,
  FrameMeta,
} from "./meta-schema.ts";
export { decodeUsageMeta, collectUsage, renderUsage, summarizeTurn } from "./helper/index.ts";
export { decodeEventMeta, decodeEventNotification, renderEvent } from "./helper/index.ts";
export { decodeContentMeta, contentResultText } from "./helper/index.ts";
export { decodeSubagentMeta, isSubagentFrame } from "./helper/index.ts";
export { decodeSteered, isSteeredResponse } from "./helper/index.ts";

// Drift guard — the `claude` build-version detector (the forking tax).
export {
  FIXTURE_CLAUDE_BUILD,
  parseClaudeVersion,
  claudeBuildFromInit,
  isBuildDrift,
  driftWarning,
} from "./version.ts";
