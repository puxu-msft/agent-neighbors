/**
 * SSE header-flush priming for Bun's streamable-HTTP transport (design §12 / plan §7
 * Phase 3). Extracted from listen.ts so this load-bearing correctness logic is a
 * UNIT (not hidden in the coverage-ignored Bun I/O shell — plan §11 M3).
 *
 * The two Bun-specific facts this file encodes were established empirically against
 * `@agentclientprotocol/sdk` 1.0.0 on Bun 1.3.14 (probes recorded in the plan's Phase-3
 * as-built notes):
 *   1. Bun withholds a streaming Response's HEADERS until the body's FIRST byte. The
 *      streamable-HTTP client `await`s the SSE GET response headers (its `onOpen`,
 *      http-stream.js) BEFORE it POSTs a session message, but the SDK's SSE body stays
 *      silent until it HAS a frame to send — which needs that POST. The two wait on each
 *      other; the deadlock breaks only at the SDK's 15s keep-alive → a ~15s stall on the
 *      first server→client turn. Prepending one keep-alive comment flushes the headers at
 *      once. (Proven by the http leg of test/transport-parity.test.ts: reverting the
 *      prime makes that leg hang to the 5s test timeout.)
 *   2. Bun reaps a connection whose stream is idle for longer than `idleTimeout` seconds
 *      (effective reap ≈ `idleTimeout` + a small constant — near 2× at tiny settings,
 *      converging to just above the setting at large ones; measured idle=2→~4s, idle=10→~12s).
 *      The SDK keeps the SSE stream alive with a comment every {@link SSE_KEEPALIVE_SECONDS}s,
 *      and that write DOES reset Bun's idle timer — so `idleTimeout` MUST exceed that interval,
 *      else a live-but-quiet stream (a turn whose first token takes a while) is reaped before a
 *      keep-alive can save it and the client sees a stream error. Bun's default (10s) reaps at
 *      ~12s, EARLIER than the 15s keep-alive → the reaping default we must override.
 */

/** The SDK's SSE keep-alive interval (server.js `setInterval(..., 15_000)`). The idle
 *  timeout MUST stay above this or a quiet-but-live stream is reaped before a keep-alive. */
export const SSE_KEEPALIVE_SECONDS = 15;

/** The Bun.serve `idleTimeout` we ship (Bun's documented max). Chosen ABOVE
 *  {@link SSE_KEEPALIVE_SECONDS} so the keep-alive always resets the timer on a live
 *  stream; a genuinely dead socket is still reaped (a bit past this setting), and the
 *  per-session subprocess is independently reclaimed by the registry's idle eviction
 *  (plan §5/M2), so the longer socket-linger window is bounded where it matters. */
export const SSE_IDLE_TIMEOUT_SECONDS = 255;

/** An SSE comment (`:\n\n`) — byte-identical to the SDK's own `serializeSseKeepAlive`,
 *  which the SSE parser ignores (only `data:` lines are events). */
const SSE_PRIME = new TextEncoder().encode(":\n\n");

/**
 * Prime a `text/event-stream` response so Bun flushes its headers immediately: wrap the
 * body in a stream that emits one keep-alive comment first, then pumps the original
 * frames. Non-SSE responses (the POST replies) pass through untouched. See the fact (1)
 * above for why this is required on Bun.
 */
export function primeSseHeaders(res: Response): Response {
  const ct = res.headers.get("content-type") ?? "";
  if (!ct.includes("text/event-stream") || !res.body) {
    return res;
  }
  const reader = res.body.getReader();
  let primed = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!primed) {
        primed = true;
        controller.enqueue(SSE_PRIME); // first byte → Bun flushes the headers now
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
      } else {
        controller.enqueue(value);
      }
    },
    // Propagate downstream cancellation to the SDK's SSE body — and AWAIT it so the
    // derived stream's cancel completes only once the underlying read is torn down
    // (never-swallow-errors: a cancel rejection surfaces rather than being dropped).
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
  return new Response(body, { status: res.status, headers: res.headers });
}
