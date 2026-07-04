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
  MESSAGE_DELTA: "message-delta", // { text }        — streaming assistant text
  MESSAGE: "message", // { text }                    — a completed assistant message
  ITEM: "item", // { itemType, item }                — any structured item
  TOKEN_USAGE: "token-usage", // { threadId, turnId, total, contextWindow } — context pressure
  COMPACTED: "compacted", // { threadId }            — context was compacted (from a contextCompaction item)
  REQUIRES_ACTION: "requires-action", // { gateId, actionType, prompt, raw }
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
      return { kind: EVENT.ITEM, itemType: item.type ?? null, item };
    }
    case NOTIFY.ITEM_STARTED: {
      const item = params.item ?? {};
      return { kind: EVENT.ITEM, itemType: item.type ?? null, item };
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
