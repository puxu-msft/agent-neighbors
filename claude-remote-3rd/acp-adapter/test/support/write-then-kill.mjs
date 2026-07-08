/**
 * Form-B crash oracle (Phase 2, plan-review T2b). A REAL writer that the test SIGKILLs
 * mid-run to prove line-atomicity on the actual writer path — not a faked partial line.
 *
 * Usage: `<runtime> write-then-kill.mjs <out-path> [count]`
 * Opens the secure JSONL sink at <out-path> and emits records in a tight synchronous
 * loop (each `emit` = one `writeSync` of `serializeRecord()+"\n"`), never exiting on its
 * own within the test window, so the parent's SIGKILL always lands mid-stream. On disk
 * this must leave an integer number of complete `\n`-terminated JSON lines plus at most
 * one truncated trailing line. Spawned via `process.execPath` (runtime-agnostic, §11).
 */

import { createJsonlSink } from "../../src/shim/emit.ts";

const out = process.argv[2];
if (!out) {
  process.stderr.write("usage: write-then-kill.mjs <out-path> [count]\n");
  process.exit(2);
}
// A large cap so a failed SIGKILL still terminates the process instead of spinning
// forever; the parent normally kills us long before this is reached.
const cap = Number(process.argv[3]) || 10_000_000;

// No rotation: a single file makes the crash oracle unambiguous.
const sink = createJsonlSink({ out, rotateBytes: 1024 * 1024 * 1024, retain: 8 });

for (let seq = 0; seq < cap; seq++) {
  sink.emit({
    schemaVersion: 1,
    ts: new Date().toISOString(),
    dir: "out",
    seq,
    frameType: "system",
  });
}

// Unreached under the test (we get SIGKILLed first); clean up if the cap is hit.
await sink.close();
