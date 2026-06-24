import type {
  AnthropicContentBlock,
  ReduceResult,
  SdkAssistantMessage,
  SdkMessage,
  SdkResultMessage,
  SdkStreamEvent,
  SdkSystemMessage,
  SdkUserMessage,
  SessionUpdate,
} from "./types.ts";
import type { SessionState, StreamedBlock } from "./state.ts";
import {
  agentMessageChunk,
  agentThoughtChunk,
  eventChunk,
  toolCall,
  toolCallUpdate,
  usageUpdate,
  type ToolCallUpdateFields,
} from "./frames.ts";
import { toolInfoFromToolUse } from "./tools.ts";
import { eventTier, toEvent, userEventText } from "./events.ts";
import {
  addUsage,
  finalUsageMeta,
  inferContextWindow,
  mergeUsage,
  midStreamUsageMeta,
  snapshotFromUsage,
  toResponseUsage,
  usedTotal,
} from "./usage.ts";
import type { ClaudeUsageMeta } from "../meta-schema.ts";

/**
 * Fold one SDK message into the session state, returning the ACP frames it
 * produces (and a settle at end of turn). Mutates `state` in place; deterministic
 * and replayable from createInitialState().
 */
export function reduce(state: SessionState, msg: SdkMessage): ReduceResult {
  switch (msg.type) {
    case "system":
      return handleSystem(state, msg);
    case "stream_event":
      return handleStreamEvent(state, msg);
    case "assistant":
      return handleAssistant(state, msg);
    case "user":
      return handleUser(state, msg);
    case "result":
      return handleResult(state, msg);
    default:
      return { frames: [] };
  }
}

const NONE: ReduceResult = { frames: [] };

// ---- usage_update emission ----------------------------------------------------

/**
 * Emit a usage_update from the running snapshot. Mid-stream frames are suppressed
 * unless `used` changed; the result frame always emits (it carries cost). The
 * optional `meta` rides under `_meta.claudeCode.usage` (Stage-2 enrichment).
 */
function usageFrames(
  state: SessionState,
  opts: { cost?: number; meta?: ClaudeUsageMeta },
): SessionUpdate[] {
  const used = usedTotal(state.lastAssistant);
  const changed = used !== state.lastAssistantTotal;
  if (opts.cost === undefined && !changed) {
    return [];
  }
  state.lastAssistantTotal = used;
  return [usageUpdate(used, state.contextWindowSize, opts.cost, opts.meta)];
}

// ---- system -------------------------------------------------------------------

function handleSystem(state: SessionState, msg: SdkSystemMessage): ReduceResult {
  if (msg.subtype === "init") {
    // The leading available_commands_update is a session-setup artifact (its
    // descriptions are not on the wire); the reducer only adopts the context
    // window from the configured model id and the cwd for relative paths.
    state.contextWindowSize = inferContextWindow(msg.model);
    if (typeof msg.cwd === "string") {
      state.cwd = msg.cwd;
    }
    return NONE;
  }

  // Subagent-scoped system events are not surfaced in v1 (subagent transparency
  // is gap 5, deferred to v1.1) — consistent with the rest of the reducer, which
  // gates subagent context.
  if (msg.parent_tool_use_id !== null && msg.parent_tool_use_id !== undefined) {
    return NONE;
  }

  // Surface dropped `system` subtypes (gap 4/6/7). Tier 4 (user-relevant) → a
  // gated agent_message_chunk + _meta.claudeCode.event; Tier 3 → a standalone
  // _claude/event notification (off the session/update stream, no neutral spam).
  const tier = eventTier(msg.subtype);
  if (tier === "tier4") {
    return { frames: [eventChunk(userEventText(msg), toEvent(msg))] };
  }
  if (tier === "tier3") {
    return { frames: [], events: [toEvent(msg)] };
  }
  // session_state_changed / status / hooks-internal / etc. produce no frame in v1.
  return NONE;
}

// ---- stream_event -------------------------------------------------------------

function handleStreamEvent(state: SessionState, msg: SdkStreamEvent): ReduceResult {
  const event = msg.event;
  const topLevel = msg.parent_tool_use_id === null || msg.parent_tool_use_id === undefined;

  switch (event.type) {
    case "message_start": {
      state.currentStreamMessageId = event.message?.id;
      if (topLevel) {
        state.streamedBlocks = [];
      }
      state.lastAssistant = snapshotFromUsage(event.message?.usage);
      state.lastAssistantModel = event.message?.model;
      return {
        frames: usageFrames(state, {
          meta: midStreamUsageMeta(state.lastAssistant, state.lastAssistantModel),
        }),
      };
    }
    case "content_block_start":
      return handleContentBlockStart(state, event.index, event.content_block);
    case "content_block_delta":
      return handleContentBlockDelta(state, event.index, event.delta);
    case "message_delta": {
      state.lastAssistant = mergeUsage(state.lastAssistant, event.usage);
      return {
        frames: usageFrames(state, {
          meta: midStreamUsageMeta(state.lastAssistant, state.lastAssistantModel),
        }),
      };
    }
    default:
      // content_block_stop / message_stop / ping
      return NONE;
  }
}

function streamedSlot(
  state: SessionState,
  index: number | undefined,
  type: "text" | "thinking",
): StreamedBlock {
  const existing = state.streamedBlocks.find((b) => b.index === index && b.type === type);
  if (existing) {
    return existing;
  }
  const created: StreamedBlock = { index: index ?? 0, type, text: "" };
  state.streamedBlocks.push(created);
  return created;
}

function handleContentBlockStart(
  state: SessionState,
  index: number | undefined,
  block: AnthropicContentBlock | undefined,
): ReduceResult {
  if (!block) {
    return NONE;
  }
  if (block.type === "text") {
    const text = block.text ?? "";
    streamedSlot(state, index, "text").text += text;
    return { frames: [agentMessageChunk(text, state.currentStreamMessageId)] };
  }
  if (block.type === "thinking") {
    const text = block.thinking ?? "";
    streamedSlot(state, index, "thinking").text += text;
    return text.length > 0
      ? { frames: [agentThoughtChunk(text, state.currentStreamMessageId)] }
      : NONE;
  }
  if (block.type === "tool_use") {
    return { frames: emitToolUse(state, block) };
  }
  return NONE;
}

/**
 * Emit the tool_use frame: first encounter of a tool_use id → tool_call (pending);
 * a later encounter (the consolidated assistant message with full input) → a
 * refining tool_call_update. Keyed by tool_use id via toolUseCache.
 */
function emitToolUse(state: SessionState, block: AnthropicContentBlock): SessionUpdate[] {
  const id = block.id;
  if (id === undefined) {
    return [];
  }
  const name = block.name ?? "";
  const input = (block.input ?? {}) as Record<string, unknown>;
  const info = toolInfoFromToolUse({ name, input }, state.cwd);
  if (state.toolUseCache.has(id)) {
    state.toolUseCache.set(id, { name, input });
    return [
      toolCallUpdate(id, name, {
        rawInput: input,
        title: info.title,
        kind: info.kind,
        content: info.content,
        locations: info.locations,
      }),
    ];
  }
  state.toolUseCache.set(id, { name, input });
  return [toolCall(id, name, info, input)];
}

function rawOutputFromResult(content: unknown): unknown {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const text = content
      .map((b) =>
        b && typeof b === "object" && "text" in b ? String((b as { text: unknown }).text) : "",
      )
      .join("");
    return text;
  }
  return content;
}

type TextContentBlock = { type: "content"; content: { type: "text"; text: string } };

/**
 * Reproduce the stock's tool_result → ACP `content[]` blocks (the flattened text
 * a neutral client renders), so it isn't only in rawOutput. Write/Edit emit none
 * (the stock's diff comes from a PostToolUse hook). v1 handles the TEXT case
 * only; KNOWN parity gaps vs the stock, deferred to Stage 3.2: (a) base64 image
 * blocks (stock → ACP `image`; we drop them from content[]/rawOutput, though the
 * structured `tool_use_result` is still preserved under `_meta`); (b) error
 * (`is_error`) text fencing (stock wraps in ``` fences; we emit raw); (c) Read/
 * Bash-specific fencing.
 */
function resultContentBlocks(toolName: string, content: unknown): TextContentBlock[] {
  if (toolName === "Write" || toolName === "Edit") {
    return [];
  }
  const blocks = Array.isArray(content)
    ? content
    : [{ type: "text", text: typeof content === "string" ? content : "" }];
  const out: TextContentBlock[] = [];
  for (const b of blocks) {
    if (b && typeof b === "object" && (b as { type?: string }).type === "text") {
      const text = (b as { text?: unknown }).text;
      if (typeof text === "string") {
        out.push({ type: "content", content: { type: "text", text } });
      }
    }
  }
  return out;
}

function handleContentBlockDelta(
  state: SessionState,
  index: number | undefined,
  delta: SdkStreamEvent["event"]["delta"],
): ReduceResult {
  if (!delta) {
    return NONE;
  }
  if (delta.type === "text_delta") {
    const text = delta.text ?? "";
    streamedSlot(state, index, "text").text += text;
    return { frames: [agentMessageChunk(text, state.currentStreamMessageId)] };
  }
  if (delta.type === "thinking_delta") {
    const text = delta.thinking ?? "";
    streamedSlot(state, index, "thinking").text += text;
    return text.length > 0
      ? { frames: [agentThoughtChunk(text, state.currentStreamMessageId)] }
      : NONE;
  }
  // input_json_delta / signature_delta / citations_delta → dropped.
  return NONE;
}

// ---- assistant (consolidated) -------------------------------------------------

function messageIdForGrouping(msg: SdkAssistantMessage): string | undefined {
  const id = msg.message.id;
  return id !== undefined && id.length > 0 ? id : msg.uuid;
}

function handleAssistant(state: SessionState, msg: SdkAssistantMessage): ReduceResult {
  const groupId = messageIdForGrouping(msg);
  if (groupId !== undefined && msg.uuid !== undefined) {
    state.messageIdToUuid.set(groupId, msg.uuid);
  }
  const subagent = msg.parent_tool_use_id !== null && msg.parent_tool_use_id !== undefined;
  if (!subagent) {
    state.lastAssistantModel = msg.message.model ?? state.lastAssistantModel;
  }

  const frames: SessionUpdate[] = [];
  let streamPos = 0;

  for (const block of msg.message.content) {
    if (block.type === "text" || block.type === "thinking") {
      if (subagent) {
        continue; // subagent prose is dropped (keeps only tool blocks)
      }
      const full = block.type === "text" ? (block.text ?? "") : (block.thinking ?? "");
      const tail = dedupAgainstStreamed(state, block.type, full, streamPos);
      if (tail.consumed) {
        streamPos++;
      }
      if (tail.text.length > 0) {
        frames.push(
          block.type === "text"
            ? agentMessageChunk(tail.text, groupId)
            : agentThoughtChunk(tail.text, groupId),
        );
      }
      continue;
    }
    if (block.type === "tool_use") {
      for (const frame of emitToolUse(state, block)) {
        frames.push(frame);
      }
      continue;
    }
  }

  state.streamedBlocks = [];
  return { frames };
}

/**
 * Diff a consolidated text/thinking block against the next streamed entry: if the
 * streamed text is a prefix of the full block it was streamed (forward only the
 * un-streamed tail); otherwise it never streamed (forward the whole block).
 */
function dedupAgainstStreamed(
  state: SessionState,
  type: "text" | "thinking",
  full: string,
  streamPos: number,
): { text: string; consumed: boolean } {
  const streamed = state.streamedBlocks[streamPos];
  if (streamed && streamed.type === type && full.startsWith(streamed.text)) {
    return { text: full.slice(streamed.text.length), consumed: true };
  }
  return { text: full, consumed: false };
}

// ---- user ---------------------------------------------------------------------

function handleUser(state: SessionState, msg: SdkUserMessage): ReduceResult {
  if (msg.isReplay) {
    // Replayed prompt echo — turn activation marker; dropped.
    return NONE;
  }
  const content = msg.message.content;
  if (!Array.isArray(content)) {
    return NONE;
  }
  // The structured per-tool result (gap 11). `tool_use_result` is a SINGLE
  // message-level field; a message MAY carry several tool_result blocks (parallel
  // tool calls), in which case we cannot tell which one it belongs to — so we
  // only attribute it when there is exactly ONE tool_result (mis-joining the
  // wrong tool would be worse than omitting the structured copy).
  const resultBlocks = content.filter(
    (b) => b.type === "tool_result" && typeof b.tool_use_id === "string",
  );
  const toolUseResult = resultBlocks.length === 1 ? msg.tool_use_result : undefined;
  const frames: SessionUpdate[] = [];
  for (const block of resultBlocks) {
    const toolUseId = block.tool_use_id as string;
    const cached = state.toolUseCache.get(toolUseId);
    if (!cached) {
      continue; // orphan tool_result (no matching tool_use) — skip
    }
    const contentMeta =
      toolUseResult !== undefined ? { tool: cached.name, result: toolUseResult } : undefined;
    const blocks = resultContentBlocks(cached.name, block.content);
    frames.push(
      toolCallUpdate(
        toolUseId,
        cached.name,
        {
          status: block.is_error ? "failed" : "completed",
          content: blocks.length > 0 ? (blocks as ToolCallUpdateFields["content"]) : undefined,
          rawOutput: rawOutputFromResult(block.content),
        },
        contentMeta,
      ),
    );
    state.toolUseCache.delete(toolUseId);
  }
  return { frames };
}

// ---- result -------------------------------------------------------------------

function bestModelContextWindow(
  msg: SdkResultMessage,
  model: string | undefined,
): number | undefined {
  const usage = msg.modelUsage;
  if (!usage) {
    return undefined;
  }
  const keys = Object.keys(usage);
  if (keys.length === 0) {
    return undefined;
  }
  // Longest common prefix to the in-flight model (so "claude-opus-4-8" matches
  // the "claude-opus-4-8[1m]" key).
  let bestKey = keys[0] as string;
  if (model !== undefined) {
    let bestLen = -1;
    for (const key of keys) {
      const len = commonPrefixLength(key, model);
      if (len > bestLen) {
        bestLen = len;
        bestKey = key;
      }
    }
  }
  return usage[bestKey]?.contextWindow;
}

function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a[i] === b[i]) {
    i++;
  }
  return i;
}

function handleResult(state: SessionState, msg: SdkResultMessage): ReduceResult {
  state.accumulated = addUsage(state.accumulated, msg.usage);
  const ctx = bestModelContextWindow(msg, state.lastAssistantModel);
  if (ctx !== undefined) {
    state.contextWindowSize = ctx;
  }
  state.stopReason = msg.stop_reason ?? state.stopReason;

  const frames = usageFrames(state, {
    cost: msg.total_cost_usd,
    meta: finalUsageMeta(msg.usage, state.lastAssistantModel, msg.total_cost_usd, msg.modelUsage),
  });
  return {
    frames,
    settle: { stopReason: state.stopReason, usage: toResponseUsage(state.accumulated) },
  };
}
