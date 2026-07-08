/**
 * Form-B shim — the HYBRID engine wire (§9.2/N1). Composes the SDK query {@link Options}
 * for the in-process tap: it installs the operator's {@link makeSpawnHook} as
 * `spawnClaudeCodeProcess` (so the SDK spawns the real `claude` THROUGH our tap) and
 * enforces the config operator-lock — a client can neither displace the tap nor redirect
 * the executable/stderr via its `_meta.claudeCode.options`.
 *
 * Two hard constraints (plan-review F1/N1):
 *
 *   1. **`options.env` is NEVER touched.** `params.env` carries the shipped per-session
 *      isolation (`CLAUDE_CONFIG_DIR/<sid>` + intercom namespace, `makeEnvForSession`).
 *      This wire sets ONLY `spawnClaudeCodeProcess` and strips client keys; it leaves
 *      `base.env` intact by reference (the standalone bin is the only host that composes
 *      `{...process.env}`, §9.3).
 *   2. **Operator-locked, operator-last.** Any client-supplied `env` key matching
 *      `CLAUDE_ACP_SHIM*`/`CLAUDE_CODE_EXECUTABLE` and any client
 *      `spawnClaudeCodeProcess`/`pathToClaudeCodeExecutable`/`stderr` is stripped, then the
 *      operator's spawn hook is set last so it wins.
 *
 * `CLAUDE_ACP_SHIM=off` (the default) returns `base` BY IDENTITY — zero cost, byte-identical
 * to today; NOTHING here runs (the caller must not even parse config when off, since
 * `readShimConfig` fail-closes on a stale `CAPTURE=frames` with no `OUT`).
 */

import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { ShimConfig } from "./config.ts";
import type { ShimFrameSink } from "./sink.ts";
import { makeSpawnHook } from "./spawn-hook.ts";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** The loud opt-in capture warning (engine `log` for hybrid). Content-free: it names only
 *  `cfg.out` — NO frame `raw` is in scope here (contrast the real leak site in the spawn
 *  hook's guarded sink, N2). */
function warnCapture(out: string | undefined): string {
  return (
    `[claude-acp-shim] WARNING: CLAUDE_ACP_SHIM_CAPTURE=frames is set — capturing RAW ` +
    `stream-json frame CONTENT (prompts, tool inputs/outputs, assistant text) to ` +
    `${out ?? "(no CLAUDE_ACP_SHIM_OUT)"}. This file may hold sensitive data; it is ` +
    `written 0600 but review your retention/redaction before enabling.`
  );
}

/**
 * Strip the operator-locked keys from a client-supplied `_meta.claudeCode.options`
 * (§9.2/N1), MUTATING it in place so no downstream merge can reintroduce them. Removes the
 * options `spawnClaudeCodeProcess`/`pathToClaudeCodeExecutable`/`stderr` (a client must not
 * displace the tap or redirect the binary/diagnostics) and any `env` key matching
 * `CLAUDE_CODE_EXECUTABLE` or `CLAUDE_ACP_SHIM*` (a client must not flip capture/output).
 * A non-object `clientMeta`/`options`/`env` is a no-op (nothing to strip).
 */
function stripClientOptions(clientMeta: unknown): void {
  if (!isRecord(clientMeta)) return;
  const options = clientMeta.options;
  if (!isRecord(options)) return;
  delete options.spawnClaudeCodeProcess;
  delete options.pathToClaudeCodeExecutable;
  delete options.stderr;
  const env = options.env;
  if (isRecord(env)) {
    for (const key of Object.keys(env)) {
      if (key === "CLAUDE_CODE_EXECUTABLE" || key.startsWith("CLAUDE_ACP_SHIM")) {
        delete env[key];
      }
    }
  }
}

/**
 * Compose the SDK query {@link Options} for the hybrid tap. When `cfg.on` is false, returns
 * `base` BY IDENTITY (zero cost). Otherwise: strips the client operator-locked keys, emits
 * the loud opt-in capture warning (when `capture==='frames'`), and installs the operator's
 * {@link makeSpawnHook} as `spawnClaudeCodeProcess` (LAST — operator wins). `base.env` is
 * left untouched (F1). `clientMeta` is the client's `_meta.claudeCode` (or anything); only
 * its `.options` is inspected.
 */
export function shimQueryOptions(
  base: Options,
  cfg: ShimConfig,
  clientMeta: unknown,
  sink: ShimFrameSink,
  log: (m: string) => void,
): Options {
  if (!cfg.on) {
    return base; // zero cost, byte-identical to today
  }
  stripClientOptions(clientMeta);
  if (cfg.capture === "frames") {
    log(warnCapture(cfg.out));
  }
  // Operator value LAST so it wins over anything a client could have proposed. base.env is
  // deliberately NOT touched — the per-session isolation must survive (F1).
  base.spawnClaudeCodeProcess = makeSpawnHook(sink, cfg, log);
  return base;
}
