import type { ClaudeUsageMeta } from "../meta-schema.ts";

/**
 * Reference client helper for the `_meta.claudeCode.usage` enrichment. Generic —
 * any ACP client can adopt it to light up the rich usage/cost the stock adapter
 * drops. It only READS `_meta`; a neutral client that ignores `_meta` is
 * unaffected, and this helper degrades to `undefined` when the enrichment is
 * absent.
 */

/** Read the usage enrichment off a usage_update frame, if present. */
export function decodeUsageMeta(frame: unknown): ClaudeUsageMeta | undefined {
  const meta = (frame as { _meta?: { claudeCode?: { usage?: ClaudeUsageMeta } } } | null)?._meta;
  return meta?.claudeCode?.usage;
}

/** All usage enrichments across a turn's frames, in order. */
export function collectUsage(frames: ReadonlyArray<unknown>): ClaudeUsageMeta[] {
  const out: ClaudeUsageMeta[] = [];
  for (const frame of frames) {
    const usage = decodeUsageMeta(frame);
    if (usage) {
      out.push(usage);
    }
  }
  return out;
}

function renderPerModel(perModel: Record<string, unknown> | undefined): string {
  if (!perModel) {
    return "";
  }
  return Object.entries(perModel)
    .map(([model, u]) => {
      const cost = u && typeof u === "object" ? (u as { costUSD?: number }).costUSD : undefined;
      return cost !== undefined ? `${model} $${cost}` : model;
    })
    .join(", ");
}

/** Format a single usage enrichment as a one-line human summary. */
export function renderUsage(meta: ClaudeUsageMeta): string {
  const tokens = `in ${meta.input_tokens} out ${meta.output_tokens} cache r${meta.cache_read_input_tokens}/w${meta.cache_creation_input_tokens}`;
  if (!meta.final) {
    return `usage(stream) ${tokens}`;
  }
  const parts = [`usage(final) ${tokens}`];
  if (meta.total_cost_usd !== undefined) {
    parts.push(`cost $${meta.total_cost_usd}`);
  }
  if (meta.service_tier !== undefined || meta.inference_geo !== undefined) {
    parts.push(`${meta.service_tier ?? "?"}/${meta.inference_geo ?? "?"}`);
  }
  const perModel = renderPerModel(meta.perModel);
  if (perModel) {
    parts.push(`models: ${perModel}`);
  }
  return parts.join(" · ");
}

/**
 * Demo consumer: render a turn's final usage (cost + cache + per-model) from its
 * ACP frames. Returns undefined if no turn-final usage enrichment is present.
 */
export function summarizeTurn(frames: ReadonlyArray<unknown>): string | undefined {
  const final = collectUsage(frames)
    .reverse()
    .find((u) => u.final);
  return final ? renderUsage(final) : undefined;
}
