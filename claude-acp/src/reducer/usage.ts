import type { RawUsage, ResponseUsage } from "./types.ts";
import type { ClaudeUsageMeta } from "../meta-schema.ts";

/** Internal 4-field token snapshot (raw Anthropic field semantics). */
export interface UsageSnapshot {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}

const DEFAULT_CONTEXT_WINDOW = 200_000;
const LARGE_CONTEXT_WINDOW = 1_000_000;

export function emptySnapshot(): UsageSnapshot {
  return { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
}

/** Coerce a raw usage object to a snapshot, treating null/undefined as 0. */
export function snapshotFromUsage(usage: RawUsage | undefined): UsageSnapshot {
  return {
    input: usage?.input_tokens ?? 0,
    output: usage?.output_tokens ?? 0,
    cacheRead: usage?.cache_read_input_tokens ?? 0,
    cacheCreation: usage?.cache_creation_input_tokens ?? 0,
  };
}

/**
 * Merge a (possibly cumulative) raw usage onto a prior snapshot: a present field
 * overrides, an absent one keeps the prior value. Mirrors the stock adapter's
 * message_delta handling where only output_tokens is guaranteed non-null.
 */
export function mergeUsage(prev: UsageSnapshot, usage: RawUsage | undefined): UsageSnapshot {
  return {
    input: usage?.input_tokens ?? prev.input,
    output: usage?.output_tokens ?? prev.output,
    cacheRead: usage?.cache_read_input_tokens ?? prev.cacheRead,
    cacheCreation: usage?.cache_creation_input_tokens ?? prev.cacheCreation,
  };
}

/** Add a raw usage object into an accumulator (sum over a turn's results). */
export function addUsage(acc: UsageSnapshot, usage: RawUsage | undefined): UsageSnapshot {
  const s = snapshotFromUsage(usage);
  return {
    input: acc.input + s.input,
    output: acc.output + s.output,
    cacheRead: acc.cacheRead + s.cacheRead,
    cacheCreation: acc.cacheCreation + s.cacheCreation,
  };
}

/**
 * The `used` value for a usage_update: the sum of all four token kinds. Anthropic
 * `input_tokens` EXCLUDES cache tokens, so summing all four does not double-count
 * — it proxies post-turn context occupancy (matches the stock adapter).
 */
export function usedTotal(snap: UsageSnapshot): number {
  return snap.input + snap.output + snap.cacheRead + snap.cacheCreation;
}

/** Map an accumulator snapshot to the neutral ACP PromptResponse usage block. */
export function toResponseUsage(snap: UsageSnapshot): ResponseUsage {
  return {
    inputTokens: snap.input,
    outputTokens: snap.output,
    cachedReadTokens: snap.cacheRead,
    cachedWriteTokens: snap.cacheCreation,
    totalTokens: usedTotal(snap),
  };
}

/** Context-window size inferred from a model id (`…[1m]` → 1,000,000). */
export function inferContextWindow(model: string | undefined): number {
  return model !== undefined && /\b1m\b/.test(model)
    ? LARGE_CONTEXT_WINDOW
    : DEFAULT_CONTEXT_WINDOW;
}

export { DEFAULT_CONTEXT_WINDOW };

// ---- _meta.claudeCode.usage builders (Stage 2 enrichment) ---------------------

/** Mid-stream usage _meta: token counts only (`final:false`). */
export function midStreamUsageMeta(
  snap: UsageSnapshot,
  model: string | undefined,
): ClaudeUsageMeta {
  return {
    final: false,
    model,
    input_tokens: snap.input,
    output_tokens: snap.output,
    cache_read_input_tokens: snap.cacheRead,
    cache_creation_input_tokens: snap.cacheCreation,
  };
}

/**
 * Turn-final usage _meta (`final:true`): the authoritative turn token vector from
 * result.usage plus the data the stock adapter drops — ungated cost, service
 * tier, inference geo, and per-model breakdown (from result.modelUsage).
 */
export function finalUsageMeta(
  usage: RawUsage | undefined,
  model: string | undefined,
  totalCostUsd: number | undefined,
  perModel: Record<string, unknown> | undefined,
): ClaudeUsageMeta {
  const snap = snapshotFromUsage(usage);
  return {
    final: true,
    model,
    input_tokens: snap.input,
    output_tokens: snap.output,
    cache_read_input_tokens: snap.cacheRead,
    cache_creation_input_tokens: snap.cacheCreation,
    total_cost_usd: totalCostUsd,
    service_tier: usage?.service_tier ?? undefined,
    inference_geo: usage?.inference_geo ?? undefined,
    perModel,
  };
}
