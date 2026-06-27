import { describe, expect, it } from "bun:test";
import { loadSdkMessages, runReducer } from "./golden.ts";
import { decodeUsageMeta } from "../src/helper/usage.ts";

function usageFrames(name: string): Record<string, unknown>[] {
  return runReducer(name).frames.filter((f) => f.sessionUpdate === "usage_update");
}

function resultMessage(name: string): {
  total_cost_usd?: number;
  usage?: { input_tokens?: number; service_tier?: string; inference_geo?: string };
  modelUsage?: Record<string, unknown>;
} {
  const msg = loadSdkMessages(name).find((m) => m.type === "result");
  return msg as never;
}

describe("usage _meta — Stage 2 enrichment", () => {
  it("every usage_update carries _meta.claudeCode.usage (and ONLY under claudeCode)", () => {
    for (const name of ["simple-turn", "tool-turn"]) {
      const frames = usageFrames(name);
      expect(frames.length).toBeGreaterThan(0);
      for (const frame of frames) {
        const meta = frame._meta as { claudeCode?: unknown } | undefined;
        expect(meta).toBeDefined();
        // Neutral invariant: the only _meta root is our vendor namespace.
        expect(Object.keys(meta!)).toEqual(["claudeCode"]);
        expect(decodeUsageMeta(frame)).toBeDefined();
      }
    }
  });

  it("mid-stream frames are token-only (final:false, no cost/tier/geo)", () => {
    const metas = usageFrames("simple-turn").map(decodeUsageMeta);
    const mid = metas.slice(0, -1); // all but the result-final frame
    expect(mid.length).toBeGreaterThan(0);
    for (const m of mid) {
      expect(m!.final).toBe(false);
      expect(m!.total_cost_usd).toBeUndefined();
      expect(m!.service_tier).toBeUndefined();
      expect(m!.inference_geo).toBeUndefined();
      expect(typeof m!.input_tokens).toBe("number");
      expect(typeof m!.output_tokens).toBe("number");
      expect(m!.model).toBe("claude-opus-4-8");
    }
  });

  it("turn-final frame recovers cost/tier/geo/perModel from result (final:true)", () => {
    for (const name of ["simple-turn", "tool-turn"]) {
      const frames = usageFrames(name);
      const finalMeta = decodeUsageMeta(frames[frames.length - 1]!);
      const result = resultMessage(name);
      expect(finalMeta!.final).toBe(true);
      expect(finalMeta!.total_cost_usd).toBe(result.total_cost_usd!);
      expect(finalMeta!.service_tier).toBe(result.usage!.service_tier!);
      expect(finalMeta!.inference_geo).toBe(result.usage!.inference_geo!);
      expect(finalMeta!.input_tokens).toBe(result.usage!.input_tokens!);
      expect(finalMeta!.perModel).toEqual(result.modelUsage as never);
      // cost is present on a turn — and unconditionally (ungated).
      expect(typeof finalMeta!.total_cost_usd).toBe("number");
    }
  });

  it("native usage fields are unchanged by the enrichment (Tier-2: _meta is additive)", () => {
    // The golden reducer test asserts the native used/size/cost projection; here
    // we just confirm the native fields coexist with _meta on the same frame.
    const finalFrame = usageFrames("simple-turn").at(-1)!;
    expect(typeof finalFrame.used).toBe("number");
    expect(typeof finalFrame.size).toBe("number");
    expect(finalFrame.cost).toEqual({
      amount: resultMessage("simple-turn").total_cost_usd,
      currency: "USD",
    } as never);
  });
});
