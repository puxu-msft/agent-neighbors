import { describe, expect, it } from "bun:test";
import { createSessionManager, type AgentSdk, type ServerHooks } from "../src/session.ts";
import type { Pipeline, TurnContext, TurnOutcome } from "../src/pipeline/types.ts";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { SdkMessage } from "../src/reducer/types.ts";
import type { TurnConnection } from "../src/turn.ts";

// Seam-B (session-manager lifecycle-emit) tests. A fake Pipeline records onTurnStart /
// onTurnSettle so we assert the emit fires exactly once per turn, carries the manager-level
// TurnOutcome (cost/model), fires from the FINALLY on a thrown turn (synthesized error
// outcome), and never masks the turn error / wedges the session when it rejects.

function noopConnection(): TurnConnection {
  return {
    async sessionUpdate() {},
    async requestPermission() {
      return { outcome: { outcome: "selected", optionId: "allow" } } as never;
    },
    async notify() {},
  };
}

// A long-lived fake SDK that self-drives a turn: drains the pushed input, echoes it,
// emits an assistant + a terminal result carrying cost/model/num_turns.
function fakeSdk(opts: { cost?: number; numTurns?: number; failInit?: boolean } = {}): AgentSdk {
  const query = ((args: {
    prompt: AsyncIterable<{ uuid?: string }>;
    options?: Record<string, unknown>;
  }) => {
    const out: SdkMessage[] = [];
    let done = false;
    const waiters: Array<(r: IteratorResult<SdkMessage, void>) => void> = [];
    const push = (m: SdkMessage) => {
      const w = waiters.shift();
      if (w) w({ value: m, done: false });
      else out.push(m);
    };
    (async () => {
      for await (const u of args.prompt) {
        const uuid = (u as { uuid?: string }).uuid ?? "u";
        push({
          type: "user",
          message: { role: "user", content: "hi" },
          parent_tool_use_id: null,
          uuid,
          isReplay: true,
        } as unknown as SdkMessage);
        push({
          type: "assistant",
          parent_tool_use_id: null,
          uuid: "a_" + uuid,
          message: {
            id: "msg_" + uuid,
            role: "assistant",
            model: "claude-opus-4-8[1m]",
            content: [{ type: "text", text: "hi" }],
          },
        } as unknown as SdkMessage);
        push({
          type: "result",
          subtype: "success",
          uuid: "r_" + uuid,
          usage: { input_tokens: 3, output_tokens: 2 },
          total_cost_usd: opts.cost ?? 0,
          ...(opts.numTurns !== undefined ? { num_turns: opts.numTurns } : {}),
          stop_reason: "end_turn",
        } as unknown as SdkMessage);
      }
    })();
    return {
      async next(): Promise<IteratorResult<SdkMessage, void>> {
        if (out.length > 0) return { value: out.shift()!, done: false };
        if (done) return { value: undefined as never, done: true };
        return new Promise((res) => waiters.push(res));
      },
      async interrupt() {},
      async setModel() {},
      close() {
        done = true;
        let w;
        while ((w = waiters.shift())) w({ value: undefined as never, done: true });
      },
      async initializationResult() {
        if (opts.failInit) throw new Error("resume-not-found");
        return {};
      },
    };
  }) as unknown as AgentSdk["query"];
  return {
    query,
    getSessionMessages: async () => [],
    forkSession: async () => ({ sessionId: "forked" }),
  } as unknown as AgentSdk;
}

/** A recording fake pipeline (with configurable onTurnSettle / onTurnStart behaviour). */
function fakePipeline(opts: { settleThrows?: boolean; startThrows?: boolean } = {}): {
  pipeline: Pipeline;
  starts: TurnContext[];
  settles: Array<{ ctx: TurnContext; outcome: TurnOutcome }>;
} {
  const starts: TurnContext[] = [];
  const settles: Array<{ ctx: TurnContext; outcome: TurnOutcome }> = [];
  const pipeline: Pipeline = {
    hasStages: true,
    makeContext: (input) => ({
      sessionId: input.sessionId,
      transport: input.transport,
      startedAt: Date.now(),
      toolCalls: new Map(),
      scratch: new Map(),
    }),
    async onTurnStart(ctx) {
      starts.push(ctx);
      if (opts.startThrows) throw new Error("start boom");
    },
    async onTurnSettle(ctx, outcome) {
      settles.push({ ctx, outcome });
      if (opts.settleThrows) throw new Error("telemetry boom");
    },
    async onFrame(_ctx, frame: SessionUpdate) {
      return frame;
    },
    async onPermissionRequest() {
      return undefined;
    },
  };
  return { pipeline, starts, settles };
}

function makeMgr(hooks: ServerHooks, sdk: AgentSdk = fakeSdk({ cost: 0.005, numTurns: 2 })) {
  return createSessionManager(noopConnection(), sdk, hooks);
}

describe("Seam-B — lifecycle emit", () => {
  it("a normal turn fires onTurnStart once then onTurnSettle once with the outcome", async () => {
    const { pipeline, starts, settles } = fakePipeline();
    const mgr = makeMgr({ pipeline, transport: "ws" });
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    expect(starts).toHaveLength(1);
    expect(settles).toHaveLength(1);
    expect(settles[0]!.ctx.sessionId).toBe(sessionId);
    expect(settles[0]!.ctx.transport).toBe("ws");
    expect(settles[0]!.outcome.stopReason).toBe("end_turn");
    expect(settles[0]!.outcome.costUsd).toBe(0.005);
    expect(settles[0]!.outcome.model).toBe("claude-opus-4-8[1m]");
    expect(settles[0]!.outcome.numTurns).toBe(2);
  });

  it("a thrown turn STILL fires onTurnSettle (from the finally) with a synthesized error outcome, and the original error propagates", async () => {
    const { pipeline, starts, settles } = fakePipeline();
    // failInit → the runtime's first query rejects at initializationResult (husk).
    const mgr = makeMgr({ pipeline }, fakeSdk({ failInit: true }));
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    let threw = false;
    try {
      await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true); // original error still propagates
    expect(starts).toHaveLength(1);
    expect(settles).toHaveLength(1); // emit fired from the finally
    expect(settles[0]!.outcome.stopReason).toBe("error");
    expect(settles[0]!.outcome.errorKind).toBeDefined();
    expect(settles[0]!.outcome.usage).toBeUndefined(); // error turn carries no usage (R2-2)
  });

  it("a rejecting onTurnSettle does NOT mask the turn result and does NOT wedge the session", async () => {
    const { pipeline, settles } = fakePipeline({ settleThrows: true });
    const mgr = makeMgr({ pipeline });
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    // The turn returns normally despite the telemetry hook throwing (MEDIUM-1).
    const res = await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "one" }] } as never);
    expect(res.stopReason).toBe("end_turn");
    expect(settles).toHaveLength(1);
    // A follow-up prompt is accepted (session not wedged busy).
    const res2 = await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "two" }] } as never);
    expect(res2.stopReason).toBe("end_turn");
    expect(settles).toHaveLength(2);
  });

  it("a rejecting onTurnStart does NOT wedge the session (gate released, ctx cleared)", async () => {
    // onTurnStart is INSIDE the try/finally (P2 review MEDIUM), so a rejecting start still
    // runs the finally: the enter() gate is released + the ctx cleared. The prompt rejects
    // (the start threw before the turn), but a follow-up prompt is accepted (not wedged).
    const { pipeline } = fakePipeline({ startThrows: true });
    const mgr = makeMgr({ pipeline });
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    let threw = false;
    try {
      await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "one" }] } as never);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    // Session not wedged: a follow-up prompt with a fresh (non-throwing) manager path works.
    const { pipeline: p2 } = fakePipeline();
    const mgr2 = createSessionManager(noopConnection(), fakeSdk({ cost: 0.005 }), { pipeline: p2 });
    const s2 = mgr2.newSession({ cwd: "/tmp" } as never).sessionId;
    const res = await mgr2.prompt({
      sessionId: s2,
      prompt: [{ type: "text", text: "ok" }],
    } as never);
    expect(res.stopReason).toBe("end_turn");
    // And the ORIGINAL session accepts a subsequent control op (gate was released).
    // A resume is a control op — it must not reject "session busy".
    await mgr.resumeSession({ sessionId, cwd: "/tmp" } as never);
  });
});

describe("Seam-B — concurrent same-session prompts (HIGH known limitation)", () => {
  it("two concurrent prompts on one session both settle and each fires onTurnSettle (no hang)", async () => {
    // KNOWN LIMITATION (P2 review HIGH): activeCtx has ONE slot per sessionId, so under a
    // steer the two concurrent turns' frames can't be tally-attributed apart. This test pins
    // the OBSERVABLE contract that survives the limitation: both prompts settle (no hang, no
    // wedged gate from the identity-guarded ctx delete) and onTurnSettle fires once per turn.
    // The internal tools/ttft skew is timing-dependent and intentionally NOT asserted here.
    const { pipeline, starts, settles } = fakePipeline();
    const mgr = makeMgr({ pipeline });
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    // Fire two prompts on the SAME session without awaiting the first (concurrent bodies →
    // promptPending reaches 2 for the long-lived backend, per the peer's steer model).
    const pA = mgr.prompt({ sessionId, prompt: [{ type: "text", text: "A" }] } as never);
    const pB = mgr.prompt({ sessionId, prompt: [{ type: "text", text: "B" }] } as never);
    const [rA, rB] = await Promise.all([pA, pB]);
    expect(rA.stopReason).toBeDefined();
    expect(rB.stopReason).toBeDefined();
    expect(starts).toHaveLength(2); // both turns opened a context
    expect(settles).toHaveLength(2); // both turns emitted a settle (no swallowed/lost record)
    // The gate is fully released (session accepts a subsequent control op — not wedged).
    await mgr.resumeSession({ sessionId, cwd: "/tmp" } as never);
  });
});

describe("Seam-B — zero behaviour change when absent", () => {
  it("no pipeline → prompt works, no context is built (baseline preserved)", async () => {
    const mgr = createSessionManager(noopConnection(), fakeSdk({ cost: 0.005 })); // no hooks at all
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    const res = await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    expect(res.stopReason).toBe("end_turn");
    expect(res.usage?.totalTokens).toBe(5);
  });

  it("an empty pipeline (hasStages:false) also makes no emit", async () => {
    const emptyLike: Pipeline = {
      hasStages: false,
      makeContext: () => {
        throw new Error("should not be called");
      },
      onTurnStart: async () => {
        throw new Error("should not be called");
      },
      onTurnSettle: async () => {
        throw new Error("should not be called");
      },
      onFrame: async (_c, f) => f,
      onPermissionRequest: async () => undefined,
    };
    const mgr = makeMgr({ pipeline: emptyLike });
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    const res = await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    expect(res.stopReason).toBe("end_turn"); // no throw → makeContext/onTurnStart never called
  });
});
