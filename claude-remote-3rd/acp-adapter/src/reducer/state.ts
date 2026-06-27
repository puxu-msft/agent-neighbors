import { DEFAULT_CONTEXT_WINDOW, emptySnapshot, type UsageSnapshot } from "./usage.ts";
import type { ClaudeSubagentMeta } from "../meta-schema.ts";

/** One streamed text/thinking block, accumulated from deltas for dedup. */
export interface StreamedBlock {
  index: number;
  type: "text" | "thinking";
  text: string;
}

/** A tool_use awaiting its tool_result (correlation by tool_use id). */
export interface CachedToolUse {
  name: string;
  input: Record<string, unknown>;
  /** Subagent provenance (gap 5), set when the tool_use came from a subagent — so
   *  the later tool_result update can be tagged by cache lookup. */
  subagent?: ClaudeSubagentMeta;
}

/**
 * Explicit, named per-session reducer state. Mutated in place as messages are
 * folded in — the "purity" that matters is determinism + replayability (feed the
 * same message sequence from createInitialState() and get the same frames), not
 * value-immutability, which would be wasteful for a streaming state machine.
 */
export interface SessionState {
  /** Session working directory (from system:init); used to display relative paths. */
  cwd: string | undefined;
  /** usage_update.size; upgraded from the model id (`[1m]`) / result.modelUsage. */
  contextWindowSize: number;
  /** Streamed text/thinking deltas of the in-flight message, for consolidated-message dedup. */
  streamedBlocks: StreamedBlock[];
  /** The `msg_…` id from the current message_start; tagged onto streamed chunks. */
  currentStreamMessageId: string | undefined;
  /** Running per-turn token snapshot driving `used` on usage_update. */
  lastAssistant: UsageSnapshot;
  /** Last emitted `used` value; used to suppress unchanged mid-stream usage_updates. */
  lastAssistantTotal: number | null;
  /** Model id of the in-flight assistant message (for modelUsage matching). */
  lastAssistantModel: string | undefined;
  /** Summed over the turn's result.usage objects → PromptResponse.usage. */
  accumulated: UsageSnapshot;
  /** Settle stop reason (default end_turn; overridden by result/cancel). */
  stopReason: string;
  /** tool_use id → its name/input, set on first encounter, deleted at tool_result. */
  toolUseCache: Map<string, CachedToolUse>;
  /** Parent Task tool_use id → {agentType, taskId} for subagent tagging (gap 5).
   *  Populated from the Task tool_use input (subagent_type) and task_started. */
  subagentParents: Map<string, { agentType?: string; taskId?: string }>;
  /** ACP messageId → SDK uuid. Recorded for future rewind/fork; not read in v1. */
  messageIdToUuid: Map<string, string>;
}

export function createInitialState(): SessionState {
  return {
    cwd: undefined,
    contextWindowSize: DEFAULT_CONTEXT_WINDOW,
    streamedBlocks: [],
    currentStreamMessageId: undefined,
    lastAssistant: emptySnapshot(),
    lastAssistantTotal: null,
    lastAssistantModel: undefined,
    accumulated: emptySnapshot(),
    stopReason: "end_turn",
    toolUseCache: new Map(),
    subagentParents: new Map(),
    messageIdToUuid: new Map(),
  };
}
