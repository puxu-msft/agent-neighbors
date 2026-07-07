// The `_meta.claudeCode` payload schema — the enrichment contract shared by the
// producer (reducer/frames) and the consumer (reference client helper). Additive
// + versioned by `enhanced.version`; every field optional and ignorable so a
// neutral client that never reads `_meta` is unaffected.

/**
 * Rich usage/cost on a usage_update, split by availability (spec §4):
 * mid-stream frames carry only token counts (`final:false`); the turn-final frame
 * adds cost / service tier / geo / per-model (`final:true`). The streaming
 * breakdown + per-model + ungated cost are the data the stock adapter drops.
 */
export interface ClaudeUsageMeta {
  final: boolean;
  model?: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  // Turn-final only (present when final === true):
  total_cost_usd?: number;
  service_tier?: string;
  inference_geo?: string;
  perModel?: Record<string, unknown>;
}

/**
 * A surfaced Claude event (a `system` subtype the stock adapter drops). Rides
 * under `_meta.claudeCode.event` on a gated agent_message_chunk for user-relevant
 * kinds (Tier 4), or as a standalone `_claude/event` notification for the rest
 * (Tier 3, `_meta`-only — invisible to neutral clients).
 */
export interface ClaudeEvent {
  kind: string;
  data: Record<string, unknown>;
}

/**
 * Structured tool-result content (gap 11): the SDK delivers a per-tool structured
 * `tool_use_result` (`WebFetchOutput`, `WebSearchOutput`, `FileReadOutput`, …)
 * alongside the flattened string the stock adapter keeps and otherwise drops. We
 * pass it through LOSSLESSLY (design A) under `_meta.claudeCode.content`, keyed by
 * the originating tool name; the native `rawOutput` text stays the neutral floor.
 * `result` is the raw `*Output` object — its shape is SDK-version-fragile, so we
 * don't normalize it (the reference helper interprets known tools).
 */
export interface ClaudeContentMeta {
  tool: string;
  result: unknown;
}

/**
 * Subagent provenance (gap 5) on a tool_call/tool_call_update that originated
 * inside a Task subagent (`parent_tool_use_id != null`). Self-contained so an
 * enhanced client can attribute the tool call to its parent Task in one read:
 * `parentToolUseId` is the Task tool_use id; `agentType` is the Task input's
 * `subagent_type`; `taskId` is the `task_started` task id (best-effort — omitted
 * if `task_started` is absent). The subagent's own prose is NOT a separate frame;
 * it rides in the Task tool_result under `content` (Stage 3.1).
 */
export interface ClaudeSubagentMeta {
  parentToolUseId: string;
  agentType?: string;
  taskId?: string;
}

/**
 * Steer provenance (Phase E) on a superseded turn's `PromptResponse._meta`. A
 * `session/prompt` that arrives while a turn is in flight is pushed onto the live
 * input; when `claude` merges it (mid-tool steer) the EARLIER turn is superseded and
 * settles the standard wire `stopReason: "cancelled"` — ACP `StopReason` is a closed
 * zod enum with no "steered" value — plus THIS meta so an enhanced client can tell
 * "steered by a follow-up" apart from a plain user cancel. `byPromptUuid` /
 * `bySessionMessageId` link to the SUPERSEDING turn. The superseded turn reports no
 * usage (the single merged `result` is attributed to the superseding turn).
 */
export interface ClaudeSteeredMeta {
  steered: true;
  byPromptUuid?: string;
  bySessionMessageId?: string;
}

/** The `_meta.claudeCode` root object. Grows as later stages add enrichment. */
export interface ClaudeCodeMeta {
  usage?: ClaudeUsageMeta;
  toolName?: string;
  event?: ClaudeEvent;
  content?: ClaudeContentMeta;
  subagent?: ClaudeSubagentMeta;
  steered?: ClaudeSteeredMeta;
}

/** An ACP frame's `_meta` with our vendor root. */
export interface FrameMeta {
  claudeCode?: ClaudeCodeMeta;
}

/**
 * REQUEST-side `_meta.claudeCode` (gap 8 + Phase E): the by-message rewind/fork point
 * an enhanced client adds to a STANDARD `session/fork` or `session/resume` request (the
 * standard request body has no message-id field), and the Phase-E forced-interrupt flag
 * on a `session/prompt`. A neutral client omits both and gets a whole-session fork / a
 * plain resume / a push-based (non-forcing) 2nd prompt. `messageId` is an ACP messageId
 * the client saw on an `agent_message_chunk`/`agent_thought_chunk` frame (resolved to the
 * SDK message uuid the levers key on). On `session/fork` it slices a new session at that
 * point (`forkSession({upToMessageId})`); on `session/resume` it arms an in-place
 * truncation applied to the next prompt (`Options.resumeSessionAt`). `rewindFiles` also
 * rewinds tracked files — deferred (Phase 4), rejected for now. `interrupt` on a 2nd
 * `session/prompt` forces `query.interrupt()` (stop the current turn NOW, without waiting
 * for a tool-use boundary) then pushes the new prompt as the next turn.
 */
export interface ClaudeRewindRequest {
  messageId: string;
  rewindFiles?: boolean;
}

/** The `_meta` an ACP client may attach to a fork/resume/prompt request (vendor root). */
export interface ClaudeRequestMeta {
  claudeCode?: { rewind?: ClaudeRewindRequest; interrupt?: boolean };
}
