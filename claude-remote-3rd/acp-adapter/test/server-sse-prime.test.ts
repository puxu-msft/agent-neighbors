import { describe, expect, it } from "bun:test";
import {
  primeSseHeaders,
  SSE_IDLE_TIMEOUT_SECONDS,
  SSE_KEEPALIVE_SECONDS,
} from "../src/server/sse-prime.ts";

// Unit tests for the SSE header-flush priming (plan §7 Phase 3 / §11 M3 — the load-
// bearing correctness logic is a UNIT, not buried in the coverage-ignored Bun shell).
// The END-TO-END proof that priming eliminates the ~15s first-turn stall on a real
// Bun.serve is the http leg of test/transport-parity.test.ts; here we pin the wrapper's
// contract (passthrough / prepend-first / cancel-propagation) + the idleTimeout invariant.

const enc = new TextEncoder();
const dec = new TextDecoder();

function sseResponse(chunks: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

async function drain(res: Response): Promise<string> {
  const reader = res.body!.getReader();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += dec.decode(value);
  }
  return out;
}

describe("primeSseHeaders", () => {
  it("passes a non-SSE response through untouched (same object)", () => {
    const res = new Response("hi", { headers: { "content-type": "application/json" } });
    expect(primeSseHeaders(res)).toBe(res);
  });

  it("passes a body-less response through untouched", () => {
    const res = new Response(null, {
      status: 204,
      headers: { "content-type": "text/event-stream" },
    });
    expect(primeSseHeaders(res)).toBe(res);
  });

  it("prepends exactly one keep-alive comment before the original frames, preserving order + status + headers", async () => {
    const res = sseResponse(["data: a\n\n", "data: b\n\n"]);
    const primed = primeSseHeaders(res);
    expect(primed).not.toBe(res);
    expect(primed.status).toBe(200);
    expect(primed.headers.get("content-type")).toBe("text/event-stream");
    // The `:\n\n` prime is FIRST (forces Bun to flush headers), then the frames in order.
    expect(await drain(primed)).toBe(":\n\n" + "data: a\n\n" + "data: b\n\n");
  });

  it("propagates cancellation to the underlying SDK stream (and awaits it)", async () => {
    let cancelled: unknown = "NOT-CANCELLED";
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(enc.encode("data: x\n\n")); // never closes → stays open
      },
      cancel(reason) {
        cancelled = reason;
      },
    });
    const primed = primeSseHeaders(
      new Response(upstream, { headers: { "content-type": "text/event-stream" } }),
    );
    const reader = primed.body!.getReader();
    await reader.read(); // pulls the prime
    await reader.cancel("client gone");
    expect(cancelled).toBe("client gone");
  });
});

describe("SSE timeout invariant (the property the idleTimeout fix depends on)", () => {
  it("the shipped idleTimeout stays ABOVE the SDK keep-alive interval", () => {
    // If this fails, a quiet-but-live SSE stream would be reaped before a keep-alive can
    // reset Bun's idle timer — the exact production bug (a turn whose first token takes a
    // while errors out). Reverting idleTimeout toward Bun's reaping default trips this.
    expect(SSE_IDLE_TIMEOUT_SECONDS).toBeGreaterThan(SSE_KEEPALIVE_SECONDS);
  });
});
