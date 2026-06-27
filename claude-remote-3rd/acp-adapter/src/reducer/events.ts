import type { SdkSystemMessage } from "./types.ts";
import type { ClaudeEvent } from "../meta-schema.ts";

// Classification of dropped `system` subtypes the fork surfaces (gap 4/6/7).
//
//  - Tier 4 (user-relevant): a gated agent_message_chunk so neutral clients see a
//    chat line, PLUS the structured event under the chunk's _meta.claudeCode.event.
//  - Tier 3 (_meta-only): a standalone `_claude/event` notification — invisible to
//    neutral clients (no chat spam), structured for enhanced clients.
//
// Subtypes handled elsewhere (init/status/session_state_changed/compaction/
// local_command_output/...) and adapter-internal ones (worker_shutting_down) are
// `none` — not surfaced as events.

/** User-relevant subtypes → Tier 4 (gated chunk + _meta). */
const TIER4 = new Set(["notification", "mirror_error", "rate_limit_event", "rate_limit"]);

/** `_meta`-only surfaced subtypes → Tier 3 (`_claude/event` notification). */
const TIER3 = new Set([
  "api_retry",
  "plugin_install",
  "model_refusal_fallback",
  "thinking_tokens",
  "hook_started",
  "hook_progress",
  "hook_response",
  "files_persisted",
  "task_started",
  "task_progress",
  "task_completed",
  "task_notification",
]);

export type EventTier = "tier4" | "tier3" | "none";

export function eventTier(subtype: string): EventTier {
  if (TIER4.has(subtype)) {
    return "tier4";
  }
  if (TIER3.has(subtype)) {
    return "tier3";
  }
  return "none";
}

/** Normalize the wire subtype to the surfaced event kind. */
export function eventKind(subtype: string): string {
  return subtype === "rate_limit_event" ? "rate_limit" : subtype;
}

const ENVELOPE = new Set(["type", "subtype", "uuid", "session_id", "parent_tool_use_id"]);

/** The event `data`: every non-envelope field of the system message. */
export function eventData(msg: SdkSystemMessage): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(msg)) {
    if (!ENVELOPE.has(key)) {
      data[key] = value;
    }
  }
  return data;
}

export function toEvent(msg: SdkSystemMessage): ClaudeEvent {
  return { kind: eventKind(msg.subtype), data: eventData(msg) };
}

function asText(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value === "object" && "message" in value) {
    const m = (value as { message?: unknown }).message;
    return typeof m === "string" ? m : undefined;
  }
  return undefined;
}

/**
 * The user-facing chat line for a Tier-4 event. `mirror_error` is a data-loss
 * warning the stock swallows; the others surface their message.
 */
export function userEventText(msg: SdkSystemMessage): string {
  switch (msg.subtype) {
    case "mirror_error":
      return "⚠️ Claude could not save this session's history (mirror_error) — recent messages may be lost.";
    case "notification":
      return (
        asText(msg.message) ??
        asText((msg as Record<string, unknown>).notification) ??
        "Notification"
      );
    case "rate_limit_event":
    case "rate_limit":
      return `⚠️ Rate limit reached${asText(msg.message) ? `: ${asText(msg.message)}` : ""}.`;
    default:
      return "";
  }
}
