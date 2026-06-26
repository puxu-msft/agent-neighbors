import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { ToolInfo } from "./tools.ts";
import type {
  ClaudeContentMeta,
  ClaudeEvent,
  ClaudeSubagentMeta,
  ClaudeUsageMeta,
} from "../meta-schema.ts";

/** Extra `_meta` root for our enrichment; carries the tool name + (gap 5) the
 *  subagent provenance when the tool call came from inside a Task subagent. */
function toolMeta(toolName: string, subagent?: ClaudeSubagentMeta): Record<string, unknown> {
  const claudeCode: Record<string, unknown> = { toolName };
  if (subagent !== undefined) {
    claudeCode.subagent = subagent;
  }
  return { claudeCode };
}

/**
 * A usage_update. `cost` is attached only on the result-driven frame; `usageMeta`
 * (when present) rides under `_meta.claudeCode.usage` — the Stage-2 enrichment a
 * neutral client ignores.
 */
export function usageUpdate(
  used: number,
  size: number,
  costUsd?: number,
  usageMeta?: ClaudeUsageMeta,
): SessionUpdate {
  const frame: Record<string, unknown> = { sessionUpdate: "usage_update", used, size };
  if (costUsd !== undefined) {
    frame.cost = { amount: costUsd, currency: "USD" };
  }
  if (usageMeta !== undefined) {
    frame._meta = { claudeCode: { usage: usageMeta } };
  }
  return frame as unknown as SessionUpdate;
}

export function agentMessageChunk(text: string, messageId: string | undefined): SessionUpdate {
  return {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
    messageId,
  } as unknown as SessionUpdate;
}

export function agentThoughtChunk(text: string, messageId: string | undefined): SessionUpdate {
  return {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text },
    messageId,
  } as unknown as SessionUpdate;
}

/**
 * A `user_message_chunk` — only emitted when REPLAYING a loaded session's history
 * (gap 8): a fresh client needs to see the past user turns. The live turn path never
 * emits this (the live client already holds its own prompt), so it is injected by the
 * replay loop, not the reducer.
 */
export function userMessageChunk(text: string, messageId: string | undefined): SessionUpdate {
  return {
    sessionUpdate: "user_message_chunk",
    content: { type: "text", text },
    messageId,
  } as unknown as SessionUpdate;
}

/**
 * A Tier-4 event chunk: a neutral-visible agent_message_chunk carrying the event
 * text, with the structured event under `_meta.claudeCode.event` for enhanced
 * clients. (`messageId` omitted — these are standalone notices, not part of an
 * assistant message.)
 */
export function eventChunk(text: string, event: ClaudeEvent): SessionUpdate {
  return {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
    _meta: { claudeCode: { event } },
  } as unknown as SessionUpdate;
}

/** First-encounter tool_call (status pending), carrying the resolved tool info. */
export function toolCall(
  toolCallId: string,
  toolName: string,
  info: ToolInfo,
  rawInput: Record<string, unknown>,
  subagent?: ClaudeSubagentMeta,
): SessionUpdate {
  return {
    sessionUpdate: "tool_call",
    _meta: toolMeta(toolName, subagent),
    toolCallId,
    rawInput,
    status: "pending",
    title: info.title,
    kind: info.kind,
    content: info.content,
    locations: info.locations,
  } as unknown as SessionUpdate;
}

/** Fields a tool_call_update may refine (all optional). */
export interface ToolCallUpdateFields {
  rawInput?: Record<string, unknown>;
  title?: string;
  kind?: ToolInfo["kind"];
  content?: ToolInfo["content"];
  locations?: ToolInfo["locations"];
  status?: "pending" | "in_progress" | "completed" | "failed";
  rawOutput?: unknown;
  /** Subagent provenance (gap 5); written under `_meta.claudeCode.subagent`, NOT
   *  spread as a top-level frame field. */
  subagent?: ClaudeSubagentMeta;
}

export function toolCallUpdate(
  toolCallId: string,
  toolName: string,
  fields: ToolCallUpdateFields,
  contentMeta?: ClaudeContentMeta,
): SessionUpdate {
  const { subagent, ...rest } = fields;
  const claudeCode: Record<string, unknown> = { toolName };
  if (contentMeta !== undefined) {
    claudeCode.content = contentMeta;
  }
  if (subagent !== undefined) {
    claudeCode.subagent = subagent;
  }
  return {
    sessionUpdate: "tool_call_update",
    _meta: { claudeCode },
    toolCallId,
    ...rest,
  } as unknown as SessionUpdate;
}
