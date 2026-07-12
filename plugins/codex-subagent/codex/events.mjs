// ==VENDORED from claude-remote-3rd/codex-broker/src/codex/events.mjs; regenerate via plugins/codex-subagent/scripts/sync-core.mjs; edit the source, not this copy ==END==
/**
 * Agent-neutral normalized event model.
 *
 * The Codex app-server speaks its own notification/request vocabulary. This
 * module maps it to a small, transport-independent event shape so the
 * relationship layer never sees `codex`/`app-server` method names — a future
 * ACP (or other) driver can emit the SAME events. This is the seam that keeps
 * the core ignorant of both intercom and "subagent".
 */

/** Neutral event kinds emitted toward the relationship layer. */
export const EVENT = Object.freeze({
  THREAD_READY: "thread-ready", // { threadId }
  TURN_STARTED: "turn-started", // { turnId }
  TURN_COMPLETED: "turn-completed", // { turnId, status }
  TURN_INTERRUPTED: "turn-interrupted", // { turnId, status } — accepted local terminal transition
  MESSAGE_DELTA: "message-delta", // { text }        — streaming assistant text
  MESSAGE: "message", // { text }                    — a completed assistant message
  ITEM: "item", // { itemType, category, payload, item } — any structured item
  TOKEN_USAGE: "token-usage", // { threadId, turnId, total, contextWindow } — context pressure
  COMPACTED: "compacted", // { threadId }            — context was compacted (from a contextCompaction item)
  REQUIRES_ACTION: "requires-action", // { gateId, turnId, actionType, prompt, raw }
  GATE_CLOSED: "gate-closed", // { gateId, turnId, reason } — unified session→consumer close transition
  ERROR: "error", // { message, raw }
  RAW: "raw" // { method, params }                   — anything unclassified
});

/** Neutral action types for a requires-action gate (no method names leak). */
export const ACTION = Object.freeze({
  APPROVAL: "approval", // command / file-change approval -> { decision }
  PERMISSIONS: "permissions", // permission escalation -> { permissions, scope }
  USER_INPUT: "user-input", // request_user_input -> { answers:{ [qid]: {...} } }
  ELICITATION: "elicitation" // mcp elicitation -> { action }
});

/** 稳定内容类别标签(单一分类维度;filter 按此判定,不新增 EVENT kind)。 */
export const CATEGORY = Object.freeze({
  MESSAGE: "message", // 强制核心
  ERROR: "error", // 强制核心
  GATE: "gate", // 强制核心(走 gate map,不经 ring)
  LIFECYCLE: "lifecycle", // turn/token/compacted
  REASONING: "reasoning",
  COMMAND: "command",
  FILE_CHANGE: "file-change",
  MCP_TOOL: "mcp-tool",
  PLAN: "plan",
  TEXT: "text", // 非定向 agentMessage(无 sentinel)——工作叙述,尾部=结论
  COMPLETION: "completion" // 每 turn 结论帧(Phase 3 生产)
});

/** item.type(camelCase, ThreadItem.ts) → CATEGORY。 */
const ITEM_TYPE_CATEGORY = Object.freeze({
  reasoning: CATEGORY.REASONING,
  commandExecution: CATEGORY.COMMAND,
  fileChange: CATEGORY.FILE_CHANGE,
  mcpToolCall: CATEGORY.MCP_TOOL,
  plan: CATEGORY.PLAN
});

import { NOTIFY, SERVER_REQUEST } from "./protocol.mjs";

/**
 * Normalize a server NOTIFICATION (no reply expected) into 0..1 neutral events.
 * Returns null when the notification carries nothing the relationship needs;
 * callers may still forward it as EVENT.RAW if they want full fidelity.
 */
export function normalizeNotification(message) {
  const { method, params = {} } = message;
  switch (method) {
    case NOTIFY.THREAD_STARTED:
      return { kind: EVENT.THREAD_READY, threadId: params.threadId ?? params.thread?.id ?? null };
    case NOTIFY.TURN_STARTED:
      return { kind: EVENT.TURN_STARTED, turnId: params.turnId ?? params.turn?.id ?? null };
    case NOTIFY.TURN_COMPLETED:
      return {
        kind: EVENT.TURN_COMPLETED,
        turnId: params.turnId ?? params.turn?.id ?? null,
        status: params.turn?.status ?? params.status ?? "completed"
      };
    case NOTIFY.AGENT_MESSAGE_DELTA:
      return { kind: EVENT.MESSAGE_DELTA, text: params.delta ?? params.text ?? "" };
    case NOTIFY.ITEM_COMPLETED: {
      const item = params.item ?? {};
      if (item.type === "agentMessage") {
        return { kind: EVENT.MESSAGE, text: extractText(item) };
      }
      // A contextCompaction item is the real "context was compacted" signal —
      // the deprecated thread/compacted notification does not fire (billed-probe
      // verified). Surface it as a neutral COMPACTED event.
      if (item.type === "contextCompaction") {
        return { kind: EVENT.COMPACTED, threadId: params.threadId ?? null };
      }
      const category = ITEM_TYPE_CATEGORY[item.type] ?? null;
      return { kind: EVENT.ITEM, itemType: item.type ?? null, category, payload: extractItemPayload(item), item };
    }
    case NOTIFY.ITEM_STARTED: {
      const item = params.item ?? {};
      const category = ITEM_TYPE_CATEGORY[item.type] ?? null;
      return { kind: EVENT.ITEM, itemType: item.type ?? null, category, payload: extractItemPayload(item), item };
    }
    case NOTIFY.TOKEN_USAGE_UPDATED: {
      const u = params.tokenUsage ?? {};
      return {
        kind: EVENT.TOKEN_USAGE,
        threadId: params.threadId ?? null,
        turnId: params.turnId ?? null,
        total: u.total?.totalTokens ?? null,
        contextWindow: u.modelContextWindow ?? null
      };
    }
    case NOTIFY.ERROR:
      return { kind: EVENT.ERROR, message: params.error?.message ?? params.message ?? "codex error", raw: params };
    default:
      return { kind: EVENT.RAW, method, params };
  }
}

/**
 * Classify a server REQUEST (needs a reply) into a neutral requires-action
 * descriptor. `gateId` is the JSON-RPC message id the relationship must
 * eventually resolve. Never exposes the app-server method name upward.
 */
export function classifyServerRequest(message) {
  const { id, method, params = {} } = message;
  const actionType = actionTypeFor(method);
  return {
    kind: EVENT.REQUIRES_ACTION,
    gateId: id,
    method, // kept internal to the core for building the reply; not for relationship contract
    actionType,
    prompt: promptFor(method, params),
    raw: params
  };
}

function actionTypeFor(method) {
  switch (method) {
    case SERVER_REQUEST.COMMAND_EXECUTION_APPROVAL:
    case SERVER_REQUEST.FILE_CHANGE_APPROVAL:
      return ACTION.APPROVAL;
    case SERVER_REQUEST.PERMISSIONS_APPROVAL:
      return ACTION.PERMISSIONS;
    case SERVER_REQUEST.TOOL_REQUEST_USER_INPUT:
      return ACTION.USER_INPUT;
    case SERVER_REQUEST.MCP_ELICITATION:
      return ACTION.ELICITATION;
    default:
      return ACTION.APPROVAL;
  }
}

function promptFor(method, params) {
  switch (method) {
    case SERVER_REQUEST.COMMAND_EXECUTION_APPROVAL:
      return `Approve command: ${params.command ?? params.parsedCommand ?? "(unknown)"}`;
    case SERVER_REQUEST.FILE_CHANGE_APPROVAL:
      return `Approve file changes${params.path ? ` to ${params.path}` : ""}`;
    case SERVER_REQUEST.PERMISSIONS_APPROVAL:
      return "Approve permission escalation";
    case SERVER_REQUEST.TOOL_REQUEST_USER_INPUT:
      return params.prompt ?? params.question ?? "Codex requests input";
    case SERVER_REQUEST.MCP_ELICITATION:
      return params.message ?? "MCP server requests input";
    default:
      return "Codex requires action";
  }
}

function extractText(item) {
  if (typeof item.text === "string") return item.text;
  if (Array.isArray(item.content)) {
    return item.content.map((c) => c.text ?? "").join("");
  }
  return "";
}

/** 按 item.type 提取结构化 payload(据 v2/ThreadItem.ts 实际字段)。 */
function extractItemPayload(item) {
  switch (item.type) {
    case "reasoning":
      return {
        summary: Array.isArray(item.summary) ? item.summary : [],
        content: Array.isArray(item.content) ? item.content : []
      };
    case "commandExecution":
      return {
        command: item.command ?? "",
        cwd: item.cwd ?? null,
        status: item.status ?? null,
        exitCode: item.exitCode ?? null,
        aggregatedOutput: item.aggregatedOutput ?? null,
        durationMs: item.durationMs ?? null
      };
    case "fileChange":
      return {
        changes: Array.isArray(item.changes) ? item.changes.map((c) => ({ path: c.path, kind: c.kind, diff: c.diff })) : []
      };
    case "mcpToolCall":
      return {
        server: item.server ?? null,
        tool: item.tool ?? null,
        arguments: item.arguments ?? null,
        result: item.result ?? null,
        error: item.error ?? null,
        durationMs: item.durationMs ?? null
      };
    case "plan":
      return { id: item.id ?? null, text: item.text ?? "" };
    default:
      return {};
  }
}

// The tag a codex agentMessage prefixes to opt itself INTO CATEGORY.MESSAGE (directed
// delivery to the driver) under the sentinel-split (Phase 1). Untagged agentMessage
// text is CATEGORY.TEXT (work narration; its tail is the turn's completion text).
export const CLAUDE_SENTINEL = "⟦to-claude⟧";
export function hasSentinel(text) { return String(text ?? "").trimStart().startsWith(CLAUDE_SENTINEL); }

/** 把一个 normalized event 映射到稳定 CATEGORY(强制核心 / lifecycle / 富类别)。 */
export function categoryFor(event) {
  switch (event.kind) {
    case EVENT.MESSAGE:
      return hasSentinel(event.text) ? CATEGORY.MESSAGE : CATEGORY.TEXT;
    case EVENT.ERROR:
      return CATEGORY.ERROR;
    case EVENT.REQUIRES_ACTION:
      return CATEGORY.GATE;
    case EVENT.TURN_STARTED:
    case EVENT.TURN_COMPLETED:
    case EVENT.TOKEN_USAGE:
    case EVENT.COMPACTED:
      return CATEGORY.LIFECYCLE;
    case EVENT.ITEM:
      return event.category ?? null;
    default:
      return null;
  }
}
