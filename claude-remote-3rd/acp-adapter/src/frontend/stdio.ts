import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { serve } from "../serve.ts";

/**
 * The `agent` front-end: run the ACP agent as a stdio subprocess (the default,
 * one-connection-per-process transport). This is the thin I/O shell formerly
 * inlined in index.ts — a spawned-subprocess path, so in-process coverage cannot
 * see it; it is coverage-excluded and validated end-to-end by test/smoke.test.ts.
 */
export function runStdio(): void {
  // stdout is the ACP NDJSON channel; redirect every console.* sink to stderr so
  // stray logging can never corrupt the wire (the stock adapter does the same).
  console.log = console.error;
  console.info = console.error;
  console.warn = console.error;
  console.debug = console.error;

  const output = Writable.toWeb(process.stdout) as unknown as WritableStream<Uint8Array>;
  const input = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
  const { connection } = serve(ndJsonStream(output, input));

  function shutdown(): void {
    process.exit(0);
  }

  // Exit cleanly when the ACP connection closes (stdin EOF / transport error).
  // Without this, `process.stdin.resume()` keeps the event loop alive forever,
  // accumulating orphan subprocesses — a known WSL failure mode in this repo's
  // lineage (see neighbors exit-on-disconnect). serve() already disposes the
  // agent's sessions on close; this just ends the process.
  connection.closed.then(shutdown).catch(shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  // Keep the process alive while the connection is open.
  process.stdin.resume();
}
