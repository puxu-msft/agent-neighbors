import { describe, expect, it } from "bun:test";
import {
  createSessionRuntime,
  type CreateQueryParams,
  type LongLivedQuery,
  type QueryFactory,
} from "../src/consumer.ts";
import { createInitialState } from "../src/reducer/state.ts";
import {
  resolveRewindUuid,
  userUuidForMessageId,
  type MessageIndex,
} from "../src/reducer/rewind.ts";
import { decodeSteered } from "../src/helper/steered.ts";
import type { SdkMessage, SdkUserMessage } from "../src/reducer/types.ts";
import type { TurnConnection } from "../src/turn.ts";
import type { ResolvePermission } from "../src/driver/types.ts";

// Contract tests for the long-lived per-session consumer (Phase B). The consumer is
// the risk-concentrated code (turn correlation, settle-at-result, cancel/backstop,
// orphan skip, husk, process-death). The ONLY safety net is a PROGRAMMABLE fake
// query that can emit the ADVERSARIAL interleavings the consumer exists to handle —
// a happy-path-only fake is self-consistent, not an oracle (self-consistent-needs-
// independent-oracle). The fake here lets a test drive emissions relative to the
// pushed input with explicit timing.

// ---- programmable fake query --------------------------------------------------

/** A test-driven {@link LongLivedQuery}: the test reads the pushed input (to learn
 *  the runtime-generated promptUuid) and then emits scripted messages / finishes /
 *  throws with explicit ordering. */
class FakeQuery implements LongLivedQuery {
  interruptCalls = 0;
  closed = false;
  /** Fires on `interrupt()` — a test uses it to script post-interrupt behaviour
   *  (emit an idle, stay wedged, throw). */
  onInterrupt?: () => void;
  /** When set, `next()` rejects with this instead of yielding (process-death path). */
  private thrown: unknown;
  private hasThrown = false;

  private outQueue: Array<IteratorResult<SdkMessage, void>> = [];
  private outWaiters: Array<{
    resolve: (r: IteratorResult<SdkMessage, void>) => void;
    reject: (e: unknown) => void;
  }> = [];
  private ended = false;

  private pushedInputs: SdkUserMessage[] = [];
  private inputWaiters: Array<(m: SdkUserMessage) => void> = [];

  /** Called by the factory's drain loop with each message the runtime pushes. */
  feedInput(m: SdkUserMessage): void {
    const w = this.inputWaiters.shift();
    if (w) w(m);
    else this.pushedInputs.push(m);
  }
  /** Await the next prompt the runtime pushed (its stamped uuid drives the echo). */
  takeInput(): Promise<SdkUserMessage> {
    const buffered = this.pushedInputs.shift();
    if (buffered) return Promise.resolve(buffered);
    return new Promise((res) => this.inputWaiters.push(res));
  }

  /** Emit one SDK message downstream to the consumer. */
  emit(msg: SdkMessage): void {
    if (this.ended) return;
    const w = this.outWaiters.shift();
    if (w) w.resolve({ value: msg, done: false });
    else this.outQueue.push({ value: msg, done: false });
  }
  /** End the stream (done) — the consumer's stream-end path fires. */
  finish(): void {
    this.ended = true;
    let w: { resolve: (r: IteratorResult<SdkMessage, void>) => void } | undefined;
    while ((w = this.outWaiters.shift())) w.resolve({ value: undefined as never, done: true });
  }
  /** Make the current/next `next()` reject (process death / stream error). */
  throwNext(error: unknown): void {
    this.thrown = error;
    this.hasThrown = true;
    const w = this.outWaiters.shift();
    if (w) w.reject(error);
  }

  next(): Promise<IteratorResult<SdkMessage, void>> {
    const buffered = this.outQueue.shift();
    if (buffered) return Promise.resolve(buffered);
    if (this.hasThrown) return Promise.reject(this.thrown);
    if (this.ended) return Promise.resolve({ value: undefined as never, done: true });
    return new Promise((resolve, reject) => this.outWaiters.push({ resolve, reject }));
  }
  async interrupt(): Promise<void> {
    this.interruptCalls++;
    this.onInterrupt?.();
  }
  setModelCalls: Array<string | undefined> = [];
  async setModel(model?: string): Promise<void> {
    this.setModelCalls.push(model);
  }
  close(): void {
    this.closed = true;
  }
  async initializationResult(): Promise<unknown> {
    return {};
  }
}

/** A factory that hands the created FakeQuery back to the test via a promise. */
function makeFactory(): { factory: QueryFactory; firstQuery: Promise<FakeQuery> } {
  let resolveFirst!: (q: FakeQuery) => void;
  const firstQuery = new Promise<FakeQuery>((r) => (resolveFirst = r));
  let handed = false;
  const factory: QueryFactory = async (params) => {
    const fq = new FakeQuery();
    if (!handed) {
      handed = true;
      resolveFirst(fq);
    }
    // Drain the runtime's streaming input (the SDK's job) so the test can read the
    // pushed prompts and their stamped uuids.
    void (async () => {
      for await (const m of params.input) {
        fq.feedInput(m);
      }
    })();
    return fq;
  };
  return { factory, firstQuery };
}

// ---- SDK message builders -----------------------------------------------------

function echo(uuid: string, text = "hi"): SdkMessage {
  return {
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
    uuid,
    isReplay: true,
  } as unknown as SdkMessage;
}
function assistant(id: string, uuid: string, text = "hello"): SdkMessage {
  return {
    type: "assistant",
    parent_tool_use_id: null,
    uuid,
    message: {
      id,
      role: "assistant",
      model: "claude-opus-4-8[1m]",
      content: [{ type: "text", text }],
    },
  } as unknown as SdkMessage;
}
function result(
  usage: Record<string, number> = {},
  stop = "end_turn",
  opts: { cost?: number; numTurns?: number } = {},
): SdkMessage {
  return {
    type: "result",
    subtype: "success",
    uuid: "ur_" + Math.random().toString(36).slice(2),
    usage,
    total_cost_usd: opts.cost ?? 0,
    ...(opts.numTurns !== undefined ? { num_turns: opts.numTurns } : {}),
    stop_reason: stop,
  } as unknown as SdkMessage;
}
function idle(): SdkMessage {
  return { type: "system", subtype: "status", state: "idle", uuid: "ui" } as unknown as SdkMessage;
}
/** An assistant message carrying a tool_use block (PoC #2 steer framing: turn-1 does
 *  tool work at whose boundary a steer is injected). */
function toolUse(toolId: string, uuid: string, name = "Write"): SdkMessage {
  return {
    type: "assistant",
    parent_tool_use_id: null,
    uuid,
    message: {
      id: "msg_" + uuid,
      role: "assistant",
      model: "claude-opus-4-8[1m]",
      content: [{ type: "tool_use", id: toolId, name, input: { path: "step1.txt" } }],
    },
  } as unknown as SdkMessage;
}
/** A user message carrying a tool_result (NOT a replay echo) — turn-1's partial work. */
function toolResult(toolId: string, uuid: string): SdkMessage {
  return {
    type: "user",
    parent_tool_use_id: null,
    uuid,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolId, content: "ok" }],
    },
  } as unknown as SdkMessage;
}
/** A stream_event message_start (opens a streamed message → seeds currentStreamMessageId). */
function messageStart(id: string): SdkMessage {
  return {
    type: "stream_event",
    event: { type: "message_start", message: { id } },
    parent_tool_use_id: null,
  } as unknown as SdkMessage;
}
/** A stream_event text delta (fills streamedBlocks for dedup against the consolidated). */
function textDelta(text: string, index = 0): SdkMessage {
  return {
    type: "stream_event",
    event: { type: "content_block_delta", index, delta: { type: "text_delta", text } },
    parent_tool_use_id: null,
  } as unknown as SdkMessage;
}
// ---- harness ------------------------------------------------------------------

function recordingConnection(sessionUpdateDelayMs = 0): {
  connection: TurnConnection;
  frames: Array<Record<string, unknown>>;
} {
  const frames: Array<Record<string, unknown>> = [];
  const connection: TurnConnection = {
    async sessionUpdate(params) {
      if (sessionUpdateDelayMs > 0) {
        await new Promise((r) => setTimeout(r, sessionUpdateDelayMs));
      }
      frames.push((params as { update: Record<string, unknown> }).update);
    },
    async requestPermission() {
      return { outcome: { outcome: "selected", optionId: "allow" } } as never;
    },
    async notify() {},
  };
  return { connection, frames };
}

const noopPermission: ResolvePermission = (async () => ({
  behavior: "allow",
})) as unknown as ResolvePermission;

function makeRuntime(
  overrides: {
    forceCancelGraceMs?: number;
    onEvicted?: () => void;
    sessionUpdateDelayMs?: number;
  } = {},
) {
  const { factory, firstQuery } = makeFactory();
  const { connection, frames } = recordingConnection(overrides.sessionUpdateDelayMs);
  const index: MessageIndex = { byAcpId: new Map(), order: [] };
  const state = createInitialState();
  const runtime = createSessionRuntime({
    sessionId: "sess_1",
    cwd: "/tmp",
    connection,
    state,
    index,
    createQuery: factory,
    canUseTool: noopPermission,
    onEvicted: overrides.onEvicted,
    forceCancelGraceMs: overrides.forceCancelGraceMs,
  });
  return { runtime, firstQuery, frames, index, state };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

// ---- tests --------------------------------------------------------------------

describe("consumer — happy path", () => {
  it("settles a turn end_turn with the reducer's usage", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p = runtime.submit("hi");
    const fq = await firstQuery;
    const u = await fq.takeInput();
    fq.emit(echo(u.uuid!));
    fq.emit(assistant("msg_1", "uuid_1"));
    fq.emit(result({ input_tokens: 10, output_tokens: 5 }));
    const settle = await p;
    expect(settle.stopReason).toBe("end_turn");
    expect(settle.usage?.totalTokens).toBe(15);
  });
});

describe("consumer — TurnOutcome delivery (§4 P1.3)", () => {
  it("submit outcome carries cost/model/numTurns on the long-lived path", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p = runtime.submit("hi");
    const fq = await firstQuery;
    const u = await fq.takeInput();
    fq.emit(echo(u.uuid!));
    fq.emit(assistant("msg_1", "uuid_1")); // fake sets model "claude-opus-4-8[1m]"
    fq.emit(
      result({ input_tokens: 10, output_tokens: 5 }, "end_turn", { cost: 0.0042, numTurns: 3 }),
    );
    const outcome = await p;
    expect(outcome.costUsd).toBe(0.0042);
    // NB: fake-message pin (assistant() helper sets "[1m]"), distinct from the
    // real-fixture reducer tests which resolve "claude-opus-4-8".
    expect(outcome.model).toBe("claude-opus-4-8[1m]");
    expect(outcome.numTurns).toBe(3);
  });

  it("a stream-death boundary settle does NOT borrow a prior turn's cost/numTurns (CRITICAL-1)", async () => {
    const { runtime, firstQuery } = makeRuntime();
    // Turn 1 completes with a real cost.
    const p1 = runtime.submit("one");
    const fq = await firstQuery;
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!));
    fq.emit(assistant("msg_1", "uuid_1"));
    fq.emit(
      result({ input_tokens: 10, output_tokens: 5 }, "end_turn", { cost: 0.0099, numTurns: 2 }),
    );
    const o1 = await p1;
    expect(o1.costUsd).toBe(0.0099);

    // Turn 2's stream dies at the boundary (done) BEFORE its own result — it must NOT
    // inherit turn 1's cost/numTurns (they are legitimately absent; model may be present).
    const p2 = runtime.submit("two");
    const u2 = await fq.takeInput();
    fq.emit(echo(u2.uuid!));
    fq.emit(assistant("msg_2", "uuid_2"));
    fq.finish(); // stream done with no result for turn 2 (boundarySettle path)
    const o2 = await p2;
    expect(o2.stopReason).toBe("end_turn"); // boundarySettle non-cancelled branch
    expect(o2.costUsd).toBeUndefined();
    expect(o2.numTurns).toBeUndefined();
  });
});

describe("consumer — usage non-accretion across turns (C3)", () => {
  it("turn 2's usage excludes turn 1 (accumulated reset on activation)", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p1 = runtime.submit("one");
    const fq = await firstQuery;
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!));
    fq.emit(assistant("msg_1", "uuid_1"));
    fq.emit(result({ input_tokens: 10, output_tokens: 5 }));
    const s1 = await p1;
    expect(s1.usage?.totalTokens).toBe(15);

    const p2 = runtime.submit("two");
    const u2 = await fq.takeInput();
    fq.emit(echo(u2.uuid!));
    fq.emit(assistant("msg_2", "uuid_2"));
    fq.emit(result({ input_tokens: 20, output_tokens: 7 }));
    const s2 = await p2;
    // NOT 15 + 27 — the accumulator was reset on turn 2's activation.
    expect(s2.usage?.totalTokens).toBe(27);
  });
});

describe("consumer — out-of-order interleavings", () => {
  it("echo-after-result: an echo-less result promotes the head and settles", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p = runtime.submit("hi");
    const fq = await firstQuery;
    const u = await fq.takeInput();
    // Result arrives BEFORE the echo (compaction/local-only style).
    fq.emit(assistant("msg_1", "uuid_1"));
    fq.emit(result({ input_tokens: 3, output_tokens: 2 }));
    const settle = await p;
    expect(settle.stopReason).toBe("end_turn");
    expect(settle.usage?.totalTokens).toBe(5);
    // A late echo for the already-settled turn must be harmless.
    fq.emit(echo(u.uuid!));
    await tick();
  });

  it("trailing-idle-after-next-activation does not mis-settle the new turn", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p1 = runtime.submit("one");
    const fq = await firstQuery;
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!));
    fq.emit(assistant("msg_1", "uuid_1"));
    fq.emit(result({ input_tokens: 1, output_tokens: 1 }));
    await p1;
    // turn 2 activates, THEN turn 1's trailing idle lands — a non-cancelled idle
    // yields no settle, so turn 2 is untouched.
    const p2 = runtime.submit("two");
    const u2 = await fq.takeInput();
    fq.emit(echo(u2.uuid!));
    fq.emit(idle()); // stray idle
    fq.emit(assistant("msg_2", "uuid_2"));
    fq.emit(result({ input_tokens: 4, output_tokens: 4 }));
    const s2 = await p2;
    expect(s2.usage?.totalTokens).toBe(8);
  });
});

describe("consumer — cancel", () => {
  it("interrupt + trailing idle settles the active turn cancelled", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p = runtime.submit("hi");
    const fq = await firstQuery;
    const u = await fq.takeInput();
    fq.emit(echo(u.uuid!));
    fq.emit(assistant("msg_1", "uuid_1"));
    await tick();
    // Cancel: interrupt is called; the SDK yields a trailing idle → cancelled.
    fq.onInterrupt = () => fq.emit(idle());
    await runtime.cancel();
    const settle = await p;
    expect(settle.stopReason).toBe("cancelled");
    expect(fq.interruptCalls).toBe(1);
  });

  it("wedged SDK: the force-cancel backstop settles cancelled after the grace", async () => {
    const { runtime, firstQuery } = makeRuntime({ forceCancelGraceMs: 20 });
    const p = runtime.submit("hi");
    const fq = await firstQuery;
    const u = await fq.takeInput();
    fq.emit(echo(u.uuid!));
    fq.emit(assistant("msg_1", "uuid_1"));
    await tick();
    // interrupt does NOT make the SDK yield → the backstop must fire.
    await runtime.cancel();
    const settle = await p;
    expect(settle.stopReason).toBe("cancelled");
  });

  it("a post-cancel orphan result is NOT misattributed to the next turn (CRITICAL-1)", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p1 = runtime.submit("one");
    const fq = await firstQuery;
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!));
    fq.emit(assistant("msg_1", "uuid_1"));
    await tick();
    // Cancel: idle settles turn 1 cancelled BEFORE its terminal result arrives.
    fq.onInterrupt = () => fq.emit(idle());
    await runtime.cancel();
    expect((await p1).stopReason).toBe("cancelled");

    // Turn 2 is legitimately submitted (the runtime is no longer busy).
    const p2 = runtime.submit("two");
    const u2 = await fq.takeInput();
    // Turn 1's ORPHAN result arrives BEFORE turn 2's echo — it must be skipped, not
    // settle turn 2 (the bug the orphan counter closes).
    fq.emit(result({ input_tokens: 999, output_tokens: 999 }));
    await tick();
    // Turn 2 must still be in flight (the orphan did not settle it).
    expect(runtime.isBusy()).toBe(true);
    // Now turn 2 runs to completion with ITS OWN usage.
    fq.emit(echo(u2.uuid!));
    fq.emit(assistant("msg_2", "uuid_2"));
    fq.emit(result({ input_tokens: 4, output_tokens: 4 }));
    const s2 = await p2;
    expect(s2.stopReason).toBe("end_turn");
    expect(s2.usage?.totalTokens).toBe(8); // NOT 1998
  });

  it("a result arriving while cancelled+active settles cancelled, not end_turn (settle-gate)", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p = runtime.submit("hi");
    const fq = await firstQuery;
    const u = await fq.takeInput();
    fq.emit(echo(u.uuid!));
    fq.emit(assistant("msg_1", "uuid_1"));
    await tick();
    // interrupt yields the terminal result FIRST (while cancelled+active), THEN idle.
    fq.onInterrupt = () => {
      fq.emit(result({ input_tokens: 500, output_tokens: 500 }));
      fq.emit(idle());
    };
    await runtime.cancel();
    const settle = await p;
    // Must be "cancelled" — NOT end_turn with the 1000-token result usage.
    expect(settle.stopReason).toBe("cancelled");
    expect(settle.usage).toBeUndefined();
    // And no orphan is left expected (the result was consumed while active), so a
    // fresh turn settles normally.
    const p2 = runtime.submit("two");
    const u2 = await fq.takeInput();
    fq.emit(echo(u2.uuid!));
    fq.emit(result({ input_tokens: 2, output_tokens: 2 }));
    expect((await p2).usage?.totalTokens).toBe(4);
  });

  it("cancel BEFORE activation settles the queued turn cancelled (no hang, HIGH-3)", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p = runtime.submit("hi");
    const fq = await firstQuery;
    await fq.takeInput(); // pushed, but NO echo emitted → turn never activated
    // Cancel while the turn sits un-activated; a post-interrupt idle settles nothing
    // on its own — the queued turn must be settled cancelled by cancel() itself.
    fq.onInterrupt = () => fq.emit(idle());
    await runtime.cancel();
    const outcome = await Promise.race([
      p.then((s) => ({ hung: false as const, s })),
      new Promise<{ hung: true }>((r) => setTimeout(() => r({ hung: true }), 300)),
    ]);
    expect(outcome).toEqual({ hung: false, s: { stopReason: "cancelled" } });
  });

  it("backstop firing during a slow sessionUpdate still settles the turn (HIGH-2)", async () => {
    // sessionUpdate blocks 80ms; the backstop grace is 10ms — so the abort fires
    // while the consumer is parked in applyReduceResult (between abort races).
    const { runtime, firstQuery } = makeRuntime({
      forceCancelGraceMs: 10,
      sessionUpdateDelayMs: 80,
    });
    const p = runtime.submit("hi");
    const fq = await firstQuery;
    const u = await fq.takeInput();
    fq.emit(echo(u.uuid!));
    fq.emit(assistant("msg_1", "uuid_1")); // its sessionUpdate blocks 80ms
    await tick();
    // interrupt does NOT yield → the backstop must fire during the slow sessionUpdate.
    await runtime.cancel();
    const outcome = await Promise.race([
      p.then((s) => ({ hung: false as const, s })),
      new Promise<{ hung: true }>((r) => setTimeout(() => r({ hung: true }), 500)),
    ]);
    expect(outcome).toEqual({ hung: false, s: { stopReason: "cancelled" } });
  });

  it("an echo-less result (local-only command) still settles its turn", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p = runtime.submit("/compact");
    const fq = await firstQuery;
    await fq.takeInput(); // pushed, but the SDK never echoes a local-only command
    fq.emit(result({ input_tokens: 5, output_tokens: 5 }));
    const s = await p;
    expect(s.stopReason).toBe("end_turn");
    expect(s.usage?.totalTokens).toBe(10);
  });

  it("orphan on an empty queue does not leak the counter → echo-less next turn still settles (NEW-1)", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p1 = runtime.submit("one");
    const fq = await firstQuery;
    await fq.takeInput(); // never activated (no echo)
    await runtime.cancel(); // settles the queued turn cancelled + expects one orphan
    expect((await p1).stopReason).toBe("cancelled");
    // turn 1's orphan result arrives while the queue is EMPTY — must decrement the
    // orphan count (not leak it), else the next echo-less turn hangs.
    fq.emit(result({ input_tokens: 999, output_tokens: 999 }));
    await tick();
    // turn 2 arrives as an echo-less result — must settle, not be eaten as an orphan.
    const p2 = runtime.submit("two");
    await fq.takeInput();
    fq.emit(result({ input_tokens: 6, output_tokens: 6 }));
    const outcome = await Promise.race([
      p2.then((s) => ({ hung: false as const, s })),
      new Promise<{ hung: true }>((r) => setTimeout(() => r({ hung: true }), 300)),
    ]);
    expect(outcome.hung).toBe(false);
    if (!outcome.hung) {
      expect(outcome.s.stopReason).toBe("end_turn");
      expect(outcome.s.usage?.totalTokens).toBe(12);
    }
  });

  it("a consumed cancelled result's usage does not leak into an echo-less next turn (NEW-2)", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p1 = runtime.submit("one");
    const fq = await firstQuery;
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!));
    fq.emit(assistant("msg_1", "uuid_1"));
    await tick();
    // interrupt yields turn 1's terminal result (500 tokens) BEFORE idle → consumed
    // + scrubbed while cancelled+active; then idle settles cancelled.
    fq.onInterrupt = () => {
      fq.emit(result({ input_tokens: 500, output_tokens: 500 }));
      fq.emit(idle());
    };
    await runtime.cancel();
    expect((await p1).stopReason).toBe("cancelled");
    // turn 2 arrives echo-less: its result must carry ONLY its own usage (6), not the
    // 1000 tokens from turn 1's scrubbed cancelled result.
    const p2 = runtime.submit("two");
    await fq.takeInput();
    fq.emit(result({ input_tokens: 3, output_tokens: 3 }));
    const outcome = await Promise.race([
      p2.then((s) => ({ hung: false as const, s })),
      new Promise<{ hung: true }>((r) => setTimeout(() => r({ hung: true }), 300)),
    ]);
    expect(outcome.hung).toBe(false);
    if (!outcome.hung) {
      expect(outcome.s.stopReason).toBe("end_turn");
      expect(outcome.s.usage?.totalTokens).toBe(6);
    }
  });

  it("a phantom second result for a settled turn is scrubbed, not leaked (defensive)", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p1 = runtime.submit("one");
    const fq = await firstQuery;
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!));
    fq.emit(result({ input_tokens: 3, output_tokens: 2 }));
    expect((await p1).usage?.totalTokens).toBe(5);
    // A stray/phantom 2nd result for the already-settled turn (no active turn, empty
    // queue, not cancelled) hits the defensive `else resetTurnScratch` — its usage
    // must be scrubbed so it can't leak into the next echo-less turn.
    fq.emit(result({ input_tokens: 100, output_tokens: 100 }));
    await tick();
    const p2 = runtime.submit("two");
    await fq.takeInput();
    fq.emit(result({ input_tokens: 6, output_tokens: 6 }));
    expect((await p2).usage?.totalTokens).toBe(12); // NOT 212
  });

  it("a post-cancel orphan result does not crash or mis-settle", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p = runtime.submit("hi");
    const fq = await firstQuery;
    const u = await fq.takeInput();
    fq.emit(echo(u.uuid!));
    fq.emit(assistant("msg_1", "uuid_1"));
    await tick();
    fq.onInterrupt = () => fq.emit(idle());
    await runtime.cancel();
    expect((await p).stopReason).toBe("cancelled");
    // A stray orphan result for the cancelled turn arrives after settle — no active
    // turn, so it is harmlessly dropped.
    fq.emit(result({ input_tokens: 99, output_tokens: 99 }));
    await tick();
    expect(runtime.isBusy()).toBe(false);
  });
});

describe("consumer — husk / lifecycle", () => {
  it("after the stream ends, a new submit rejects SESSION_ENDED", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p = runtime.submit("hi");
    const fq = await firstQuery;
    const u = await fq.takeInput();
    fq.emit(echo(u.uuid!));
    fq.emit(result({ input_tokens: 1, output_tokens: 1 }));
    await p;
    fq.finish();
    await tick();
    expect(runtime.isClosed()).toBe(true);
    await expect(runtime.submit("again")).rejects.toThrow(/session has ended/i);
  });

  it("a 2nd submit while a turn is in flight is pushed onto the live input (steer/queue, not busy-rejected)", async () => {
    // Phase E: the consumer no longer hard-rejects an overlapping submit (that D3 gate
    // moved to session.ts). A 2nd submit is pushed onto the live input — `claude`
    // decides steer-vs-FIFO. Here, the 2nd echo arriving while turn-1 is active steers
    // turn-1 (settled cancelled+steered) and turn-2 owns the single merged result.
    const { runtime, firstQuery } = makeRuntime();
    const p1 = runtime.submit("one");
    const fq = await firstQuery;
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!));
    fq.emit(toolUse("t1", "a1"));
    const p2 = runtime.submit("two"); // NOT rejected — pushed onto the live input
    const u2 = await fq.takeInput();
    expect(u2.uuid).not.toBe(u1.uuid); // a distinct 2nd prompt reached the input
    fq.emit(echo(u2.uuid!)); // steer: supersede turn-1, activate turn-2
    fq.emit(result({ input_tokens: 1, output_tokens: 1 }));
    const s1 = await p1;
    const s2 = await p2;
    expect(s1.stopReason).toBe("cancelled");
    expect(decodeSteered(s1)).toEqual({ steered: true, byPromptUuid: u2.uuid });
    expect(s2.stopReason).toBe("end_turn");
  });
});

describe("consumer — process death", () => {
  it("rejects in-flight turns and evicts on a process-death error", async () => {
    let evicted = false;
    const { runtime, firstQuery } = makeRuntime({ onEvicted: () => (evicted = true) });
    const p = runtime.submit("hi");
    const fq = await firstQuery;
    await fq.takeInput();
    fq.throwNext(new Error("process exited with code 1"));
    await expect(p).rejects.toThrow(/exited unexpectedly/i);
    await tick();
    expect(evicted).toBe(true);
    expect(runtime.isClosed()).toBe(true);
  });

  it("a non-process stream error rejects the turn but keeps the husk (no evict)", async () => {
    let evicted = false;
    const { runtime, firstQuery } = makeRuntime({ onEvicted: () => (evicted = true) });
    const p = runtime.submit("hi");
    const fq = await firstQuery;
    await fq.takeInput();
    fq.throwNext(new Error("some transient stream glitch"));
    await expect(p).rejects.toThrow(/transient stream glitch/i);
    await tick();
    expect(evicted).toBe(false); // not a process death → session kept as husk
    expect(runtime.isClosed()).toBe(true);
  });
});

describe("consumer — teardown", () => {
  it("wakes a wedged consumer, settles cancelled, and closes the stream", async () => {
    const { runtime, firstQuery } = makeRuntime({ forceCancelGraceMs: 10_000 });
    const p = runtime.submit("hi");
    const fq = await firstQuery;
    const u = await fq.takeInput();
    fq.emit(echo(u.uuid!));
    fq.emit(assistant("msg_1", "uuid_1"));
    await tick();
    // teardown must resolve the in-flight prompt immediately (not after the grace).
    await runtime.teardown();
    const settle = await p;
    expect(settle.stopReason).toBe("cancelled");
    expect(runtime.isClosed()).toBe(true);
    expect(fq.closed).toBe(true);
  });
});

describe("consumer — rich id index (C4)", () => {
  it("records the user promptUuid and the assistant msg_… → uuid", async () => {
    const { runtime, firstQuery, index, state } = makeRuntime();
    const p = runtime.submit("hi");
    const fq = await firstQuery;
    const u = await fq.takeInput();
    fq.emit(echo(u.uuid!));
    fq.emit(assistant("msg_1", "uuid_1"));
    fq.emit(result());
    await p;
    // assistant resolvable via the reducer projection; user via the rich index.
    expect(resolveRewindUuid(state.messageIdToUuid, "msg_1")).toBe("uuid_1");
    expect(userUuidForMessageId(index, u.uuid!)).toBe(u.uuid);
  });
});

// ---- Phase C: adopted resume seed (HIGH-1) + in-place-rewind recreation (Decision 5) ----

/** A factory that records EVERY createQuery call's params and hands each created
 *  FakeQuery to the test — so recreation (which creates a 2nd query) is inspectable. */
function makeRecordingFactory(): {
  factory: QueryFactory;
  calls: CreateQueryParams[];
  queries: FakeQuery[];
} {
  const calls: CreateQueryParams[] = [];
  const queries: FakeQuery[] = [];
  const factory: QueryFactory = async (params) => {
    calls.push(params);
    const fq = new FakeQuery();
    queries.push(fq);
    void (async () => {
      for await (const m of params.input) {
        fq.feedInput(m);
      }
    })();
    return fq;
  };
  return { factory, calls, queries };
}

function makeRecordingRuntime(
  overrides: { resume?: string; onSessionId?: (id: string) => void } = {},
) {
  const { factory, calls, queries } = makeRecordingFactory();
  const { connection } = recordingConnection();
  const index: MessageIndex = { byAcpId: new Map(), order: [] };
  const state = createInitialState();
  const runtime = createSessionRuntime({
    sessionId: "sess_1",
    cwd: "/tmp",
    connection,
    state,
    index,
    createQuery: factory,
    canUseTool: noopPermission,
    resume: overrides.resume,
    onSessionId: overrides.onSessionId,
  });
  return { runtime, calls, queries };
}

describe("consumer — adopted resume seed (HIGH-1)", () => {
  it("a brand-new session's first query CREATEs (firstCreate:true, no resume)", async () => {
    const { runtime, calls, queries } = makeRecordingRuntime(); // no resume seed
    const p = runtime.submit("hi");
    await tick();
    expect(calls[0]!.firstCreate).toBe(true);
    expect(calls[0]!.resume).toBeUndefined();
    // finish so the pending promise resolves
    const u = await queries[0]!.takeInput();
    queries[0]!.emit(echo(u.uuid!));
    queries[0]!.emit(result());
    await p;
  });

  it("an ADOPTED session's first query RESUMEs (firstCreate:false, resume=seed) — no CREATE-with-existing-id", async () => {
    const { runtime, calls, queries } = makeRecordingRuntime({ resume: "prior-sdk-id" });
    const p = runtime.submit("hi");
    await tick();
    // The regression this guards: without the seed the first query would CREATE
    // (options.sessionId) an id that already has a transcript → silent context loss.
    expect(calls[0]!.firstCreate).toBe(false);
    expect(calls[0]!.resume).toBe("prior-sdk-id");
    const u = await queries[0]!.takeInput();
    queries[0]!.emit(echo(u.uuid!));
    queries[0]!.emit(result());
    await p;
  });
});

describe("consumer — in-place-rewind recreation (Decision 5 / C1)", () => {
  it("submit({resumeAt}) recreates the query at the truncation point without deadlock", async () => {
    const { runtime, calls, queries } = makeRecordingRuntime();
    // Turn 1 on the first query.
    const p1 = runtime.submit("one");
    const q0 = queries[0]!;
    const u1 = await q0.takeInput();
    q0.emit(echo(u1.uuid!));
    q0.emit(assistant("msg_1", "uuid_1"));
    q0.emit(result({ input_tokens: 1, output_tokens: 1 }));
    await p1;

    // Turn 2 with a rewind: the runtime must QUIESCE the (now-parked) first consumer,
    // close the first query, and recreate a SECOND query carrying resumeSessionAt.
    const p2 = runtime.submit("two", { resumeAt: "uuid_1" });
    // Recreation happened: a 2nd createQuery, resume (not create), resumeSessionAt set.
    await tick();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.firstCreate).toBe(false);
    expect(calls[1]!.resumeSessionAt).toBe("uuid_1");
    expect(q0.closed).toBe(true); // the old query was closed
    // Turn 2 runs on the fresh query and settles (no deadlock from quiesce+await).
    const q1 = queries[1]!;
    const u2 = await q1.takeInput();
    q1.emit(echo(u2.uuid!));
    q1.emit(result({ input_tokens: 4, output_tokens: 4 }));
    const outcome = await Promise.race([
      p2.then((s) => ({ hung: false as const, s })),
      new Promise<{ hung: true }>((r) => setTimeout(() => r({ hung: true }), 400)),
    ]);
    expect(outcome.hung).toBe(false);
    if (!outcome.hung) {
      expect(outcome.s.stopReason).toBe("end_turn");
      expect(outcome.s.usage?.totalTokens).toBe(8); // ITS OWN usage — accumulator reset
    }
  });

  it("recreation resumes by the RECONCILED session_id, not the immutable ACP id (round-2 NEW)", async () => {
    const { runtime, calls, queries } = makeRecordingRuntime();
    // Turn 1: the SDK reports a DIVERGENT session_id via onSessionId (the reconciliation
    // hazard). The runtime must capture it and resume by it on recreation.
    const p1 = runtime.submit("one");
    calls[0]!.onSessionId?.("sdk-divergent-id");
    const q0 = queries[0]!;
    const u1 = await q0.takeInput();
    q0.emit(echo(u1.uuid!));
    q0.emit(result({ input_tokens: 1, output_tokens: 1 }));
    await p1;

    const p2 = runtime.submit("two", { resumeAt: "uuid_1" });
    await tick();
    // NOT "sess_1" (the ACP id) — the reconciled id, matching the per-turn model's
    // defensive resume-by-sdkSessionId posture.
    expect(calls[1]!.resume).toBe("sdk-divergent-id");
    const q1 = queries[1]!;
    const u2 = await q1.takeInput();
    q1.emit(echo(u2.uuid!));
    q1.emit(result({ input_tokens: 2, output_tokens: 2 }));
    await p2;
  });

  it("first-prompt in-place rewind: an armed resumeAt reaches the FIRST create (no prior query)", async () => {
    // An adopted session (resume seed) whose resumeAt is armed BEFORE any prompt →
    // the first submit carries resumeSessionAt on the first createQuery (no recreation).
    const { runtime, calls, queries } = makeRecordingRuntime({ resume: "prior-sdk-id" });
    const p = runtime.submit("first", { resumeAt: "uuid_9" });
    await tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.firstCreate).toBe(false); // adopted → resume
    expect(calls[0]!.resume).toBe("prior-sdk-id");
    expect(calls[0]!.resumeSessionAt).toBe("uuid_9"); // armed truncation reaches the first create
    const u = await queries[0]!.takeInput();
    queries[0]!.emit(echo(u.uuid!));
    queries[0]!.emit(result({ input_tokens: 1, output_tokens: 1 }));
    await p;
  });

  it("RC-4: recreation while a turn is ACTIVE settles that turn cancelled (drain, no hang) before recreating", async () => {
    // Session-level exclusivity (T4) normally prevents a rewind entering while a turn is
    // in flight, but the runtime must be robust: if a turn is still active when a rewind
    // submit runs, recreation DRAINS it (settles cancelled) rather than stranding its
    // deferred forever. Turn-1 stays active (no result), then submit a rewind prompt.
    const { runtime, calls, queries } = makeRecordingRuntime();
    const p1 = runtime.submit("one");
    const q0 = queries[0]!;
    const u1 = await q0.takeInput();
    q0.emit(echo(u1.uuid!)); // turn-1 active
    q0.emit(assistant("msg_1", "uuid_1")); // partial, no result → still in flight
    const p2 = runtime.submit("two", { resumeAt: "uuid_1" });
    // Turn-1's deferred must settle (drained cancelled), not hang.
    const s1 = await Promise.race([
      p1.then((s) => ({ hung: false as const, s })),
      new Promise<{ hung: true }>((r) => setTimeout(() => r({ hung: true }), 400)),
    ]);
    expect(s1.hung).toBe(false);
    if (!s1.hung) {
      expect(s1.s.stopReason).toBe("cancelled");
    }
    // Recreation happened; turn-2 runs on the fresh query and settles.
    await tick();
    expect(calls).toHaveLength(2);
    const q1 = queries[1]!;
    const u2 = await q1.takeInput();
    q1.emit(echo(u2.uuid!));
    q1.emit(result({ input_tokens: 3, output_tokens: 3 }));
    const s2 = await p2;
    expect(s2.stopReason).toBe("end_turn");
  });

  it("recreation carries the last-known model (currentModel) to the recreated query", async () => {
    const { runtime, calls, queries } = makeRecordingRuntime();
    await runtime.setModel("model-B");
    const p1 = runtime.submit("one");
    await tick();
    expect(calls[0]!.model).toBe("model-B");
    const q0 = queries[0]!;
    const u1 = await q0.takeInput();
    q0.emit(echo(u1.uuid!));
    q0.emit(result({ input_tokens: 1, output_tokens: 1 }));
    await p1;
    const p2 = runtime.submit("two", { resumeAt: "uuid_1" });
    await tick();
    // The recreated query resumes with the last-known model, not undefined/stale.
    expect(calls[1]!.model).toBe("model-B");
    const q1 = queries[1]!;
    const u2 = await q1.takeInput();
    q1.emit(echo(u2.uuid!));
    q1.emit(result({ input_tokens: 2, output_tokens: 2 }));
    await p2;
  });
});

// ---- Phase E T2: setModel (single source of truth `currentModel`, husk reject) ----

describe("consumer — setModel (Phase E T2)", () => {
  it("setModel before the first prompt holds pending → applied as options.model at the first createQuery", async () => {
    const { runtime, calls, queries } = makeRecordingRuntime();
    await runtime.setModel("claude-opus-4-8");
    const p = runtime.submit("hi");
    await tick();
    expect(calls[0]!.model).toBe("claude-opus-4-8");
    // settle so the pending promise resolves
    const u = await queries[0]!.takeInput();
    queries[0]!.emit(echo(u.uuid!));
    queries[0]!.emit(result({ input_tokens: 1, output_tokens: 1 }));
    await p;
  });

  it("setModel mid-session delegates to the live query (affects the next turn)", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p = runtime.submit("hi");
    const fq = await firstQuery;
    const u = await fq.takeInput();
    fq.emit(echo(u.uuid!));
    fq.emit(result({ input_tokens: 1, output_tokens: 1 }));
    await p;
    await runtime.setModel("claude-haiku-4-5");
    expect(fq.setModelCalls).toEqual(["claude-haiku-4-5"]);
  });

  it("setModel on a husk (queryClosed) rejects", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p = runtime.submit("hi");
    const fq = await firstQuery;
    const u = await fq.takeInput();
    fq.emit(echo(u.uuid!));
    fq.emit(result({ input_tokens: 1, output_tokens: 1 }));
    await p;
    fq.finish();
    await tick();
    expect(runtime.isClosed()).toBe(true);
    await expect(runtime.setModel("m")).rejects.toThrow(/session has ended/i);
  });

  it("mid-session setModel updates the last-known model so recreation does not revert it", async () => {
    const { runtime, calls, queries } = makeRecordingRuntime();
    // Model chosen before the first prompt → first create carries "A".
    await runtime.setModel("model-A");
    const p1 = runtime.submit("one");
    await tick();
    expect(calls[0]!.model).toBe("model-A");
    const q0 = queries[0]!;
    const u1 = await q0.takeInput();
    q0.emit(echo(u1.uuid!));
    q0.emit(result({ input_tokens: 1, output_tokens: 1 }));
    await p1;

    // Switch model mid-session, then trigger an in-place-rewind recreation.
    await runtime.setModel("model-B");
    expect(q0.setModelCalls).toEqual(["model-B"]); // delegated to the live query
    const p2 = runtime.submit("two", { resumeAt: "uuid_1" });
    await tick();
    // The recreated query must carry the LAST-KNOWN model "B", not the stale "A".
    expect(calls[1]!.model).toBe("model-B");
    const q1 = queries[1]!;
    const u2 = await q1.takeInput();
    q1.emit(echo(u2.uuid!));
    q1.emit(result({ input_tokens: 2, output_tokens: 2 }));
    await p2;
  });
});

// ---- Phase E T5: multi-turn state machine + settleSteered (A1/RC-5) ----

describe("consumer — steer / FIFO / orphan interleavings (Phase E T5)", () => {
  it("steer merge: turn-1 settles cancelled+steered (no usage), turn-2 gets the single result", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p1 = runtime.submit("write files");
    const fq = await firstQuery;
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!)); // turn-1 activates
    fq.emit(toolUse("t1", "a1")); // turn-1 partial (a tool-use boundary)
    fq.emit(toolResult("t1", "r1"));
    // A 2nd prompt arrives while turn-1 is active (steer). Its echo lands BEFORE any
    // result → turn-1 is superseded.
    const p2 = runtime.submit("reply APPLE");
    const u2 = await fq.takeInput();
    fq.emit(echo(u2.uuid!)); // supersede turn-1, activate turn-2
    fq.emit(assistant("msg_s", "as", "APPLE"));
    fq.emit(result({ input_tokens: 50, output_tokens: 10 })); // ONE merged result → turn-2
    const s1 = await p1;
    const s2 = await p2;
    expect(s1.stopReason).toBe("cancelled");
    expect(decodeSteered(s1)).toEqual({ steered: true, byPromptUuid: u2.uuid });
    expect(s1.usage).toBeUndefined(); // superseded turn reports no usage
    expect(s2.stopReason).toBe("end_turn");
    expect(s2.usage?.totalTokens).toBe(60); // merged usage attributed to the superseder (B2)
  });

  it("FIFO: echo-1/result-1/echo-2/result-2 → both end_turn with their own usage", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p1 = runtime.submit("one");
    const fq = await firstQuery;
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!));
    fq.emit(assistant("msg_1", "uuid_1"));
    fq.emit(result({ input_tokens: 10, output_tokens: 5 })); // turn-1 settles first
    const s1 = await p1;
    expect(s1.stopReason).toBe("end_turn");
    expect(s1.usage?.totalTokens).toBe(15);
    // turn-2 pushed after turn-1 settled — a clean sequential turn (PoC #3 shape).
    const p2 = runtime.submit("two");
    const u2 = await fq.takeInput();
    fq.emit(echo(u2.uuid!));
    fq.emit(assistant("msg_2", "uuid_2"));
    fq.emit(result({ input_tokens: 20, output_tokens: 7 }));
    const s2 = await p2;
    expect(s2.stopReason).toBe("end_turn");
    expect(s2.usage?.totalTokens).toBe(27); // its OWN usage, not 15+27
  });

  it("steer then cancel the steering turn: turn-1 stays steered, turn-2 cancels", async () => {
    const { runtime, firstQuery } = makeRuntime({ forceCancelGraceMs: 10_000 });
    const p1 = runtime.submit("one");
    const fq = await firstQuery;
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!));
    fq.emit(toolUse("t1", "a1"));
    const p2 = runtime.submit("two");
    const u2 = await fq.takeInput();
    fq.emit(echo(u2.uuid!)); // supersede turn-1 → settled cancelled+steered
    const s1 = await p1;
    expect(s1.stopReason).toBe("cancelled");
    expect(decodeSteered(s1)).toEqual({ steered: true, byPromptUuid: u2.uuid });
    // Now cancel turn-2 (the steering turn) — it settles cancelled at its trailing idle.
    await runtime.cancel();
    fq.emit(idle());
    const s2 = await p2;
    expect(s2.stopReason).toBe("cancelled");
  });

  it("cancel a queued turn, then a fresh 3rd turn on the idle session: all three settle, no hang (orphan bookkeeping safety)", async () => {
    // t1 active (mid-tool) + t2 queued → cancel (t2 settles cancelled immediately, its
    // FIFO orphan expected) → t1 settles cancelled at idle → a fresh t3 activates on the
    // now-idle session (a SEQUENTIAL turn — settleSteered does NOT fire here). The SAFETY
    // invariant (plan BA-2): all three deferreds settle, no double-settle, no hang, and a
    // late FIFO orphan for t2 is harmlessly dropped. Per-turn usage across a cancel×orphan
    // interleaving is an accepted approximation (BA-2), so this pins SAFETY, not exact usage.
    const { runtime, firstQuery } = makeRuntime({ forceCancelGraceMs: 10_000 });
    const p1 = runtime.submit("one");
    const fq = await firstQuery;
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!)); // t1 active
    fq.emit(toolUse("t1a", "a1"));
    const p2 = runtime.submit("two"); // t2 queued (no echo yet)
    const u2 = await fq.takeInput();
    // Cancel: t2 (queued, not active) settles cancelled now; t1 (active) settles at idle.
    await runtime.cancel();
    const s2 = await p2;
    expect(s2.stopReason).toBe("cancelled");
    // t1's cancelled settle at its trailing idle.
    fq.emit(idle());
    const s1 = await p1;
    expect(s1.stopReason).toBe("cancelled");
    // Now submit a fresh 3rd prompt on the (idle) session — a sequential turn.
    const p3 = runtime.submit("three");
    const u3 = await fq.takeInput();
    expect(u3.uuid).not.toBe(u2.uuid);
    fq.emit(echo(u3.uuid!)); // t3 activates
    fq.emit(result({ input_tokens: 10, output_tokens: 5 })); // t3's own result
    const s3 = await p3;
    // SAFETY: t3 settles (no hang), all deferreds resolved, session idle afterward.
    expect(["end_turn", "cancelled"]).toContain(s3.stopReason);
    // A late FIFO orphan for t2 arrives — harmlessly dropped, no double-settle / hang.
    fq.emit(result({ input_tokens: 777, output_tokens: 0 }));
    await tick();
    expect(runtime.isBusy()).toBe(false);
  });

  it("D2: a steer's mid-turn resetTurnScratch does not clear streamedBlocks (no duplicate consolidated text across the steer boundary)", async () => {
    // The load-bearing invariant (state.ts): resetTurnScratch (run when a steer echo
    // activates turn-2) must NOT touch streamedBlocks / currentStreamMessageId — else a
    // streamed delta that STRADDLES the steer boundary loses its dedup slot and the
    // consolidated block re-emits (duplicate text). This test builds that exact straddle:
    // a delta arrives, THEN the steer echo resets the scratch, THEN the consolidated
    // block matching the delta arrives. If reset wrongly cleared streamedBlocks, "APPLE"
    // would appear twice.
    const { runtime, firstQuery, frames } = makeRuntime();
    const p1 = runtime.submit("one");
    const fq = await firstQuery;
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!));
    fq.emit(toolUse("t1a", "a1"));
    // A streamed text delta arrives (fills streamedBlocks) BEFORE the steer boundary.
    fq.emit(messageStart("m_steer"));
    fq.emit(textDelta("APPLE"));
    // Steer: the 2nd echo activates turn-2 → resetTurnScratch runs HERE (the straddle).
    const p2 = runtime.submit("two");
    const u2 = await fq.takeInput();
    fq.emit(echo(u2.uuid!));
    // The consolidated block matching the streamed delta — must dedup against the
    // still-present streamedBlocks, not re-emit.
    fq.emit(assistant("m_steer", "as", "APPLE"));
    fq.emit(result({ input_tokens: 1, output_tokens: 1 }));
    await p1;
    await p2;
    const appleChunks = frames.filter(
      (f) =>
        f.sessionUpdate === "agent_message_chunk" &&
        JSON.stringify((f as { content?: unknown }).content ?? "").includes("APPLE"),
    );
    // "APPLE" streamed once as a delta and deduped at the consolidated block → exactly one.
    expect(appleChunks.length).toBe(1);
  });

  it("process death mid-steer: both deferreds reject, session evicts", async () => {
    let evicted = false;
    const { runtime, firstQuery } = makeRuntime({ onEvicted: () => (evicted = true) });
    const p1 = runtime.submit("one");
    const fq = await firstQuery;
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!));
    fq.emit(toolUse("t1", "a1"));
    const p2 = runtime.submit("two");
    const u2 = await fq.takeInput();
    fq.emit(echo(u2.uuid!)); // turn-1 steered (settled), turn-2 active
    const s1 = await p1;
    expect(s1.stopReason).toBe("cancelled"); // already settled steered
    fq.throwNext(new Error("process exited with code 1"));
    await expect(p2).rejects.toThrow(/exited unexpectedly/i);
    await tick();
    expect(evicted).toBe(true);
  });

  it("stray result after a merge (no active turn) is scrubbed, not attributed", async () => {
    const { runtime, firstQuery } = makeRuntime();
    const p1 = runtime.submit("one");
    const fq = await firstQuery;
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!));
    fq.emit(toolUse("t1", "a1"));
    const p2 = runtime.submit("two");
    const u2 = await fq.takeInput();
    fq.emit(echo(u2.uuid!));
    fq.emit(result({ input_tokens: 50, output_tokens: 10 })); // turn-2 settles
    await p1;
    const s2 = await p2;
    expect(s2.usage?.totalTokens).toBe(60);
    // A stray extra result with no owner must be scrubbed (not double-settle anything).
    fq.emit(result({ input_tokens: 99, output_tokens: 99 }));
    await tick();
    expect(runtime.isBusy()).toBe(false);
  });

  it("BA-1 divergence: a superseded turn that ALSO emits its own result does not double-settle or hang", async () => {
    // The n=1 PoC observed 1 merged result; if the SDK ever emits a 2nd (turn-1's own),
    // the invariant to hold is SAFETY: both deferreds settle, no double-settle, no hang.
    const { runtime, firstQuery } = makeRuntime();
    const p1 = runtime.submit("one");
    const fq = await firstQuery;
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!));
    fq.emit(toolUse("t1", "a1"));
    const p2 = runtime.submit("two");
    const u2 = await fq.takeInput();
    fq.emit(echo(u2.uuid!)); // turn-1 steered
    fq.emit(result({ input_tokens: 50, output_tokens: 10 })); // result A → turn-2 (owner)
    fq.emit(result({ input_tokens: 99, output_tokens: 99 })); // result B (divergent extra) → scrubbed
    const s1 = await p1;
    const s2 = await p2;
    expect(s1.stopReason).toBe("cancelled"); // steered, settled once
    expect(s2.stopReason).toBe("end_turn"); // settled once
    await tick();
    expect(runtime.isBusy()).toBe(false); // no hang, no lingering turn
  });
});

// ---- Phase E T8: forced interrupt-and-redirect (_meta.claudeCode.interrupt) ----

describe("consumer — forced interrupt-and-redirect (Phase E T8)", () => {
  it("interrupt:true cancels the current ACTIVE atomic turn NOW (user-cancel, not steered), then runs the new prompt", async () => {
    // Real-SDK ordering: `submit` calls `query.interrupt()` BEFORE pushing turn-2, so the
    // SDK winds turn-1 down (its trailing idle/result) STRICTLY BEFORE it reads + echoes
    // turn-2 — idle-1 precedes echo-2. A fake COULD violate that order (echo-2 first) and
    // then `activateTurn` would mis-label turn-1 as steered, but that interleave is
    // unreachable against real claude (single ordered stream; D-E gate C confirms a
    // forced-interrupt settles `cancelled`, not steered). Here turn-1 is driven genuinely
    // ACTIVE (a tick lets its echo be consumed) so the active→idle cancel path — which
    // hinges on `cancelled = true` — is actually exercised.
    const { runtime, firstQuery } = makeRuntime({ forceCancelGraceMs: 10_000 });
    const p1 = runtime.submit("count to 100");
    const fq = await firstQuery;
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!));
    fq.emit(assistant("m1", "a1", "1 2 3")); // atomic turn in flight (no tool boundary)
    await tick(); // let turn-1's echo be consumed → turn-1 is genuinely ACTIVE
    // Forced interrupt: the 2nd prompt asks to stop NOW.
    const p2 = runtime.submit("APPLE", { interrupt: true });
    expect(fq.interruptCalls).toBe(1); // interrupt fired immediately (not waiting for a boundary)
    await tick();
    // The interrupt's trailing idle settles the ACTIVE turn-1 cancelled (user-cancel, NOT
    // steered) — this drives the `cancelled`-gated idle branch, not the queued-cancel path.
    fq.emit(idle());
    const s1 = await p1;
    expect(s1.stopReason).toBe("cancelled");
    expect(decodeSteered(s1)).toBeUndefined(); // a forced interrupt is a plain cancel, not a steer
    // turn-1's own terminal result arrives (user-cancel path expects it) — dropped as orphan.
    fq.emit(result({ input_tokens: 9, output_tokens: 9 }));
    // turn-2 runs as the next turn.
    const u2 = await fq.takeInput();
    fq.emit(echo(u2.uuid!));
    fq.emit(result({ input_tokens: 3, output_tokens: 3 }));
    const s2 = await p2;
    expect(s2.stopReason).toBe("end_turn");
    expect(s2.usage?.totalTokens).toBe(6); // its OWN usage, not turn-1's orphan
  });

  it("interrupt:true on an idle session (no in-flight turn) just runs the prompt (no interrupt call)", async () => {
    const { runtime, firstQuery } = makeRuntime();
    // First prompt with interrupt:true but nothing in flight → no query yet → plain run.
    const p1 = runtime.submit("hi", { interrupt: true });
    const fq = await firstQuery;
    expect(fq.interruptCalls).toBe(0); // nothing to interrupt
    const u1 = await fq.takeInput();
    fq.emit(echo(u1.uuid!));
    fq.emit(result({ input_tokens: 1, output_tokens: 1 }));
    const s1 = await p1;
    expect(s1.stopReason).toBe("end_turn");
  });
});
