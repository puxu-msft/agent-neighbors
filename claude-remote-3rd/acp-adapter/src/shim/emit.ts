/**
 * Form-B shim — the secure JSONL file sink (§9.6/§9.7). Persists {@link ShimFrameRecord}s
 * to an operator-owned capture file with three hard security properties:
 *
 *   1. **Owner-only, no symlink escape.** The target opens `O_NOFOLLOW` at mode `0600`
 *      (its dir `0700`); a pre-existing group/other-accessible target or a symlink
 *      escaping the intended dir is REFUSED at construction with {@link ShimConfigError}
 *      (fail-closed) rather than silently written through.
 *   2. **Line-atomic writes.** Each {@link ShimFrameSink.emit} is exactly ONE `writeSync`
 *      of `serializeRecord()+"\n"` to an `O_APPEND` fd — complete lines never interleave
 *      and a crash mid-write can leave at most one truncated trailing line.
 *   3. **Bounded rotation ring.** At `rotateBytes` the file rotates into a drop-oldest
 *      ring of at most `retain` files (`out`, `out.1`, …); successors stay `0600`.
 *
 * `emit` is fail-open (§8): I/O errors are swallowed (the tap must never crash the wire),
 * whereas the construction-time security refusals throw — those are operator config
 * errors, surfaced loudly.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { ShimConfigError } from "./config.ts";
import { serializeRecord, type ShimFrameRecord } from "./record.ts";
import type { ShimConfig } from "./config.ts";
import type { ShimFrameSink } from "./sink.ts";

/** Open flags for the capture file: append-only, create-if-absent, never follow a symlink. */
const OPEN_FLAGS =
  fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW;

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

/**
 * Create a secure JSONL file sink at `cfg.out`. Refuses (throws {@link ShimConfigError})
 * before any write if the target is group/other-accessible or a symlink escaping its
 * intended directory. Thereafter every `emit` appends exactly one serialized line and, on
 * crossing `cfg.rotateBytes`, rotates into a bounded ring of `cfg.retain` files
 * (drop-oldest). See the module header for the full contract.
 */
export function createJsonlSink(
  cfg: Pick<ShimConfig, "out" | "rotateBytes" | "retain">,
): ShimFrameSink {
  const out = cfg.out;
  if (out === undefined) {
    throw new ShimConfigError("createJsonlSink requires cfg.out");
  }
  const resolved = path.resolve(out);
  const dir = path.dirname(resolved);
  const rotateBytes = cfg.rotateBytes;
  const retain = cfg.retain;

  ensureSecureDir(dir);
  refuseSymlinkEscape(resolved, dir);

  let fd = openSecure(resolved);
  let bytes = fs.fstatSync(fd).size;
  let closed = false;

  /** Rotate the current file into the drop-oldest ring, then reopen a fresh `out` (0600).
   *  The ring holds at most `retain` files TOTAL (the active file + up to `retain-1`
   *  successors `out.1`…`out.{retain-1}`, newest = lowest index). */
  function rotate(): void {
    fs.closeSync(fd);
    if (retain <= 1) {
      // No successors are kept — the active file IS the whole ring. Drop its history by
      // recreating it fresh (0600) so the ring stays at exactly one file.
      fs.rmSync(resolved, { force: true });
      fd = openSecure(resolved);
      bytes = 0;
      return;
    }
    // Shift the successors: the newest allowed successor index is `retain - 1`. Anything
    // that would land beyond it is dropped (drop-oldest); everything else moves up by one.
    for (let i = retain - 1; i >= 1; i--) {
      const older = `${resolved}.${i}`;
      if (!fs.existsSync(older)) {
        continue;
      }
      if (i === retain - 1) {
        fs.rmSync(older, { force: true }); // drop the oldest to stay within the ring
      } else {
        fs.renameSync(older, `${resolved}.${i + 1}`);
      }
    }
    // The active file becomes the newest successor (rename preserves its 0600 mode).
    fs.renameSync(resolved, `${resolved}.1`);
    fd = openSecure(resolved);
    bytes = 0;
  }

  return {
    emit(r: ShimFrameRecord): void {
      if (closed) return;
      try {
        // Rotate BEFORE writing so the active file always holds the newest line and we
        // never leave an empty active file behind.
        if (retain >= 1 && bytes >= rotateBytes && bytes > 0) {
          rotate();
        }
        const line = serializeRecord(r) + "\n";
        // ONE writeSync per emit = one append syscall: line-atomic, crash-partial-safe.
        fs.writeSync(fd, line);
        bytes += Buffer.byteLength(line);
      } catch {
        // Fail-open (§8): a capture I/O error must never reach the wire. Dropped silently
        // here; higher layers own drop-counting/diagnostics (which never carry `raw`, N2).
      }
    },
    async flush(): Promise<void> {
      if (closed) return;
      try {
        fs.fsyncSync(fd);
      } catch {
        /* fail-open */
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        fs.fsyncSync(fd);
      } catch {
        /* fail-open */
      }
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed / gone */
      }
    },
  };
}

/** Ensure the parent dir exists at 0700. A freshly-created dir gets 0700; an existing dir
 *  is left as the operator set it (we do not force-chmod a possibly-shared directory). */
function ensureSecureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
}

/**
 * Realpath belt-and-suspenders for {@link OPEN_FLAGS}'s `O_NOFOLLOW`: if `out` already
 * exists and its canonical location is NOT directly inside the canonical intended dir, it
 * is a symlink escaping the dir — refuse. (`O_NOFOLLOW` is the race-free enforcement at
 * open time; this catches the escape explicitly for a clear error.)
 */
function refuseSymlinkEscape(resolved: string, dir: string): void {
  let realDir: string;
  try {
    realDir = fs.realpathSync(dir);
  } catch (err) {
    throw new ShimConfigError(`cannot resolve capture dir ${dir}: ${String(err)}`);
  }
  const st = lstatOrUndefined(resolved);
  if (st === undefined) return; // absent → O_NOFOLLOW guards the create
  if (st.isSymbolicLink()) {
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(resolved);
    } catch {
      throw new ShimConfigError(`capture target ${resolved} is a symlink to a missing path`);
    }
    if (path.dirname(realTarget) !== realDir) {
      throw new ShimConfigError(`capture target ${resolved} is a symlink escaping ${realDir}`);
    }
    // Even a same-dir symlink is refused: the capture file must be a real regular file.
    throw new ShimConfigError(`capture target ${resolved} must not be a symlink`);
  }
}

function lstatOrUndefined(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch {
    return undefined;
  }
}

/**
 * Open `resolved` append-only with `O_NOFOLLOW` at 0600, then verify via `fstat` that the
 * fd is owner-only. A pre-existing group/other-accessible target (`O_CREAT` does not
 * re-chmod it) is refused with {@link ShimConfigError}; a symlink final component makes
 * the open itself fail (`ELOOP`), also refused.
 */
function openSecure(resolved: string): number {
  let fd: number;
  try {
    fd = fs.openSync(resolved, OPEN_FLAGS, FILE_MODE);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ELOOP") {
      throw new ShimConfigError(`capture target ${resolved} is a symlink (O_NOFOLLOW refused)`);
    }
    throw new ShimConfigError(`cannot open capture target ${resolved}: ${String(err)}`);
  }
  const mode = fs.fstatSync(fd).mode;
  if ((mode & 0o077) !== 0) {
    fs.closeSync(fd);
    throw new ShimConfigError(
      `capture target ${resolved} is group/other-accessible (mode ${(mode & 0o777).toString(8)}); refusing`,
    );
  }
  return fd;
}
