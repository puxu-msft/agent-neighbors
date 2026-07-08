/**
 * Form-B shim — the HYBRID (in-process) spawn hook (§6b, Arch-10). This is the
 * `spawnClaudeCodeProcess` seam the claude-agent-SDK calls instead of its default local
 * spawn: it spawns the REAL `claude` itself, then returns a {@link SpawnedProcess} whose
 * stdin/stdout are {@link tapStream} bridges so our engine sees every below-SDK frame
 * IN-PROCESS — no separate bin host, no extra process (contrast {@link file://./main.ts},
 * the standalone bin that taps the same wire out-of-process).
 *
 * The returned handle DELEGATES lifecycle to the real child (`killed`/`exitCode` getters,
 * `kill`, `on/once/off('exit'|'error')`) so the SDK's teardown path works unchanged. Two
 * correctness linchpins:
 *
 *   1. **Graceful teardown (§6b/§9.5).** The SDK writes to our returned `stdin` and, at
 *      end-of-turn, calls `stdin.end()`. That EOF flows through the `in` tap's
 *      `pipeline(inPass → child.stdin)` (which ends `dst`) to `child.stdin.end()` — the
 *      stdin-EOF that makes a well-behaved `claude` self-close (proven on real claude in the
 *      Phase 0 probe). `opts.signal` (the SDK's forwarded, post-grace abort) is handed to
 *      the spawn so a force-kill still fires AFTER the graceful chance.
 *   2. **Fail-open capture, no raw in logs (§8/N2).** Both directions decorate into a
 *      {@link guardSink} wrapper: a sink `emit` failure is caught and diagnosed with a
 *      REDACTED record ({@link redactForLog} — seq/dir/frameType only, NEVER `raw`), so a
 *      capture fault neither crashes the wire nor leaks frame content to diagnostics.
 *
 * Child env is {@link sanitizeChildEnv}d before spawn (§9.4): `CLAUDE_CODE_EXECUTABLE`
 * dropped (else the child re-launches the shim) and `CLAUDE_ACP_SHIM=off`; PATH/HOME/API
 * key and the per-session isolation vars pass through untouched.
 */

import { spawn as nodeSpawn } from "node:child_process";
import { PassThrough, type Readable, type Writable } from "node:stream";
import type { SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import type { ShimConfig } from "./config.ts";
import { redactForLog, type ShimFrameRecord } from "./record.ts";
import type { ShimFrameSink } from "./sink.ts";
import { tapStream } from "./tap.ts";

/**
 * The subset of a spawned child the hook drives. `node:child_process`'s `ChildProcess`
 * satisfies it structurally; test fakes implement the same shape (the DI seam).
 */
export interface SpawnedChild {
  stdin: Writable | null;
  stdout: Readable | null;
  readonly killed: boolean;
  readonly exitCode: number | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "exit" | "error", listener: (...args: unknown[]) => void): unknown;
  once(event: "exit" | "error", listener: (...args: unknown[]) => void): unknown;
  off(event: "exit" | "error", listener: (...args: unknown[]) => void): unknown;
}

/** The spawn function the hook calls — an injectable DI seam so unit tests substitute a
 *  fake child without a real subprocess. Defaults to a thin wrapper over
 *  {@link nodeSpawn} (avoids `child_process` overload-assignment friction). */
export type SpawnImpl = (
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env: SpawnOptions["env"];
    signal?: AbortSignal;
    stdio?: Array<"pipe" | "inherit" | "ignore">;
  },
) => SpawnedChild;

/** Default spawn: a thin forwarder to the real `node:child_process.spawn` (wrapped so its
 *  overloads resolve cleanly against {@link SpawnImpl}). The stdio POLICY is decided by
 *  {@link makeSpawnHook} and passed in `options.stdio`, so the DI seam observes it. */
const defaultSpawn: SpawnImpl = (command, args, options) => nodeSpawn(command, args, options);

/**
 * Sanitize the environment handed to the spawned child (§9.4): drop
 * `CLAUDE_CODE_EXECUTABLE` (a child inheriting it would recursively re-launch this shim)
 * and force `CLAUDE_ACP_SHIM=off`; every other var (PATH/HOME/ANTHROPIC_API_KEY and the
 * per-session isolation vars) passes through untouched.
 */
export function sanitizeChildEnv(env: SpawnOptions["env"]): SpawnOptions["env"] {
  const child = { ...env };
  delete child.CLAUDE_CODE_EXECUTABLE;
  child.CLAUDE_ACP_SHIM = "off";
  return child;
}

/** A monotonic sequence source starting at 0 (one per direction — the ordering fence). */
function seqSource(): () => number {
  let s = 0;
  return () => s++;
}

/**
 * Wrap a sink so a capture `emit` failure is caught and diagnosed with a REDACTED record
 * (§9.8/N2). {@link tapStream} is already fail-open (it counts + swallows emit throws), so
 * this wrapper is the ONLY place a failed record could reach a log — and it logs
 * {@link redactForLog} (seq/dir/frameType/frameSubtype/correlationId), NEVER `raw`, so
 * frame content (prompts, tool IO) can never leak into diagnostics even under
 * `CLAUDE_ACP_SHIM_CAPTURE=frames`.
 */
function guardSink(sink: ShimFrameSink, log: (m: string) => void): ShimFrameSink {
  // Spread reuses the inner sink's own `flush`/`close` (no new wrappers) — only `emit` is
  // decorated with the redact-on-failure diagnostic.
  return {
    ...sink,
    emit(r: ShimFrameRecord): void {
      try {
        sink.emit(r);
      } catch {
        log(`[claude-acp-shim] capture sink emit failed: ${JSON.stringify(redactForLog(r))}`);
      }
    },
  };
}

/**
 * Build the `spawnClaudeCodeProcess` hook (§6b). The returned function is what the SDK
 * calls with `SpawnOptions`; it spawns the real `claude` via `spawnImpl` (sanitized env),
 * taps both wire directions into `sink` (via a {@link guardSink} redacting-on-failure
 * wrapper), and returns a {@link SpawnedProcess} that delegates lifecycle to the child.
 *
 * `spawnImpl` is the injectable DI seam (default {@link defaultSpawn}); the graceful-vs-kill
 * behavior is exercised end-to-end against the real fake-claude in the tests.
 */
export function makeSpawnHook(
  sink: ShimFrameSink,
  cfg: ShimConfig,
  log: (m: string) => void,
  spawnImpl: SpawnImpl = defaultSpawn,
): (opts: SpawnOptions) => SpawnedProcess {
  const captureRaw = cfg.capture === "frames";
  const trace = cfg.trace ? (line: string) => log(line) : undefined;
  const guarded = guardSink(sink, log);

  return (opts: SpawnOptions): SpawnedProcess => {
    const child = spawnImpl(opts.command, opts.args, {
      cwd: opts.cwd,
      env: sanitizeChildEnv(opts.env),
      signal: opts.signal,
      // stdin/stdout are `pipe` (the taps bridge them); stderr is `inherit` so the real
      // `claude`'s stderr flows to the ENGINE's stderr (never the ACP wire), matching the
      // standalone bin host. Properties (NOT an on-target deadlock — libuv/bun auto-pump an
      // unread stderr pipe on Linux): (1) diagnostics parity with the standalone host;
      // (2) no unbounded parent-heap buffering of a flooding child stderr; (3) a portability
      // guard on any runtime where an unread stderr pipe WOULD block the child.
      stdio: ["pipe", "pipe", "inherit"],
    });
    // With `pipe` stdin/stdout the pipes are always present; a custom spawnImpl that
    // returns detached streams is a programming error, surfaced (not swallowed).
    if (!child.stdin || !child.stdout) {
      throw new Error("makeSpawnHook: spawned child lacks piped stdin/stdout");
    }
    const childStdin = child.stdin;
    const childStdout = child.stdout;

    // `in` = SDK → child (toward claude): the SDK writes to `inPass`; when it calls
    // `inPass.end()`, the tap's pipeline ends `child.stdin` — the stdin-EOF that triggers
    // the CLI graceful shutdown (§6b linchpin, Phase 0 proven).
    const inPass = new PassThrough();
    tapStream(inPass, childStdin, "in", guarded, { captureRaw, seq: seqSource(), trace });

    // `out` = child → SDK (from claude): child.stdout forwards byte-exact into `outPass`,
    // which the SDK reads as the process stdout; backpressure propagates via the pipeline.
    const outPass = new PassThrough();
    tapStream(childStdout, outPass, "out", guarded, { captureRaw, seq: seqSource(), trace });

    return {
      stdin: inPass,
      stdout: outPass,
      get killed(): boolean {
        return child.killed;
      },
      get exitCode(): number | null {
        return child.exitCode;
      },
      kill(signal: NodeJS.Signals): boolean {
        return child.kill(signal);
      },
      // `any[]` (not `unknown[]`) so this single impl is assignable to BOTH the SDK's
      // `on('exit', (code, signal))` and `on('error', (error))` overloads — the SDK owns
      // the concrete listener types; we forward opaquely to the child.
      on(event: "exit" | "error", listener: (...args: any[]) => void): void {
        child.on(event, listener);
      },
      once(event: "exit" | "error", listener: (...args: any[]) => void): void {
        child.once(event, listener);
      },
      off(event: "exit" | "error", listener: (...args: any[]) => void): void {
        child.off(event, listener);
      },
    };
  };
}
