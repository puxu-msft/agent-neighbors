import type { PartialMaEvent } from "./types";

/** The SDK's error retry_status discriminant (events.d.ts BetaManagedAgentsUnknownError.retry_status):
 *  the ONLY three values — there is NO informational variant (that is what `session.notice` is for). */
export type RetryStatus = "terminal" | "exhausted" | "retrying";

/**
 * A GENUINE, SDK-faithful `session.error` (events.d.ts BetaManagedAgentsSessionErrorEvent):
 *   `{ type:"session.error", error:{ type:"unknown_error", message, retry_status:{ type } } }`.
 * The official SDK's SSE decoder deserializes exactly this shape; a bare `.message` is NOT it.
 * id + processed_at are stamped downstream (cloud Session.emit / codex driver emit / makeEmit) — the
 * partial deliberately omits them (the sink owns them). Default `terminal` = a hard failure that ends
 * the session; use `exhausted`/`retrying` ONLY when a site is genuinely retry-blocked-but-not-yet-dead.
 *
 * INVARIANT (honest-over-uniform): a note whose session CONTINUES (emits `session.status_running`)
 * must NOT use this — every `retry_status` value would falsely signal impairment for a living session.
 * Use `sessionNotice` for those.
 */
export function sessionError(message: string, retry: RetryStatus = "terminal"): PartialMaEvent {
  return { type: "session.error", error: { type: "unknown_error", message, retry_status: { type: retry } } };
}

/**
 * An ma-specific INFORMATIONAL `session.notice` — NOT in the SDK event union (an acknowledged,
 * documented deviation like the existing ma-specific `session.reawaken_fresh`). It carries a note
 * that does NOT change SessionStatus and does NOT signal impairment: the session lives on. Covers
 * skills-materialization notes AND the codex gate-expired safe-default. `notice` is a category tag;
 * `opts` folds in any payload (reason/detail/message). id + processed_at stamped downstream.
 */
export function sessionNotice(notice: string, opts?: Record<string, unknown>): PartialMaEvent {
  return { type: "session.notice", notice, ...(opts ?? {}) };
}
