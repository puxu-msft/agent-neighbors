/**
 * Form-B shim — the operator-locked config surface (`CLAUDE_ACP_SHIM*`, §9b). PURE:
 * parses an env map into a {@link ShimConfig}; no I/O. Two security defaults are baked in
 * here (D6): content capture (`raw` frames) and even classification trace stay OFF unless
 * the operator sets the EXACT documented token — no "1"/"true"/"FRAMES" truthiness. And a
 * contradiction (capture requested with nowhere to write) is a FAIL-CLOSED throw, not a
 * silent "capture on with nowhere to write". Config is operator-locked: the engine strips
 * any client-supplied `CLAUDE_ACP_SHIM*` before this ever reads them (§9.2), so these are
 * the operator's values.
 */

/** Parsed Form-B config. `on` gates the whole tap; `capture`/`trace` are the content
 *  gates; `out` is the JSONL sink target (required when `capture==="frames"`). */
export interface ShimConfig {
  /** Master switch — `off` (default) is byte-identical to today, zero cost. */
  on: boolean;
  /** Real `claude` path (standalone bin only; the hybrid gets it from the SDK seam). */
  realExecutable?: string;
  /** File/dir for the JSONL tap; absent = no JSONL written. */
  out?: string;
  /** `frames` = records carry content-bearing `raw`; `off` (default) = metadata-only. */
  capture: "off" | "frames";
  /** Classification-only trace (type/subtype/dir/seq); default OFF. */
  trace: boolean;
  /** JSONL rotation threshold in bytes. */
  rotateBytes: number;
  /** Max rotated files in the bounded ring (drop-oldest). */
  retain: number;
}

/** Thrown when the env is internally contradictory (fail-closed, §9.1/D6). */
export class ShimConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShimConfigError";
  }
}

type Env = Record<string, string | undefined>;

const DEFAULT_ROTATE_BYTES = 104857600; // 100 MiB
const DEFAULT_RETAIN = 8;

/**
 * Parse the environment into a {@link ShimConfig}. Fail-safe by default: `capture` is
 * `"off"` and `trace` is `false` unless the EXACT token is present (`CAPTURE=frames`,
 * `TRACE=on`, `SHIM=on`) — no loose truthiness (D6). Throws {@link ShimConfigError} on a
 * contradiction: `capture=frames` with no `out` would capture content with nowhere to
 * write it, which is rejected loudly rather than silently degraded (fail-closed).
 */
export function readShimConfig(env: Env): ShimConfig {
  const out = env.CLAUDE_ACP_SHIM_OUT || undefined;
  const capture: "off" | "frames" = env.CLAUDE_ACP_SHIM_CAPTURE === "frames" ? "frames" : "off";

  if (capture === "frames" && out === undefined) {
    throw new ShimConfigError(
      "CLAUDE_ACP_SHIM_CAPTURE=frames requires CLAUDE_ACP_SHIM_OUT (nowhere to write captured frames)",
    );
  }

  const cfg: ShimConfig = {
    on: env.CLAUDE_ACP_SHIM === "on",
    capture,
    trace: env.CLAUDE_ACP_SHIM_TRACE === "on",
    rotateBytes: parsePositiveInt(env.CLAUDE_ACP_SHIM_ROTATE_BYTES, DEFAULT_ROTATE_BYTES),
    retain: parsePositiveInt(env.CLAUDE_ACP_SHIM_RETAIN, DEFAULT_RETAIN),
  };

  const realExecutable = env.CLAUDE_ACP_SHIM_REAL_EXECUTABLE || undefined;
  if (realExecutable !== undefined) {
    cfg.realExecutable = realExecutable;
  }
  if (out !== undefined) {
    cfg.out = out;
  }
  return cfg;
}

/** Parse a strictly-positive integer, falling back on garbage/empty/non-positive input. */
function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = raw !== undefined && raw !== "" ? Number(raw) : NaN;
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
