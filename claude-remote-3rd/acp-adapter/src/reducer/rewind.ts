/**
 * Resolve a client-cited ACP messageId to the SDK message uuid that the Agent
 * SDK's fork/rewind levers key on (gap 8). The `messageIdToUuid` map is populated
 * by the reducer on every assistant message (`reduce.ts` handleAssistant) and
 * persists across a session's prompts. Returns the uuid, or undefined if the id is
 * unknown to this session's map (the caller may then backfill from
 * `getSessionMessages` and retry, or return an ACP resourceNotFound error).
 *
 * Pure + unit-testable; the `messageId` keys are the Anthropic `msg_…` ids the
 * client sees on `agent_message_chunk`/`agent_thought_chunk` frames.
 */
export function resolveRewindUuid(
  messageIdToUuid: ReadonlyMap<string, string>,
  messageId: string,
): string | undefined {
  return messageIdToUuid.get(messageId);
}

/** A persisted history message from `getSessionMessages` (its `message` is the
 *  raw BetaMessage-like object; shape is `unknown` on the SDK type). */
export interface SessionMessage {
  type: string;
  uuid: string;
  message: unknown;
  parent_tool_use_id?: string | null;
}

/** One entry in the per-session message index (gap-8 "record all the ids"). */
export interface MessageIndexEntry {
  /** The ACP messageId a client sees (assistant: the Anthropic `msg_…`; else the SDK uuid). */
  acpMessageId: string;
  /** The SDK message uuid the rewind levers key on (`resumeSessionAt` wants assistant; `rewindFiles` wants user). */
  uuid: string;
  role: "user" | "assistant";
}

/** A complete per-session message index: every user + assistant id, in order, and a
 *  by-ACP-id lookup. The assistant subset is the `resolveRewindUuid` projection; the
 *  user subset is what a future `rewindFiles` (Phase 4) needs (a user-message uuid). */
export interface MessageIndex {
  byAcpId: Map<string, MessageIndexEntry>;
  order: MessageIndexEntry[];
}

/** The ACP messageId for a persisted message — the Anthropic `msg_…` for assistant
 *  turns (so it matches the live `agent_message_chunk.messageId`), else the SDK uuid.
 *  Mirrors the reducer's `messageIdForGrouping`. */
export function messageIdOf(m: {
  type?: string;
  uuid?: string;
  message?: unknown;
}): string | undefined {
  if (m.type === "assistant") {
    const id = (m.message as { id?: unknown } | null | undefined)?.id;
    if (typeof id === "string" && id.length > 0) {
      return id;
    }
  }
  return typeof m.uuid === "string" ? m.uuid : undefined;
}

/**
 * Build the complete per-session message index from a persisted transcript
 * (`getSessionMessages`), recording BOTH user and assistant ids → uuids (gap-8
 * "record all the ids"). System messages carry no addressable turn id and are
 * skipped. Pure + unit-testable.
 */
export function buildMessageIndex(messages: ReadonlyArray<SessionMessage>): MessageIndex {
  const index: MessageIndex = { byAcpId: new Map(), order: [] };
  for (const m of messages) {
    if (m.type !== "user" && m.type !== "assistant") {
      continue;
    }
    const acpMessageId = messageIdOf(m);
    if (acpMessageId === undefined || typeof m.uuid !== "string") {
      continue;
    }
    const entry: MessageIndexEntry = { acpMessageId, uuid: m.uuid, role: m.type };
    index.byAcpId.set(acpMessageId, entry);
    index.order.push(entry);
  }
  return index;
}

/** The SDK user-message uuid for a client-cited ACP messageId (what `rewindFiles`
 *  needs), or undefined. The index records these from the persisted transcript. */
export function userUuidForMessageId(index: MessageIndex, messageId: string): string | undefined {
  const entry = index.byAcpId.get(messageId);
  return entry?.role === "user" ? entry.uuid : undefined;
}

/**
 * Adapt a persisted `SessionMessage` to the `SdkMessage` shape the reducer consumes
 * on the live path, so `loadSession` can replay history through the same `reduce()`
 * (no model re-run). History carries no `stream_event`s / `result` / `tool_use_result`,
 * so structured-content `_meta` is absent on replay (the rawOutput floor remains) —
 * a documented divergence (R7).
 */
export function sessionMessageToSdk(sm: SessionMessage): unknown {
  return {
    type: sm.type,
    uuid: sm.uuid,
    parent_tool_use_id: sm.parent_tool_use_id ?? null,
    message: sm.message,
  };
}

/**
 * The plain text of a USER history message (a past prompt), or undefined if it is a
 * tool-result message (which the reducer maps to a tool_call_update). Used by the
 * replay loop to inject a `user_message_chunk` the reducer never emits (the MUST-FIX
 * so a loaded session shows its user turns).
 */
export function userMessageText(sm: SessionMessage): string | undefined {
  if (sm.type !== "user") {
    return undefined;
  }
  const content = (sm.message as { content?: unknown } | null | undefined)?.content;
  if (typeof content === "string") {
    return content.length > 0 ? content : undefined;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  // A message carrying any tool_result is a tool turn (reducer handles it), not a prompt.
  if (content.some((b) => (b as { type?: string })?.type === "tool_result")) {
    return undefined;
  }
  const text = content
    .filter((b) => (b as { type?: string })?.type === "text")
    .map((b) => (b as { text?: unknown }).text)
    .filter((t): t is string => typeof t === "string")
    .join("");
  return text.length > 0 ? text : undefined;
}
