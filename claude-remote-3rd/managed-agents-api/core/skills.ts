// Pure skill-reference helpers for the Managed Agents `skills` array (spec A / ADR-040).
//
// An agent's `skills` is an array of REFERENCES (never inline content), max 20. Two ref shapes ride the
// wire (agent create uses `managed-agents-2026-04-01`):
//
//   { type: "anthropic", skill_id: "xlsx" }                              // pre-built doc skill; skill_id = the NAME
//   { type: "custom",    skill_id: "skill_abc123", version: "latest" }   // org skill from the Skills API
//
// `version` on a custom ref is `"latest"` OR an opaque epoch-timestamp STRING (e.g. "1759178010641129" —
// NOT a plain integer). This module ONLY classifies + normalizes the refs; filesystem materialization is
// layered on top later (Task 1.2+). Nothing here touches the fs or throws — junk is tolerated into `invalid`.

/** The SDK's documented per-agent cap. A faithful backend rejects a create declaring more (spec §5 SK8). */
export const MAX_SKILLS = 20;

/** A resolved anthropic skill reference (a pre-built doc skill named by `skill_id`). */
export type AnthropicSkillRef = { skill_id: string };

/** A resolved custom skill reference (a Skills-API skill; `version` = "latest" or an opaque version-id string). */
export type CustomSkillRef = { skill_id: string; version?: string };

/** Either resolved ref shape. */
export type SkillRef = AnthropicSkillRef | CustomSkillRef;

/** The classification of a raw `skills` array: the two well-formed buckets + everything malformed/unknown
 *  surfaced (never swallowed) into `invalid` so a caller can honestly report the skipped entries. */
export type ParsedSkillRefs = {
  anthropic: AnthropicSkillRef[];
  custom: CustomSkillRef[];
  invalid: unknown[];
};

const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** Classify each element of a raw `skills` array by its `type` discriminator, in declared order:
 *  - `type:"anthropic"` with a non-empty string `skill_id` → `anthropic`;
 *  - `type:"custom"` with a non-empty string `skill_id` (and, if present, a string `version`) → `custom`;
 *  - anything else (non-object, unknown `type`, missing/non-string `skill_id`, non-string `version`) → `invalid`.
 *  NEVER throws — tolerates arbitrary junk (the input is `unknown[]` off the wire). */
export function parseSkillRefs(raw: unknown[]): ParsedSkillRefs {
  const out: ParsedSkillRefs = { anthropic: [], custom: [], invalid: [] };
  if (!Array.isArray(raw)) return out;
  for (const el of raw) {
    // Only plain objects carry a ref; null / arrays / primitives are junk.
    if (el === null || typeof el !== "object" || Array.isArray(el)) { out.invalid.push(el); continue; }
    const r = el as Record<string, unknown>;
    if (r.type === "anthropic") {
      if (isNonEmptyString(r.skill_id)) out.anthropic.push({ skill_id: r.skill_id });
      else out.invalid.push(el);
      continue;
    }
    if (r.type === "custom") {
      if (!isNonEmptyString(r.skill_id)) { out.invalid.push(el); continue; }
      // `version` is optional; if present it MUST be a string (an opaque version-id or "latest"). A present
      // non-string version is malformed — surface the whole ref rather than silently dropping the version
      // (which could resolve to the wrong tree). `never-swallow-errors`.
      if (r.version === undefined) { out.custom.push({ skill_id: r.skill_id }); continue; }
      if (typeof r.version === "string") { out.custom.push({ skill_id: r.skill_id, version: r.version }); continue; }
      out.invalid.push(el);
      continue;
    }
    out.invalid.push(el); // unknown or missing `type`
  }
  return out;
}
