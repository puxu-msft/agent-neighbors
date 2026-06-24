#!/usr/bin/env node
import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { serve } from "./serve.ts";

// This file is the thin I/O shell: it builds an ACP NDJSON stream over the
// process's stdio, redirects logging off the wire, and manages process
// lifecycle. It only runs in the spawned subprocess, so v8 in-process coverage
// cannot see it — it is excluded from coverage and validated end-to-end by the
// stdio smoke test (test/smoke.test.ts). Keep the testable logic in serve.ts.

// stdout is the ACP NDJSON channel; redirect every console.* sink to stderr so
// stray logging can never corrupt the wire (the stock adapter does the same).
console.log = console.error;
console.info = console.error;
console.warn = console.error;
console.debug = console.error;

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
});

const output = Writable.toWeb(process.stdout) as unknown as WritableStream<Uint8Array>;
const input = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
const { connection } = serve(ndJsonStream(output, input));

function shutdown(): void {
  process.exit(0);
}

// Exit cleanly when the ACP connection closes (stdin EOF / transport error).
// Without this, `process.stdin.resume()` keeps the event loop alive forever,
// which accumulates orphan subprocesses — a known WSL failure mode in this
// repo's lineage (see neighbors exit-on-disconnect).
connection.closed.then(shutdown).catch(shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// Keep the process alive while the connection is open.
process.stdin.resume();
