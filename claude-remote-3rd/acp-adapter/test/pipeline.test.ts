import { describe, expect, it } from "bun:test";
import { createPipeline, emptyPipeline } from "../src/pipeline/pipeline.ts";
import type { Capability, MiddlewareStage, TurnContext } from "../src/pipeline/types.ts";
import type { SessionUpdate } from "@agentclientprotocol/sdk";

// A minimal frame builder (the runner only cares about identity/transform, not shape).
function frame(text = "x"): SessionUpdate {
  return {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  } as unknown as SessionUpdate;
}

function makeCtx(): TurnContext {
  return {
    sessionId: "s",
    transport: "stdio",
    startedAt: Date.now(),
    toolCalls: new Map(),
    scratch: new Map(),
  };
}

/** A recording stage with configurable hooks. */
function stage(
  name: string,
  capability: Capability,
  hooks: Partial<MiddlewareStage> = {},
): MiddlewareStage {
  return { name, capability, ...hooks };
}

describe("pipeline — zero cost when absent", () => {
  it("emptyPipeline has no stages and returns the same frame reference", async () => {
    expect(emptyPipeline.hasStages).toBe(false);
    const f = frame();
    const out = await emptyPipeline.onFrame(makeCtx(), f);
    expect(out).toBe(f); // same reference — no copy, no transform
    expect(await emptyPipeline.onPermissionRequest(makeCtx(), {} as never)).toBeUndefined();
    // lifecycle no-ops resolve without touching anything
    await emptyPipeline.onTurnStart(makeCtx());
    await emptyPipeline.onTurnSettle(makeCtx(), { stopReason: "end_turn" });
  });

  it("createPipeline([]) is hasStages:false", () => {
    expect(createPipeline([]).hasStages).toBe(false);
  });
});

describe("pipeline — ordering by capability tier then registration", () => {
  it("onTurnSettle fires observe stages in registration order", async () => {
    const order: string[] = [];
    const p = createPipeline([
      stage("a", "observe", { onTurnSettle: async () => void order.push("a") }),
      stage("b", "observe", { onTurnSettle: async () => void order.push("b") }),
    ]);
    await p.onTurnSettle(makeCtx(), { stopReason: "end_turn" });
    expect(order).toEqual(["a", "b"]);
  });

  it("onFrame runs transform before observe", async () => {
    const order: string[] = [];
    const p = createPipeline([
      stage("obs", "observe", { onFrame: async () => void order.push("observe") }),
      stage("xf", "transform", {
        onFrame: async (_c, f) => {
          order.push("transform");
          return f;
        },
      }),
    ]);
    await p.onFrame(makeCtx(), frame());
    expect(order).toEqual(["transform", "observe"]); // transform tier first despite later registration
  });
});

describe("pipeline — onFrame transform + drop", () => {
  it("a transform stage rewrites the frame", async () => {
    const rewritten = frame("rewritten");
    const p = createPipeline([stage("xf", "transform", { onFrame: async () => rewritten })]);
    expect(await p.onFrame(makeCtx(), frame("orig"))).toBe(rewritten);
  });

  it("a transform returning null drops the frame (observe never sees it)", async () => {
    let observed = false;
    const p = createPipeline([
      stage("xf", "transform", { onFrame: async () => null }),
      stage("obs", "observe", { onFrame: async () => void (observed = true) }),
    ]);
    expect(await p.onFrame(makeCtx(), frame())).toBeNull();
    expect(observed).toBe(false); // dropped before observe
  });

  it("an observe stage returning a value does NOT rewrite the frame", async () => {
    const orig = frame("orig");
    const p = createPipeline([
      stage("obs", "observe", { onFrame: async () => frame("ignored") as never }),
    ]);
    expect(await p.onFrame(makeCtx(), orig)).toBe(orig);
  });
});

describe("pipeline — fail-policy", () => {
  it("observe throw in onFrame fails OPEN (frame passes through unchanged)", async () => {
    const orig = frame("orig");
    const p = createPipeline([
      stage("obs", "observe", {
        onFrame: async () => {
          throw new Error("boom");
        },
      }),
    ]);
    expect(await p.onFrame(makeCtx(), orig)).toBe(orig);
  });

  it("transform throw in onFrame fails CLOSED (frame dropped → null)", async () => {
    const p = createPipeline([
      stage("xf", "transform", {
        onFrame: async () => {
          throw new Error("boom");
        },
      }),
    ]);
    expect(await p.onFrame(makeCtx(), frame())).toBeNull();
  });

  it("observe throw in onTurnSettle is swallowed (turn proceeds)", async () => {
    const order: string[] = [];
    const p = createPipeline([
      stage("bad", "observe", {
        onTurnSettle: async () => {
          throw new Error("boom");
        },
      }),
      stage("good", "observe", { onTurnSettle: async () => void order.push("good") }),
    ]);
    await p.onTurnSettle(makeCtx(), { stopReason: "end_turn" }); // must not throw
    expect(order).toEqual(["good"]); // later stage still runs
  });
});

describe("pipeline — per-stage timeout", () => {
  it("a hanging observe onTurnSettle is bounded by the timeout (turn proceeds)", async () => {
    const p = createPipeline(
      [stage("hang", "observe", { onTurnSettle: () => new Promise<void>(() => {}) })],
      { stageTimeoutMs: 20 },
    );
    const t0 = Date.now();
    await p.onTurnSettle(makeCtx(), { stopReason: "end_turn" });
    expect(Date.now() - t0).toBeLessThan(500); // did not hang forever
  });

  it("a hanging transform onFrame times out fail-CLOSED (frame dropped)", async () => {
    const p = createPipeline(
      [stage("hang", "transform", { onFrame: () => new Promise<SessionUpdate>(() => {}) })],
      { stageTimeoutMs: 20 },
    );
    expect(await p.onFrame(makeCtx(), frame())).toBeNull();
  });
});

describe("pipeline — onPermissionRequest decide", () => {
  it("the first decide returning shortCircuit wins (no client)", async () => {
    const sc = { shortCircuit: { outcome: { outcome: "cancelled" } } } as never;
    const p = createPipeline([
      stage("d1", "decide", { onPermissionRequest: async () => undefined }),
      stage("d2", "decide", { onPermissionRequest: async () => sc }),
    ]);
    expect(await p.onPermissionRequest(makeCtx(), {} as never)).toBe(sc);
  });

  it("no decide → undefined (defer to client)", async () => {
    const p = createPipeline([stage("obs", "observe", {})]);
    expect(await p.onPermissionRequest(makeCtx(), {} as never)).toBeUndefined();
  });

  it("a decide throw fails CLOSED (deny) — surfaced as a shortCircuit deny", async () => {
    const p = createPipeline([
      stage("d", "decide", {
        onPermissionRequest: async () => {
          throw new Error("boom");
        },
      }),
    ]);
    const out = await p.onPermissionRequest(makeCtx(), {} as never);
    // fail-closed: a thrown decide denies rather than deferring to the client.
    expect(out && "shortCircuit" in out).toBe(true);
  });
});

describe("pipeline — scratch isolation", () => {
  it("stages share the ctx.scratch map (documented coupling boundary)", async () => {
    const p = createPipeline([
      stage("w", "observe", { onTurnStart: async (ctx) => void ctx.scratch.set("k", 1) }),
      stage("r", "observe", {
        onTurnStart: async (ctx) => void ctx.scratch.set("seen", ctx.scratch.get("k")),
      }),
    ]);
    const ctx = makeCtx();
    await p.onTurnStart(ctx);
    expect(ctx.scratch.get("seen")).toBe(1);
  });
});
