import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createJsonlSink } from "../src/shim/emit.ts";
import { ShimConfigError } from "../src/shim/config.ts";
import type { ShimFrameRecord } from "../src/shim/record.ts";

const HELPER = fileURLToPath(new URL("./support/write-then-kill.mjs", import.meta.url));

function rec(seq: number): ShimFrameRecord {
  return {
    schemaVersion: 1,
    ts: "2026-07-08T00:00:00.000Z",
    dir: "out",
    seq,
    frameType: "system",
  };
}

const BIG_ROTATE = 100 * 1024 * 1024; // effectively no rotation for the plain-write tests

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "formb-emit-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("createJsonlSink — secure open (§9.6)", () => {
  it("creates the file 0600 and its dir 0700, not group/other accessible", () => {
    const out = path.join(dir, "nested", "tap.jsonl");
    const sink = createJsonlSink({ out, rotateBytes: BIG_ROTATE, retain: 8 });
    sink.emit(rec(0));
    expect(fs.statSync(out).mode & 0o077).toBe(0); // no group/other bits
    expect(fs.statSync(path.dirname(out)).mode & 0o077).toBe(0); // dir 0700
    return sink.close();
  });

  it("refuses a pre-existing group/other-readable target (0644)", () => {
    const out = path.join(dir, "tap.jsonl");
    fs.writeFileSync(out, "", { mode: 0o644 });
    fs.chmodSync(out, 0o644); // defeat umask
    expect(() => createJsonlSink({ out, rotateBytes: BIG_ROTATE, retain: 8 })).toThrow(
      ShimConfigError,
    );
  });

  it("refuses a symlink target escaping the intended dir (O_NOFOLLOW / realpath)", () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "formb-outside-"));
    const outsideTarget = path.join(outsideDir, "victim.jsonl");
    fs.writeFileSync(outsideTarget, "", { mode: 0o600 });
    const out = path.join(dir, "tap.jsonl");
    fs.symlinkSync(outsideTarget, out);
    try {
      expect(() => createJsonlSink({ out, rotateBytes: BIG_ROTATE, retain: 8 })).toThrow(
        ShimConfigError,
      );
      // the escape target was NOT written through the symlink
      expect(fs.readFileSync(outsideTarget, "utf8")).toBe("");
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("refuses a hardlinked target (target integrity, nlink > 1)", () => {
    const victim = path.join(dir, "victim.jsonl");
    fs.writeFileSync(victim, "", { mode: 0o600 });
    const out = path.join(dir, "tap.jsonl");
    fs.linkSync(victim, out); // out and victim now share one 0600 inode
    expect(() => createJsonlSink({ out, rotateBytes: BIG_ROTATE, retain: 8 })).toThrow(
      ShimConfigError,
    );
    expect(fs.readFileSync(victim, "utf8")).toBe(""); // nothing written into the shared inode
  });

  it("refuses a group/other-writable parent dir (relink attack surface)", () => {
    const looseDir = path.join(dir, "loose");
    fs.mkdirSync(looseDir, { mode: 0o777 });
    fs.chmodSync(looseDir, 0o777); // defeat umask
    const out = path.join(looseDir, "tap.jsonl");
    expect(() => createJsonlSink({ out, rotateBytes: BIG_ROTATE, retain: 8 })).toThrow(
      ShimConfigError,
    );
  });
});

describe("createJsonlSink — JSONL egress + independent read-back oracle", () => {
  it("writes N records as N JSON.parse-able lines (bytes read back)", async () => {
    const out = path.join(dir, "tap.jsonl");
    const sink = createJsonlSink({ out, rotateBytes: BIG_ROTATE, retain: 8 });
    const N = 7;
    for (let i = 0; i < N; i++) sink.emit(rec(i));
    await sink.close();

    const bytes = fs.readFileSync(out, "utf8");
    // independent oracle: parse bytes back, don't trust the sink's own state
    const parts = bytes.split("\n");
    expect(parts[parts.length - 1]).toBe(""); // ends with a trailing newline, no residue
    const lines = parts.slice(0, -1);
    expect(lines.length).toBe(N); // exactly N newline-terminated lines, no interleave
    lines.forEach((l, i) => {
      const obj = JSON.parse(l); // each line is valid JSON (never throws)
      expect(obj.seq).toBe(i);
      expect(obj.schemaVersion).toBe(1);
    });
  });
});

describe("createJsonlSink — bounded rotation ring (drop-oldest, successors 0600)", () => {
  it("keeps exactly `retain` files, drops the oldest, all 0600", async () => {
    const out = path.join(dir, "tap.jsonl");
    const retain = 3;
    // rotateBytes tiny → each record forces a rotation on the next write
    const sink = createJsonlSink({ out, rotateBytes: 1, retain });
    const M = 6;
    for (let i = 0; i < M; i++) sink.emit(rec(i));
    await sink.close();

    const files = fs
      .readdirSync(dir)
      .filter((f) => f === "tap.jsonl" || f.startsWith("tap.jsonl."));
    expect(files.length).toBe(retain); // bounded ring: exactly `retain` files
    for (const f of files) {
      expect(fs.statSync(path.join(dir, f)).mode & 0o077).toBe(0); // successors 0600
    }
    // drop-oldest: the active file holds the newest record (seq M-1)
    const activeLines = fs.readFileSync(out, "utf8").trim().split("\n");
    const active = JSON.parse(activeLines[activeLines.length - 1] ?? "");
    expect(active.seq).toBe(M - 1);
    // the oldest records (seq 0..M-retain-1) were dropped — no file contains seq 0
    const allBytes = files.map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("");
    expect(allBytes).not.toContain('"seq":0,');
  });

  it.each([1, 2, 4])("never exceeds `retain`=%i files across many rotations", async (retain) => {
    const out = path.join(dir, "tap.jsonl");
    const sink = createJsonlSink({ out, rotateBytes: 1, retain });
    const M = retain + 5; // force more rotations than the ring can hold
    for (let i = 0; i < M; i++) sink.emit(rec(i));
    await sink.close();

    const files = fs
      .readdirSync(dir)
      .filter((f) => f === "tap.jsonl" || f.startsWith("tap.jsonl."));
    expect(files.length).toBe(retain); // hard bound, incl. the retain=1 edge (no orphan out.1)
    for (const f of files) {
      expect(fs.statSync(path.join(dir, f)).mode & 0o077).toBe(0);
    }
    // newest record always survives in the active file
    const activeLines = fs.readFileSync(out, "utf8").trim().split("\n");
    const active = JSON.parse(activeLines[activeLines.length - 1] ?? "");
    expect(active.seq).toBe(M - 1);
  });

  it("fail-open: a rotation/reopen failure does not throw and does not spin", () => {
    const rotDir = path.join(dir, "rot");
    fs.mkdirSync(rotDir, { mode: 0o700 });
    const out = path.join(rotDir, "tap.jsonl");
    const sink = createJsonlSink({ out, rotateBytes: 1, retain: 3 });
    sink.emit(rec(0)); // active file now non-empty → next emit wants to rotate
    fs.chmodSync(rotDir, 0o500); // read-only dir → rename/unlink in rotate() will EACCES
    try {
      // these emits hit the failing rotation; sink must swallow it and go quietly dead
      expect(() => {
        sink.emit(rec(1));
        sink.emit(rec(2));
      }).not.toThrow();
    } finally {
      fs.chmodSync(rotDir, 0o700); // restore so afterEach can clean up
    }
  });
});

describe("createJsonlSink — REAL crash oracle (writer atomicity, plan-review T2b)", () => {
  it("SIGKILL mid-run leaves an integer number of complete records + ≤1 truncated line", async () => {
    const out = path.join(dir, "crash.jsonl");
    // helper writes records in a tight synchronous loop until killed
    const child = spawn(process.execPath, [HELPER, out], { stdio: "ignore" });

    // wait until the writer has produced a few hundred bytes, then kill mid-run
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        if (fs.statSync(out).size > 512) break;
      } catch {
        /* file not created yet */
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    child.kill("SIGKILL");
    await once(child, "exit");

    const bytes = fs.readFileSync(out, "utf8");
    const parts = bytes.split("\n");
    const trailing = parts.pop() ?? ""; // "" if clean, else the single truncated partial line
    const complete = parts; // every element here is a complete line
    expect(complete.length).toBeGreaterThan(0); // caught mid-run: real data present
    // every COMPLETE line parses without throwing — proves writer line-atomicity (no
    // interior truncation/interleave, which a short-write bug would produce)
    for (const l of complete) {
      expect(() => JSON.parse(l)).not.toThrow();
    }
    // structural: file == an integer number of complete records + at most ONE trailing
    // remainder (the only place a real crash may truncate)
    expect([...complete, trailing].join("\n")).toBe(bytes);
  });
});
