/**
 * The per-turn telemetry record + its content-free serializer (§4/§9). CONTENT-FREE by
 * construction: a closed set of metadata primitives (no prompt/tool-arg/assistant text),
 * enforced at BOTH compile time (this closed `interface` + a `@ts-expect-error` negative
 * test) AND runtime (the {@link serializeTurnRecord} key-whitelist, which drops any
 * accidental extra field at the sink boundary rather than shipping it).
 */

/** Neutral per-turn usage vector (all token kinds are counts, never content). */
export interface TurnRecordUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  /** Ungated turn cost (USD), when the SDK reported it. */
  costUsd?: number;
}

/** Per-turn timings (ms). `ttftMs` absent when the turn produced no assistant text. */
export interface TurnRecordTiming {
  ttftMs?: number;
  durationMs: number;
}

/**
 * One record per turn, emitted at `onTurnSettle` (§4). A CLOSED type — every field is a
 * metadata primitive; there is deliberately NO content-bearing field (prompt / tool args /
 * assistant text). A cancelled/error turn has `stopReason` + `timing` + `tools` but no
 * `usage` (R2-2), which is schema-valid because `usage` is optional.
 */
export interface TurnRecord {
  schemaVersion: 1;
  /** ISO-8601 settle time. */
  ts: string;
  /** NB: adopted ids are client-supplied (§9 LOW-1); an operator wanting opacity hashes it. */
  sessionId: string;
  transport: "stdio" | "ws" | "http";
  model?: string;
  /** end_turn | cancelled | error | max_turn_requests | ... */
  stopReason: string;
  /** OPTIONAL — absent for cancelled/error turns (R2-2). */
  usage?: TurnRecordUsage;
  timing: TurnRecordTiming;
  /** tool NAME → count (names are not content) — egress-tallied. */
  tools: Record<string, number>;
  /** Via the settle channel (not a frame). */
  numTurns?: number;
  /** Via the settle channel if available at the result. */
  retries?: number;
}

/** The sink the telemetry stage emits into (§5). `emit` NEVER throws/awaits the network
 *  (fail-open, buffered); `flush` drains the buffer (wired into shutdown). Implemented by
 *  the buffered wrapper over an OTEL/HTTP exporter (P4). */
export interface TelemetrySink {
  emit(record: TurnRecord): void;
  flush(): Promise<void>;
}

/** The allow-list of top-level `TurnRecord` keys the serializer emits. Any key NOT here is
 *  dropped (the runtime half of content-free, §9). Kept in sync with {@link TurnRecord}. */
const RECORD_KEYS = [
  "schemaVersion",
  "ts",
  "sessionId",
  "transport",
  "model",
  "stopReason",
  "usage",
  "timing",
  "tools",
  "numTurns",
  "retries",
] as const;

const USAGE_KEYS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "totalTokens",
  "costUsd",
] as const;

const TIMING_KEYS = ["ttftMs", "durationMs"] as const;

/**
 * Serialize a {@link TurnRecord} to a plain object emitting ONLY the known keys (nested
 * `usage`/`timing` are also key-whitelisted). An accidental extra field — even a
 * content-bearing one added by a future edit or a malformed caller — is DROPPED, not
 * shipped. This is what makes "content-free" true at runtime, not the TS type alone (§9).
 * Optional keys that are absent/undefined are omitted (not emitted as `undefined`).
 */
export function serializeTurnRecord(record: TurnRecord): Record<string, unknown> {
  const src = record as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of RECORD_KEYS) {
    const value = src[key];
    if (value === undefined) {
      continue;
    }
    if (key === "usage") {
      out.usage = pick(value as Record<string, unknown>, USAGE_KEYS);
    } else if (key === "timing") {
      out.timing = pick(value as Record<string, unknown>, TIMING_KEYS);
    } else if (key === "tools") {
      // tools is a name→count map; copy only numeric values (names are keys, not content).
      out.tools = pickNumericMap(value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function pick(src: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const value = src[key];
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/** Copy only entries whose value is a finite number (a tool count); drop anything else. */
function pickNumericMap(src: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(src)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value;
    }
  }
  return out;
}
