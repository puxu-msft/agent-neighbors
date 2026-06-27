import type { ClaudeEvent } from "../meta-schema.ts";

/**
 * Decode Claude events surfaced by the agent. Tier-4 events ride under a frame's
 * `_meta.claudeCode.event`; Tier-3 events arrive as `_claude/event` notifications.
 * Both are optional — a neutral client ignores them entirely.
 */

/** Read a Tier-4 event off a frame's `_meta.claudeCode.event`, if present and valid. */
export function decodeEventMeta(frame: unknown): ClaudeEvent | undefined {
  const event = (frame as { _meta?: { claudeCode?: { event?: ClaudeEvent } } } | null)?._meta
    ?.claudeCode?.event;
  return event && typeof event.kind === "string" ? event : undefined;
}

/** Read a Tier-3 event off a `_claude/event` notification's params, if valid. */
export function decodeEventNotification(params: unknown): ClaudeEvent | undefined {
  const event = (params as { event?: ClaudeEvent } | null)?.event;
  return event && typeof event.kind === "string" ? event : undefined;
}

/** A short human label for an event (e.g. for an enhanced client's activity log). */
export function renderEvent(event: ClaudeEvent): string {
  return `event(${event.kind})`;
}
