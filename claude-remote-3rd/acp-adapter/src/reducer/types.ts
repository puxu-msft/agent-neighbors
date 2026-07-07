// Types for the deterministic mapping reducer.
//
// INPUT: the @anthropic-ai/claude-agent-sdk message stream. We type only the
// fields the reducer reads; the wire carries more. Shapes are validated against
// the golden fixtures (test/fixtures/*.sdk.jsonl), the real capture.
//
// OUTPUT: ACP `SessionUpdate` frames (the `update` field of a session/update
// notification) — the public @agentclientprotocol/sdk schema, so neutral
// clients are correct by construction.

import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { ClaudeEvent } from "../meta-schema.ts";

export type { SessionUpdate };
export type { ClaudeEvent };

// ---- SDK input messages (only the fields we consume) --------------------------

/** Raw Anthropic token-usage object as it appears on stream events and results. */
export interface RawUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  // Turn-final only (present on result.usage):
  service_tier?: string | null;
  inference_geo?: string | null;
}

export interface SdkSystemMessage {
  type: "system";
  subtype: string;
  model?: string;
  state?: string;
  status?: string;
  message?: { content?: string } | string;
  parent_tool_use_id?: string | null;
  [k: string]: unknown;
}

export interface AnthropicContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  // tool_use block:
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  // tool_result block (appears in `user` messages):
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

export interface StreamInnerEvent {
  type: string; // message_start | content_block_start | content_block_delta | content_block_stop | message_delta | message_stop | ping
  index?: number;
  message?: { id?: string; model?: string; usage?: RawUsage };
  content_block?: AnthropicContentBlock;
  delta?: {
    type?: string; // text_delta | input_json_delta | thinking_delta | signature_delta | citations_delta
    text?: string;
    thinking?: string;
    partial_json?: string;
  };
  usage?: RawUsage;
}

export interface SdkStreamEvent {
  type: "stream_event";
  event: StreamInnerEvent;
  parent_tool_use_id?: string | null;
  uuid?: string;
}

export interface SdkAssistantMessage {
  type: "assistant";
  message: {
    id?: string;
    model?: string;
    role: "assistant";
    content: AnthropicContentBlock[];
    stop_reason?: string | null;
    usage?: RawUsage;
  };
  parent_tool_use_id?: string | null;
  uuid?: string;
  error?: unknown;
}

export interface SdkUserMessage {
  type: "user";
  message: { role: "user"; content: AnthropicContentBlock[] | string };
  parent_tool_use_id?: string | null;
  uuid?: string;
  isReplay?: boolean;
  /** Per-tool structured result (gap 11): a `*Output` object the stock drops. */
  tool_use_result?: unknown;
}

export interface SdkResultMessage {
  type: "result";
  subtype: string; // success | error_during_execution | error_max_turns | ...
  is_error?: boolean;
  stop_reason?: string | null;
  total_cost_usd?: number;
  /** Turn count the SDK reports at the result (§4 R2-3: numTurns rides the settle
   *  channel, NOT a frame). Read by handleResult into the settle. */
  num_turns?: number;
  usage?: RawUsage;
  modelUsage?: Record<string, { contextWindow?: number } & Record<string, unknown>>;
  parent_tool_use_id?: string | null;
  uuid?: string;
}

export type SdkMessage =
  | SdkSystemMessage
  | SdkStreamEvent
  | SdkAssistantMessage
  | SdkUserMessage
  | SdkResultMessage;

// ---- Reducer result -----------------------------------------------------------

/** Neutral usage block returned to the client in the PromptResponse. */
export interface ResponseUsage {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  totalTokens: number;
}

/** Emitted once at end of turn (settles the session/prompt response). The three
 *  metadata fields (§4) ride the settle channel for the telemetry stage; the ACP
 *  PromptResponse returned to the client keeps only the {stopReason, usage} subset. */
export interface TurnSettle {
  stopReason: string;
  usage: ResponseUsage;
  /** Ungated turn cost (USD) from result.total_cost_usd — for telemetry (§4). */
  costUsd?: number;
  /** The turn's model id (state.lastAssistantModel) — for telemetry (§4). */
  model?: string;
  /** Turn count from result.num_turns — for telemetry (§4). */
  numTurns?: number;
}

/** The manager-level per-turn outcome delivered to the pipeline's Seam B (§2/§4).
 *  Distinct from the ACP PromptResponse: `usage` is OPTIONAL (cancelled/error/husk
 *  turns carry none, R2-2), and it carries cost/model/numTurns. A thrown turn is
 *  delivered as a SYNTHESIZED outcome ({ stopReason: "error", errorKind, no usage }). */
export interface TurnOutcome {
  stopReason: string;
  usage?: ResponseUsage;
  costUsd?: number;
  model?: string;
  numTurns?: number;
  retries?: number;
  /** Set only on a synthesized error outcome (Seam B's finally): the error class. */
  errorKind?: string;
  /** Wire `_meta` passthrough for the ACP PromptResponse (Phase E: a superseded turn
   *  carries `_meta.claudeCode.steered`, DE-2, so the client distinguishes a steer from
   *  a plain cancel). The manager forwards this verbatim onto the PromptResponse; the
   *  telemetry stage ignores it (content-free — §9). Kept on the outcome so widening
   *  `submit` to deliver a TurnOutcome does not drop the steer wire contract. */
  _meta?: Record<string, unknown>;
}

/** What `reduce()` returns for a single input message. */
export interface ReduceResult {
  frames: SessionUpdate[];
  /** Tier-3 `_meta`-only events → sent as `_claude/event` notifications (off the session/update stream). */
  events?: ClaudeEvent[];
  settle?: TurnSettle;
}
