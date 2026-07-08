/**
 * Form-B shim — the secure JSONL file sink (§9.6/§9.7). Persists {@link ShimFrameRecord}s
 * to an operator-owned capture file with three hard security properties:
 *
 *   1. **Owner-only, no escape.** The target opens `O_NOFOLLOW` at mode `0600` (its dir
 *      `0700`); a pre-existing group/other-accessible target, a group/other-WRITABLE
 *      parent dir, a symlink escaping the intended dir, or a hardlinked target is REFUSED
 *      at construction with {@link ShimConfigError} (fail-closed), not written through.
 *   2. **Line-atomic writes.** Each {@link ShimFrameSink.emit} appends exactly ONE
 *      `serializeRecord()+"\n"` to an `O_APPEND` fd, looping over short writes so a
 *      non-crash partial never lands mid-file — complete lines never interleave and only a
 *      real crash mid-write can leave at most one truncated TRAILING line.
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
  // The ring always holds ≥1 file; a direct caller passing 0/negative/non-integer would
  // otherwise disable the bound (config's parsePositiveInt already guarantees ≥1).
  const retain = Math.max(1, Math.floor(cfg.retain));

  ensureSecureDir(dir);
  refuseSymlinkEscape(resolved, dir);

  let fd = openSecure(resolved);
  let bytes = fs.fstatSync(fd).size;
  let closed = false;
  // Set once a rotation/reopen fails structurally: the fd is then unusable, so further
  // emits become no-ops instead of spin-throwing `EBADF` on a dead fd every frame.
  let dead = false;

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
      if (closed || dead) {
        return;
      }
      // Rotate BEFORE writing so the active file always holds the newest line and we never
      // leave an empty active file behind. A rotation/reopen failure is STRUCTURAL (the fd
      // is gone) — mark the sink dead and stop, rather than spin on a dead fd every frame.
      if (retain >= 1 && bytes >= rotateBytes && bytes > 0) {
        try {
          rotate();
        } catch {
          dead = true;
          return;
        }
      }
      try {
        const line = serializeRecord(r) + "\n";
        writeLine(fd, line);
        bytes += Buffer.byteLength(line, "utf8");
      } catch {
        // Fail-open (§8): a transient capture I/O error must never reach the wire, and must
        // not permanently kill capture — the sink stays alive for the next frame. Dropped
        // silently here; higher layers own drop-counting/diagnostics (never carry `raw`, N2).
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

/** Ensure the parent dir exists at 0700. A freshly-created dir is 0700; an existing dir is
 *  left as the operator set it EXCEPT that a group/other-WRITABLE dir is refused — a
 *  writable parent lets another user swap/relink the capture file out from under us
 *  (defeating O_NOFOLLOW between operations), so it is a fail-closed config error. */
function ensureSecureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const mode = fs.statSync(dir).mode;
  if ((mode & 0o022) !== 0) {
    throw new ShimConfigError(
      `capture dir ${dir} is group/other-writable (mode ${(mode & 0o777).toString(8)}); refusing`,
    );
  }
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
  const st = fs.fstatSync(fd);
  if ((st.mode & 0o077) !== 0) {
    fs.closeSync(fd);
    throw new ShimConfigError(
      `capture target ${resolved} is group/other-accessible (mode ${(st.mode & 0o777).toString(8)}); refusing`,
    );
  }
  // A hardlink (nlink > 1) shares another inode's bytes/mode — O_NOFOLLOW and the perm
  // check both pass, yet capture would append into the linked file. A fresh/own capture
  // file always has nlink 1, so refuse anything else (target-integrity, fail-closed).
  if (st.nlink > 1) {
    fs.closeSync(fd);
    throw new ShimConfigError(
      `capture target ${resolved} has ${st.nlink} hardlinks; refusing (target integrity)`,
    );
  }
  return fd;
}

/**
 * Append `line` to `fd` as ONE logical record, looping over short writes. `fs.writeSync`
 * issues a single `write(2)` and returns the bytes actually written — it does NOT loop, so
 * a signal-interrupted (`EINTR`) or otherwise short write would leave a partial line MID
 * file and desync the rotation byte counter. Looping until the whole `line` is written
 * keeps the "exactly one complete line per emit" invariant for every non-crash path; only
 * a real crash (SIGKILL) mid-`write` can leave the single allowed truncated TRAILING line.
 */
function writeLine(fd: number, line: string): void {
  const buf = Buffer.from(line, "utf8");
  let off = 0;
  while (off < buf.length) {
    off += fs.writeSync(fd, buf, off, buf.length - off);
  }
}
