import type { ClaudeSteeredMeta } from "../meta-schema.ts";

/**
 * Decode the steer provenance (Phase E) on a superseded turn's `PromptResponse`. A
 * `session/prompt` that arrives while a turn is in flight is pushed onto the live
 * input; when `claude` merges it (mid-tool steer) the earlier turn is superseded and
 * settles the standard wire `stopReason: "cancelled"` plus this meta — so an enhanced
 * client can tell "steered by a follow-up" apart from a plain user cancel, and link to
 * the superseding turn via `byPromptUuid` / `bySessionMessageId`. Returns undefined
 * unless `_meta.claudeCode.steered.steered === true`; keeps only the known link fields
 * (drops extras / non-string values, emits no undefined keys) so a consumer can
 * `===`/`toEqual` it cleanly.
 */
export function decodeSteered(response: unknown): ClaudeSteeredMeta | undefined {
  const s = (response as { _meta?: { claudeCode?: { steered?: ClaudeSteeredMeta } } } | null)?._meta
    ?.claudeCode?.steered;
  if (!s || s.steered !== true) {
    return undefined;
  }
  return {
    steered: true,
    ...(typeof s.byPromptUuid === "string" ? { byPromptUuid: s.byPromptUuid } : {}),
    ...(typeof s.bySessionMessageId === "string"
      ? { bySessionMessageId: s.bySessionMessageId }
      : {}),
  };
}

/** Whether a `PromptResponse` was settled by being steered/superseded. */
export function isSteeredResponse(response: unknown): boolean {
  return decodeSteered(response) !== undefined;
}
