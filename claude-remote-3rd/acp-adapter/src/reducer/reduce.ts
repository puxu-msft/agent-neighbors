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
import type { ClaudeSubagentMeta, ClaudeUsageMeta } from "../meta-schema.ts";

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

  // Subagent-scoped system events (parent_tool_use_id != null) are not surfaced as
  // their own frames — their relevant content reaches clients via the parent Task
  // tool_call/result. (The top-level task_* events below ARE surfaced.)
  if (msg.parent_tool_use_id !== null && msg.parent_tool_use_id !== undefined) {
    return NONE;
  }

  // gap 5: task_started (top-level; `tool_use_id` = the Task tool_use id) carries
  // the subagent's {task_id, subagent_type} — record it so subagent-originated tool
  // frames can be tagged with `_meta.claudeCode.subagent`. Falls through to surface.
  if (msg.subtype === "task_started") {
    recordTaskStarted(state, msg);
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
      // Only a TOP-LEVEL message_start updates the turn model (mirrors handleAssistant's
      // `if (!subagent)` guard) — a subagent's message_start must not clobber the main
      // agent's model, which now rides the settle for telemetry (§4). A subagent may run a
      // different model; without this guard its model could leak into the turn record.
      if (topLevel) {
        state.lastAssistantModel = event.message?.model;
      }
      return {
        frames: usageFrames(state, {
          meta: midStreamUsageMeta(state.lastAssistant, state.lastAssistantModel),
        }),
      };
    }
    case "content_block_start":
      return handleContentBlockStart(
        state,
        event.index,
        event.content_block,
        msg.parent_tool_use_id,
      );
    case "content_block_delta":
      return handleContentBlockDelta(state, event.index, event.delta, msg.parent_tool_use_id);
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
  parentToolUseId?: string | null,
): ReduceResult {
  if (!block) {
    return NONE;
  }
  // gap 5: drop streamed subagent prose (consistent with handleAssistant, which
  // drops consolidated subagent text/thinking) — otherwise it would leak as a
  // top-level chunk misattributed to the main agent. Tool blocks still surface.
  const fromSubagent = parentToolUseId !== null && parentToolUseId !== undefined;
  if (block.type === "text") {
    if (fromSubagent) {
      return NONE;
    }
    const text = block.text ?? "";
    streamedSlot(state, index, "text").text += text;
    return { frames: [agentMessageChunk(text, state.currentStreamMessageId)] };
  }
  if (block.type === "thinking") {
    if (fromSubagent) {
      return NONE;
    }
    const text = block.thinking ?? "";
    streamedSlot(state, index, "thinking").text += text;
    return text.length > 0
      ? { frames: [agentThoughtChunk(text, state.currentStreamMessageId)] }
      : NONE;
  }
  if (block.type === "tool_use") {
    return { frames: emitToolUse(state, block, parentToolUseId) };
  }
  return NONE;
}

/**
 * Emit the tool_use frame: first encounter of a tool_use id → tool_call (pending);
 * a later encounter (the consolidated assistant message with full input) → a
 * refining tool_call_update. Keyed by tool_use id via toolUseCache. `parentToolUseId`
 * (set for subagent-originated tool_uses) tags the frame with `_meta.claudeCode.subagent`.
 */
function emitToolUse(
  state: SessionState,
  block: AnthropicContentBlock,
  parentToolUseId?: string | null,
): SessionUpdate[] {
  const id = block.id;
  if (id === undefined) {
    return [];
  }
  const name = block.name ?? "";
  const input = (block.input ?? {}) as Record<string, unknown>;
  const info = toolInfoFromToolUse({ name, input }, state.cwd);

  // gap 5: if this tool_use IS a Task spawn, remember its agentType for tagging the
  // subagent's inner tool calls. Merge non-destructively — the Task fires emitToolUse
  // twice (empty-input stream start, then full-input consolidated), so a later pass
  // must not erase a known agentType (and task_started may have already set taskId).
  if ((name === "Agent" || name === "Task") && typeof input.subagent_type === "string") {
    const prev = state.subagentParents.get(id) ?? {};
    state.subagentParents.set(id, { agentType: input.subagent_type, taskId: prev.taskId });
  }

  const subagent = subagentTag(state, parentToolUseId);
  if (state.toolUseCache.has(id)) {
    state.toolUseCache.set(id, { name, input, subagent });
    return [
      toolCallUpdate(id, name, {
        rawInput: input,
        title: info.title,
        kind: info.kind,
        content: info.content,
        locations: info.locations,
        subagent,
      }),
    ];
  }
  state.toolUseCache.set(id, { name, input, subagent });
  return [toolCall(id, name, info, input, subagent)];
}

/** Build the subagent provenance tag for a tool_use whose parent is a Task (gap 5).
 *  agentType/taskId come from the recorded parent map (best-effort). */
function subagentTag(
  state: SessionState,
  parentToolUseId?: string | null,
): ClaudeSubagentMeta | undefined {
  if (parentToolUseId === null || parentToolUseId === undefined) {
    return undefined;
  }
  const parent = state.subagentParents.get(parentToolUseId);
  return { parentToolUseId, agentType: parent?.agentType, taskId: parent?.taskId };
}

/** Record a subagent's {taskId, agentType} from a top-level task_started system
 *  message (keyed by its Task `tool_use_id`). Non-destructive merge (no `any`). */
function recordTaskStarted(state: SessionState, msg: SdkSystemMessage): void {
  const toolUseId = msg.tool_use_id;
  if (typeof toolUseId !== "string") {
    return;
  }
  const prev = state.subagentParents.get(toolUseId) ?? {};
  state.subagentParents.set(toolUseId, {
    taskId: typeof msg.task_id === "string" ? msg.task_id : prev.taskId,
    agentType: typeof msg.subagent_type === "string" ? msg.subagent_type : prev.agentType,
  });
}

function rawOutputFromResult(content: unknown): unknown {
  // The stock sets rawOutput to the RAW tool_result.content (a string for text, the
  // raw block array for an image — read-image.acp.json frame 2). Pass it through.
  return content;
}

type ImageContentBlock = {
  type: "content";
  content: { type: "image"; data: string; mimeType: string };
};
type ResourceContentBlock = {
  type: "content";
  content: { type: "resource"; resource: { uri: string; mimeType: string; text: string } };
};
/** A native ACP `resource_link` (ContentBlock variant; requires name + uri). Used to
 *  surface web_search results structurally (enhancement — see resultContentBlocks). */
type ResourceLinkContentBlock = {
  type: "content";
  content: { type: "resource_link"; uri: string; name: string; title?: string };
};
type ResultContentBlock = TextContentBlock | ImageContentBlock | ResourceLinkContentBlock;

type TextContentBlock = { type: "content"; content: { type: "text"; text: string } };

/**
 * Reproduce the stock's tool_result → ACP `content[]` blocks (what a neutral
 * client renders), so it isn't only in rawOutput. Write/Edit emit none (the
 * stock's diff comes from a PostToolUse hook). Handles TEXT (the common case),
 * base64 IMAGE blocks (Read on an image → native ACP `image`), and web_search
 * results (→ native `resource_link`, see below). `isError` fences text in plain
 * ``` (stock parity, refs/claude-agent-acp tools.ts:647). The lossless structured
 * copy is always preserved under `_meta.claudeCode.content`; unmapped block types
 * fall back to the rawOutput floor.
 *
 * Fidelity note: is_error is REAL-WIRE VERIFIED (golden fixture `is-error`, a real
 * failing-Read turn captured on claude 2.1.186 via scenarios/enrichment-smoke.ts →
 * test/content.test.ts). web_search's resource_link mapping is unit-tested but DORMANT:
 * it fires ONLY for the first-party Anthropic `web_search` SERVER tool (which emits
 * `web_search_result` blocks that bypass the MCP bridge), which the adapter does not
 * provision (option C — Anthropic-billed). The shipped built-in web_search tool (方案 2,
 * docs/web-search/design.md) does NOT use this path: a PoC proved Claude Code's MCP
 * bridge FLATTENS every MCP result block to text (exp/websearch-poc/), so that tool
 * delivers markdown TEXT, not `resource_link`. This mapping therefore stays reserved for
 * the future server-tool path. Shape is from WebSearchResultBlock + reviewed.
 */
function resultContentBlocks(
  toolName: string,
  content: unknown,
  isError: boolean,
): ResultContentBlock[] {
  if (toolName === "Write" || toolName === "Edit") {
    return [];
  }
  const blocks = Array.isArray(content)
    ? content
    : [{ type: "text", text: typeof content === "string" ? content : "" }];
  const out: ResultContentBlock[] = [];
  for (const b of blocks) {
    if (!b || typeof b !== "object") {
      continue;
    }
    const type = (b as { type?: string }).type;
    if (type === "text") {
      const text = (b as { text?: unknown }).text;
      if (typeof text === "string") {
        // is_error → plain ``` fences (stock parity). Otherwise Bash/terminal output is
        // fenced as ```console (read-image.acp.json Bash frame); rawOutput stays raw.
        const rendered = isError
          ? "```\n" + text + "\n```"
          : toolName === "Bash"
            ? "```console\n" + text + "\n```"
            : text;
        out.push({ type: "content", content: { type: "text", text: rendered } });
      }
      continue;
    }
    if (type === "web_search_result") {
      // web_search ENHANCEMENT (designed divergence; the stock flattens each result to
      // a one-line `${title} (${url})` text — tools.ts:693): emit a native ACP
      // `resource_link` so neutral clients get a structured, addressable link. The raw
      // text stays under rawOutput/_meta as the floor, so nothing is lost.
      const url = (b as { url?: unknown }).url;
      const title = (b as { title?: unknown }).title;
      if (typeof url === "string") {
        const name = typeof title === "string" && title.length > 0 ? title : url;
        out.push({
          type: "content",
          content: {
            type: "resource_link",
            uri: url,
            name,
            ...(typeof title === "string" && title.length > 0 ? { title } : {}),
          },
        });
      }
      continue;
    }
    if (type === "image") {
      // Stock PATH-A parity: a base64 image block → native ACP `image`
      // ({data, mimeType} from the block's `source`). url/file sources have no
      // fixture and fall back to text (handled by the result staying in rawOutput).
      const source = (b as { source?: { type?: string; data?: unknown; media_type?: unknown } })
        .source;
      if (
        source &&
        source.type === "base64" &&
        typeof source.data === "string" &&
        typeof source.media_type === "string"
      ) {
        out.push({
          type: "content",
          content: { type: "image", data: source.data, mimeType: source.media_type },
        });
      }
    }
  }
  return out;
}

/**
 * WebFetch → native ACP `resource` (Stage 3.2 enhancement; DIVERGES from stock,
 * which flattens to a one-line text block). Sourced from the structured
 * tool_use_result `{url, result}`; `mimeType:"text/markdown"` because the SDK's
 * `result` is the page rendered to markdown. Returns undefined for any other
 * tool or shape (→ caller keeps the stock text blocks).
 */
function webFetchResource(
  toolName: string,
  toolUseResult: unknown,
): ResourceContentBlock | undefined {
  if (toolName !== "WebFetch") {
    return undefined;
  }
  const r = toolUseResult as { url?: unknown; result?: unknown } | undefined;
  if (typeof r?.url !== "string" || typeof r?.result !== "string") {
    return undefined;
  }
  return {
    type: "content",
    content: {
      type: "resource",
      resource: { uri: r.url, mimeType: "text/markdown", text: r.result },
    },
  };
}

function handleContentBlockDelta(
  state: SessionState,
  index: number | undefined,
  delta: SdkStreamEvent["event"]["delta"],
  parentToolUseId?: string | null,
): ReduceResult {
  if (!delta) {
    return NONE;
  }
  // gap 5: drop streamed subagent prose deltas (same rationale as the block start).
  if (parentToolUseId !== null && parentToolUseId !== undefined) {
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
      for (const frame of emitToolUse(state, block, msg.parent_tool_use_id)) {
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
    const baseBlocks = resultContentBlocks(cached.name, block.content, block.is_error === true);
    // WebFetch ENHANCEMENT (Stage 3.2 designed divergence): when the structured
    // tool_use_result carries {url, result}, REPLACE the flattened text with a
    // native ACP `resource` so neutral clients render it structurally. rawOutput
    // keeps the stock text either way (the neutral floor), so nothing is lost.
    const resource = webFetchResource(cached.name, toolUseResult);
    const blocks: Array<ResultContentBlock | ResourceContentBlock> = resource
      ? [resource]
      : baseBlocks;
    frames.push(
      toolCallUpdate(
        toolUseId,
        cached.name,
        {
          status: block.is_error ? "failed" : "completed",
          content: blocks.length > 0 ? (blocks as ToolCallUpdateFields["content"]) : undefined,
          rawOutput: rawOutputFromResult(block.content),
          subagent: cached.subagent, // gap 5: tag the completed update from the cache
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
    settle: {
      stopReason: state.stopReason,
      usage: toResponseUsage(state.accumulated),
      costUsd: msg.total_cost_usd,
      model: state.lastAssistantModel,
      numTurns: msg.num_turns,
    },
  };
}
