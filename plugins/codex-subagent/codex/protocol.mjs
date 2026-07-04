// ==VENDORED from claude-remote-3rd/codex-broker/src/codex/protocol.mjs; regenerate via plugins/codex-subagent/scripts/sync-core.mjs; edit the source, not this copy ==END==
/**
 * Codex app-server JSON-RPC protocol — pure constants + param/response builders.
 *
 * No I/O. Encodes the wire contract confirmed in Phase 0 via
 * `codex app-server generate-json-schema --experimental` (see ./.generated/).
 *
 * Method + notification names are the v2 app-server protocol. Only the subset
 * this broker drives is named here; the transport can still call any method.
 */

// ---- client -> server request methods --------------------------------------

export const METHOD = Object.freeze({
  INITIALIZE: "initialize",
  THREAD_START: "thread/start",
  THREAD_RESUME: "thread/resume",
  THREAD_NAME_SET: "thread/name/set",
  THREAD_COMPACT: "thread/compact/start",
  TURN_START: "turn/start",
  TURN_STEER: "turn/steer",
  TURN_INTERRUPT: "turn/interrupt"
});

// ---- server -> client request methods (we MUST answer these) ----------------
// Envelopes confirmed from generated schema (Phase 0 probe b).

export const SERVER_REQUEST = Object.freeze({
  COMMAND_EXECUTION_APPROVAL: "item/commandExecution/requestApproval",
  FILE_CHANGE_APPROVAL: "item/fileChange/requestApproval",
  PERMISSIONS_APPROVAL: "item/permissions/requestApproval",
  TOOL_REQUEST_USER_INPUT: "item/tool/requestUserInput",
  MCP_ELICITATION: "mcpServer/elicitation/request"
});

const SERVER_REQUEST_METHODS = new Set(Object.values(SERVER_REQUEST));

export function isServerRequestMethod(method) {
  return SERVER_REQUEST_METHODS.has(method);
}

// ---- server -> client notification methods (streamed output) ----------------
// The turn-lifecycle subset the session state machine reacts to. Everything
// else flows through unclassified as a raw notification event.

export const NOTIFY = Object.freeze({
  THREAD_STARTED: "thread/started",
  THREAD_NAME_UPDATED: "thread/name/updated",
  TOKEN_USAGE_UPDATED: "thread/tokenUsage/updated",
  TURN_STARTED: "turn/started",
  TURN_COMPLETED: "turn/completed",
  ITEM_STARTED: "item/started",
  ITEM_COMPLETED: "item/completed",
  AGENT_MESSAGE_DELTA: "item/agentMessage/delta",
  ERROR: "error"
});

// ---- capabilities -----------------------------------------------------------
// experimentalApi:true gates turn/steer; optOutNotificationMethods MUST stay
// empty so the delta streams the app-server transport was chosen to preserve
// are not dropped (the plugin default opts all four out — see plan M1).

export const BROKER_CAPABILITIES = Object.freeze({
  experimentalApi: true,
  requestAttestation: false,
  optOutNotificationMethods: []
});

export const BROKER_CLIENT_INFO = Object.freeze({
  title: "codex-broker",
  name: "codex-broker",
  version: "0.1.0"
});

// ---- request param builders -------------------------------------------------

/** A single text UserInput element (the common case). */
export function textInput(text) {
  return [{ type: "text", text }];
}

export function initializeParams(overrides = {}) {
  return {
    clientInfo: overrides.clientInfo ?? BROKER_CLIENT_INFO,
    capabilities: overrides.capabilities ?? BROKER_CAPABILITIES
  };
}

/**
 * turn/start on an idle thread. Per-turn overrides (cwd/sandboxPolicy/
 * approvalPolicy) are optional and pass through when provided.
 */
export function turnStartParams({ threadId, input, cwd, sandboxPolicy, approvalPolicy }) {
  const params = { threadId, input: normalizeInput(input) };
  if (cwd != null) params.cwd = cwd;
  if (sandboxPolicy != null) params.sandboxPolicy = sandboxPolicy;
  if (approvalPolicy != null) params.approvalPolicy = approvalPolicy;
  return params;
}

/**
 * turn/steer injects into a RUNNING turn. `expectedTurnId` is a required
 * precondition: the request fails when it does not match the active turn.
 */
export function turnSteerParams({ threadId, expectedTurnId, input }) {
  if (!expectedTurnId) {
    throw new Error("turn/steer requires expectedTurnId (the active turn id).");
  }
  return { threadId, expectedTurnId, input: normalizeInput(input) };
}

export function turnInterruptParams({ threadId, turnId }) {
  return { threadId, turnId };
}

/**
 * thread/resume params. `threadId` is the primary re-attach key (verified to
 * re-attach a prior-process rollout with context intact). `path`/`cwd` are
 * optional fallbacks, only forwarded when provided — a stale path could make an
 * explicit-path resume fail where threadId-only succeeds, so callers should not
 * send them unless Codex is known to need path-based location.
 */
export function threadResumeParams({ threadId, path, cwd } = {}) {
  if (!threadId) throw new Error("thread/resume requires a threadId.");
  const params = { threadId };
  if (path != null) params.path = path;
  if (cwd != null) params.cwd = cwd;
  return params;
}

/**
 * thread/name/set params. Names the thread on the app-server so `codex resume`
 * and other clients see a meaningful label (the broker uses the bound parent's
 * alias). Best-effort at the call site — a naming failure must never break the
 * thread.
 */
export function threadNameSetParams({ threadId, name }) {
  if (!threadId) throw new Error("thread/name/set requires a threadId.");
  return { threadId, name: String(name ?? "") };
}

/**
 * thread/compact/start params. Compaction runs as its OWN turn (non-steerable —
 * NonSteerableTurnKind = "review" | "compact"). The app-server also auto-compacts
 * on its own; the broker's manual trigger is opt-in / threshold-driven. Response
 * is `{}` (ThreadCompactStartResponse = Record<string,never>). The completion
 * signal is a `contextCompaction` ThreadItem, NOT the deprecated `thread/compacted`
 * notification (billed-probe verified it does not fire).
 */
export function threadCompactParams({ threadId }) {
  if (!threadId) throw new Error("thread/compact/start requires a threadId.");
  return { threadId };
}

function normalizeInput(input) {
  if (typeof input === "string") return textInput(input);
  if (Array.isArray(input)) return input;
  throw new Error("input must be a string or a UserInput[] array.");
}

// ---- server-request response builders ---------------------------------------
// Result payloads for answering Codex's server->client requests. The safe
// defaults are used by the held-gate timeout / parent-DEAD path (plan H4):
// "decline" denies but lets the turn continue ("cancel" would abort the turn).

export function approvalResult(decision = "decline") {
  return { decision };
}

/** Empty profile = grant nothing. */
export function permissionsResult(permissions = {}, scope = "turn") {
  return { permissions, scope };
}

/** answers: { [questionId]: string[] }. Empty object = no answers. */
export function userInputResult(answers = {}) {
  const wrapped = {};
  for (const [id, list] of Object.entries(answers)) {
    wrapped[id] = { answers: Array.isArray(list) ? list : [list] };
  }
  return { answers: wrapped };
}

export function elicitationResult(action = "decline", content = null) {
  const result = { action };
  if (content != null) result.content = content;
  return result;
}

/**
 * Safe-default response for any server-request method, by kind. Used when no
 * relationship handler answers in time.
 */
export function safeDefaultResponse(method) {
  switch (method) {
    case SERVER_REQUEST.COMMAND_EXECUTION_APPROVAL:
    case SERVER_REQUEST.FILE_CHANGE_APPROVAL:
      return approvalResult("decline");
    case SERVER_REQUEST.PERMISSIONS_APPROVAL:
      return permissionsResult({}, "turn");
    case SERVER_REQUEST.TOOL_REQUEST_USER_INPUT:
      return userInputResult({});
    case SERVER_REQUEST.MCP_ELICITATION:
      return elicitationResult("decline");
    default:
      return null;
  }
}
