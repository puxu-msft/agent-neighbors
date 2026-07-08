/**
 * Form-B shim — the per-frame tap record + its content-free serializer / log redactor
 * (§9.1, §9.8). Mirrors the pattern of {@link file://../pipeline/record.ts}: a CLOSED
 * metadata type plus a key-whitelist at the sink boundary that DROPS any accidental
 * extra field rather than shipping it. The one content-bearing field, `raw`, is present
 * ONLY when the operator opted into capture (gated at construction in {@link buildRecord});
 * it is whitelisted by {@link serializeRecord} (the capture file) but NEVER by
 * {@link redactForLog} (diagnostics/error logs, N2).
 */

import type { DecodedFrame } from "./decode.ts";

/**
 * One record per tapped frame. Every field except `raw` is a metadata primitive; `raw`
 * is the parsed frame object, present only under `CLAUDE_ACP_SHIM_CAPTURE=frames`
 * (gated at construction). `dir` is relative to the SDK: `in` = toward `claude`,
 * `out` = from `claude`.
 */
export interface ShimFrameRecord {
  schemaVersion: 1;
  /** ISO-8601 capture time. */
  ts: string;
  dir: "in" | "out";
  /** Monotonic per-direction sequence (ordering fence for the tap). */
  seq: number;
  sessionId?: string;
  frameType: string;
  frameSubtype?: string;
  correlationId?: string;
  build?: string;
  /** CAPTURE-gated content — present only when the operator opted in (§9.1). */
  raw?: unknown;
}

/**
 * Build a {@link ShimFrameRecord} from a classified frame. `raw` (the parsed frame
 * object) is attached ONLY when `captureRaw` is true — the CAPTURE gate lives here, at
 * construction, so a metadata-only default record can never carry content downstream
 * (§9.1). Optional metadata absent on the frame is omitted (not set to `undefined`).
 */
export function buildRecord(a: {
  dir: "in" | "out";
  seq: number;
  frame: DecodedFrame;
  obj: unknown;
  captureRaw: boolean;
  sessionId?: string;
}): ShimFrameRecord {
  const rec: ShimFrameRecord = {
    schemaVersion: 1,
    ts: new Date().toISOString(),
    dir: a.dir,
    seq: a.seq,
    frameType: a.frame.type,
  };
  if (a.sessionId !== undefined) {
    rec.sessionId = a.sessionId;
  }
  if (a.frame.subtype !== undefined) {
    rec.frameSubtype = a.frame.subtype;
  }
  if (a.frame.correlationId !== undefined) {
    rec.correlationId = a.frame.correlationId;
  }
  if (a.frame.build !== undefined) {
    rec.build = a.frame.build;
  }
  if (a.captureRaw) {
    rec.raw = a.obj;
  }
  return rec;
}

/** The allow-list of top-level record keys the serializer emits. Any key NOT here is
 *  dropped at the sink (the runtime half of content-free). Kept in sync with
 *  {@link ShimFrameRecord}. */
const RECORD_KEYS = [
  "schemaVersion",
  "ts",
  "dir",
  "seq",
  "sessionId",
  "frameType",
  "frameSubtype",
  "correlationId",
  "build",
  "raw",
] as const;

/**
 * Serialize a record to ONE JSONL line (no trailing newline — the writer appends it),
 * emitting ONLY the whitelisted keys. An accidental extra field — even a content-bearing
 * one added by a future edit or a malformed caller — is DROPPED, not shipped (§9). Absent
 * optional keys are omitted, not emitted as `undefined`.
 */
export function serializeRecord(r: ShimFrameRecord): string {
  const src = r as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of RECORD_KEYS) {
    const value = src[key];
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return JSON.stringify(out);
}

/** The metadata keys allowed into a diagnostic/error log (N2) — deliberately EXCLUDES
 *  `raw` (content), `build`, `sessionId`, and `ts`. */
const LOG_KEYS = ["seq", "dir", "frameType", "frameSubtype", "correlationId"] as const;

/**
 * Redact a record for a diagnostic/error log (§9.8/N2): returns ONLY
 * seq/dir/frameType/frameSubtype/correlationId — NEVER `raw` (content must not reach
 * logs) and not the other metadata. Absent optional keys are omitted.
 */
export function redactForLog(r: ShimFrameRecord): object {
  const src = r as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of LOG_KEYS) {
    const value = src[key];
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}
