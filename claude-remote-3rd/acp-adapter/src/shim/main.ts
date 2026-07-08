/**
 * Form-B shim — the standalone bin host (§9.3–§9.5, Arch-10). This is the process the SDK
 * launches when `CLAUDE_CODE_EXECUTABLE` points at `bin/claude-acp-shim`: it sits on the
 * stream-json wire between the claude-agent-SDK (its parent) and the REAL `claude` (its
 * child), forwarding both directions byte-exact via {@link tapStream} while recording
 * metadata (and, if the operator opts in, content) to a secure JSONL sink.
 *
 * Responsibilities, all operator-locked and fail-open on the wire:
 *   - **Resolve the real `claude`** (Arch-10): `CLAUDE_ACP_SHIM_REAL_EXECUTABLE` →
 *     trailing `-- <real> [args]` → PATH `claude`. NEVER a first-non-flag positional (the
 *     SDK's own `--output-format stream-json …` argv would mis-parse `stream-json` as the
 *     binary). ALL SDK argv is forwarded to the child unchanged.
 *   - **Sanitize the child env (§9.4):** delete `CLAUDE_CODE_EXECUTABLE` (else the child
 *     would re-launch this shim recursively) and set `CLAUDE_ACP_SHIM=off`; keep everything
 *     else (PATH/HOME/ANTHROPIC_API_KEY/per-session isolation).
 *   - **Tap both directions:** our stdin → child.stdin is `in` (toward `claude`);
 *     child.stdout → our stdout is `out` (from `claude`). child stderr is inherited.
 *   - **Orphan-reaping (§9.5):** trap SIGTERM/SIGINT/SIGHUP and forward to the child, then
 *     exit when the child exits; our stdin EOF ends child.stdin (the child self-closes).
 *
 * The loud CAPTURE warning and all diagnostics go to STDERR (never stdout — that carries
 * the byte-exact wire) and never include frame `raw` (§9.8/N2).
 */

import { spawn } from "node:child_process";
import { readShimConfig, ShimConfigError, type ShimConfig } from "./config.ts";
import { createJsonlSink } from "./emit.ts";
import { createMemorySink, type ShimFrameSink } from "./sink.ts";
import { tapStream } from "./tap.ts";

const FORWARDED_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

/** The shutdown signals the host traps and forwards to the child (§9.5). */
type ForwardedSignal = (typeof FORWARDED_SIGNALS)[number];

/** The resolved real `claude` invocation: the executable and the argv passed to it. */
interface RealTarget {
  exe: string;
  args: string[];
}

/**
 * Resolve the real `claude` executable + its argv from the SDK argv and operator env
 * (Arch-10). Precedence: explicit `CLAUDE_ACP_SHIM_REAL_EXECUTABLE` (all argv forwarded) →
 * an explicit trailing `-- <real> [args]` (the token after `--` is the binary; SDK args
 * before `--` plus real args after it are forwarded) → PATH `claude` (all argv forwarded).
 * A first-non-flag positional is NEVER treated as the binary.
 */
export function resolveReal(argv: string[], env: Record<string, string | undefined>): RealTarget {
  const explicit = env.CLAUDE_ACP_SHIM_REAL_EXECUTABLE;
  if (explicit) {
    // Operator pinned the real binary; forward the SDK argv unchanged.
    return { exe: explicit, args: argv };
  }
  const sep = argv.indexOf("--");
  if (sep !== -1 && argv[sep + 1] !== undefined) {
    const exe = argv[sep + 1] as string;
    const before = argv.slice(0, sep); // SDK flags preceding the separator
    const afterReal = argv.slice(sep + 2); // args intended for the real binary
    return { exe, args: [...before, ...afterReal] };
  }
  // Default: the real `claude` on PATH, receiving ALL SDK argv unchanged.
  return { exe: "claude", args: argv };
}

/**
 * Sanitize the environment handed to the spawned child (§9.4): drop
 * `CLAUDE_CODE_EXECUTABLE` (a child that inherited it would recursively re-launch this
 * shim) and force `CLAUDE_ACP_SHIM=off`; every other var (PATH/HOME/ANTHROPIC_API_KEY and
 * the per-session isolation vars) passes through untouched.
 */
export function sanitizeChildEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const child = { ...env };
  delete child.CLAUDE_CODE_EXECUTABLE;
  child.CLAUDE_ACP_SHIM = "off";
  return child;
}

/** The loud stderr warning emitted when the operator opts into content capture (§9.1). */
function warnCapture(out: string | undefined): string {
  return (
    `[claude-acp-shim] WARNING: CLAUDE_ACP_SHIM_CAPTURE=frames is set — capturing RAW ` +
    `stream-json frame CONTENT (prompts, tool inputs/outputs, assistant text) to ` +
    `${out ?? "(no CLAUDE_ACP_SHIM_OUT)"}. This file may hold sensitive data; it is ` +
    `written 0600 but review your retention/redaction before enabling.\n`
  );
}

/** A monotonic sequence source starting at 0 (one per direction — the ordering fence). */
function seqSource(): () => number {
  let s = 0;
  return () => s++;
}

/**
 * Run the standalone Form-B shim: resolve the real `claude`, spawn it with a sanitized env,
 * tap both wire directions into a sink, and reap it. Resolves with the child's exit code
 * once the child has exited and the sink is flushed/closed. `argv` is the SDK argv
 * (`process.argv.slice(2)`); `env` is the process env (the bin composes `process.env`).
 */
export async function runStandalone(
  argv: string[],
  env: Record<string, string | undefined>,
): Promise<number> {
  let cfg: ShimConfig;
  try {
    cfg = readShimConfig(env);
  } catch (err) {
    // Fail-closed operator config error (e.g. CAPTURE=frames with no OUT). The standalone
    // bin is always "active", so surface it loudly on stderr and refuse to run — never
    // silently degrade. (Not swallowed: the message names the exact contradiction.)
    const msg = err instanceof ShimConfigError ? err.message : String(err);
    process.stderr.write(`[claude-acp-shim] FATAL: ${msg}\n`);
    return 1;
  }

  const captureRaw = cfg.capture === "frames";
  if (captureRaw) {
    // Loud opt-in warning to STDERR (never stdout — that is the byte-exact wire).
    process.stderr.write(warnCapture(cfg.out));
  }

  const { exe, args } = resolveReal(argv, env);
  const childEnv = sanitizeChildEnv(env);

  const sink: ShimFrameSink =
    cfg.out !== undefined
      ? createJsonlSink({ out: cfg.out, rotateBytes: cfg.rotateBytes, retain: cfg.retain })
      : createMemorySink();

  const child = spawn(exe, args, {
    // stdin/stdout piped so we can tap both wire directions; child stderr inherited so the
    // real `claude`'s diagnostics reach our stderr untouched.
    stdio: ["pipe", "pipe", "inherit"],
    env: childEnv,
  });

  const trace = cfg.trace ? (line: string) => process.stderr.write(line + "\n") : undefined;

  // `in`  = SDK → child (toward claude): our stdin forwards to child.stdin; when our stdin
  //          ends, the tap ends child.stdin so a well-behaved claude self-closes (§6b).
  // `out` = child → SDK (from claude): child.stdout forwards to our stdout byte-exact.
  if (child.stdin) {
    tapStream(process.stdin, child.stdin, "in", sink, {
      captureRaw,
      seq: seqSource(),
      trace,
    });
  }
  // The out-tap's `done` is our drain fence: awaiting it before exit guarantees every
  // forwarded byte reached stdout (process.exit would otherwise truncate a pending pipe).
  let outDone: Promise<void> = Promise.resolve();
  if (child.stdout) {
    const outTap = tapStream(child.stdout, process.stdout, "out", sink, {
      captureRaw,
      seq: seqSource(),
      trace,
    });
    outDone = outTap.done;
  }

  // Orphan-reaping (§9.5): forward the shutdown signal to the child; we exit once IT exits
  // (below), so a killed shim never orphans a live `claude`.
  const onSignal = (sig: ForwardedSignal) => {
    try {
      child.kill(sig);
    } catch {
      /* child already gone — nothing to forward */
    }
  };
  for (const sig of FORWARDED_SIGNALS) {
    process.on(sig, onSignal);
  }

  const code = await new Promise<number>((resolve) => {
    child.on("error", (err) => {
      // Spawn failure (e.g. real `claude` not found): surface loudly, resolve non-zero.
      process.stderr.write(`[claude-acp-shim] FATAL: cannot spawn ${exe}: ${String(err)}\n`);
      resolve(127);
    });
    child.on("exit", (exitCode, signal) => {
      // A signal-terminated child reports code=null; map to the conventional 128+signo.
      if (exitCode !== null) {
        resolve(exitCode);
      } else if (signal) {
        resolve(128 + (signalNumber(signal) ?? 0));
      } else {
        resolve(1);
      }
    });
  });

  // Detach signal handlers and drain: await the out-forward so stdout is fully flushed to
  // the pipe, then flush/close the sink so the JSONL is durable — all before we exit.
  for (const sig of FORWARDED_SIGNALS) {
    process.removeListener(sig, onSignal);
  }
  await outDone;
  await sink.close();
  return code;
}

/** Best-effort POSIX signal-name → number (for the 128+signo exit convention). */
function signalNumber(signal: string): number | undefined {
  const table: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
  return table[signal];
}
