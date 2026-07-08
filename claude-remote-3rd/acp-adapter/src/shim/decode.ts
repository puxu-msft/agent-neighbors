/**
 * Form-B shim — pure ndjson decoration core (§8). Turns stream-json lines into
 * metadata-only {@link DecodedFrame}s for the tap's records/trace. CONTENT-FREE:
 * `classifyFrame` lifts only a closed set of routing primitives (type / subtype /
 * correlationId / build), never prompt/tool/assistant text. The raw bytes are
 * forwarded byte-exact ELSEWHERE (the tap) and are never rebuilt from `line` here —
 * {@link FrameSplitter} exists only to carve line boundaries for decoration.
 */

import { StringDecoder } from "node:string_decoder";
import { claudeBuildFromInit, parseClaudeVersion } from "../version.ts";

/** The metadata lifted off one stream-json frame — a closed set of routing primitives. */
export interface DecodedFrame {
  type: string;
  subtype?: string;
  correlationId?: string;
  build?: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/**
 * Classify a parsed frame into its {@link DecodedFrame} metadata. Any unrecognizable
 * shape — a non-object, or an object with no string `type` — degrades to
 * `{ type: "unknown" }`; this never throws (garbage in ⇒ metadata out). `build` is
 * extracted ONLY from a `system:init` frame, reusing {@link claudeBuildFromInit} so
 * version parsing lives in one place (§8).
 */
export function classifyFrame(obj: unknown): DecodedFrame {
  if (!isRecord(obj)) {
    return { type: "unknown" };
  }
  const type = asString(obj.type);
  if (type === undefined) {
    return { type: "unknown" };
  }
  const frame: DecodedFrame = { type };
  const subtype = asString(obj.subtype);
  if (subtype !== undefined) {
    frame.subtype = subtype;
  }
  // Control-protocol correlation: requests carry `request_id`, responses `response_id`.
  const correlationId = asString(obj.request_id) ?? asString(obj.response_id);
  if (correlationId !== undefined) {
    frame.correlationId = correlationId;
  }
  if (type === "system" && subtype === "init") {
    // Reuse BOTH version.ts helpers: `claudeBuildFromInit` reads the raw
    // `claude_code_version`, `parseClaudeVersion` normalizes it to the bare semver
    // triple — so a decorated value ("2.1.175 (Claude Code)") still matches what
    // `isBuildDrift` compares against `FIXTURE_CLAUDE_BUILD` (§8).
    const rawBuild = claudeBuildFromInit(obj);
    const build = rawBuild !== undefined ? parseClaudeVersion(rawBuild) : undefined;
    if (build !== undefined) {
      frame.build = build;
    }
  }
  return frame;
}

/** One decoration unit: the carved `line` and its parsed `obj` (undefined on parse failure). */
export interface SplitLine {
  line: string;
  obj: unknown | undefined;
}

/**
 * Partial-line-safe ndjson framer for DECORATION ONLY. Accumulates chunk bytes across
 * `push()` calls (via {@link StringDecoder} so a multi-byte char split across a chunk
 * boundary is not corrupted), yields one entry per complete `\n`-terminated line, and
 * holds any trailing partial for the next push. A line that fails `JSON.parse` yields
 * `obj: undefined` — it NEVER throws to the caller (fail-open decoration). Blank /
 * whitespace-only lines are skipped. The raw wire bytes are forwarded elsewhere; nothing
 * here is ever used to rebuild the stream. (No EOF flush of the decoder — a truncated
 * trailing multibyte at true stream end is dropped, which is harmless for decoration.)
 */
export class FrameSplitter {
  private buf = "";
  private readonly decoder = new StringDecoder("utf8");

  push(chunk: Buffer): SplitLine[] {
    this.buf += this.decoder.write(chunk);
    const out: SplitLine[] = [];
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) !== -1) {
      let line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      if (line.trim() === "") {
        continue;
      }
      out.push({ line, obj: tryParse(line) });
    }
    return out;
  }
}

/** JSON.parse that returns `undefined` instead of throwing (fail-open, §8). */
function tryParse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
