import { describe, expect, it } from "bun:test";
import { intercept, type Verdict } from "../src/shim/intercept.ts";

// Stage-5 regression fence: with all seams OFF, intercept is the IDENTITY tap —
// it observes live, never mutates, never denies. Asserted with DEEP-EQUAL (not
// reference) over a table of frame shapes so the fence survives a future refactor
// that clones the frame without changing its content (plan-review MINOR).
const frames: { name: string; obj: unknown }[] = [
  { name: "system:init", obj: { type: "system", subtype: "init", claude_code_version: "2.1.9" } },
  {
    name: "control_request",
    obj: { type: "control_request", request_id: "r1", request: { subtype: "interrupt" } },
  },
  { name: "control_response", obj: { type: "control_response", response_id: "r1" } },
  {
    name: "assistant",
    obj: {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
    },
  },
  { name: "user", obj: { type: "user", message: { role: "user", content: "prompt" } } },
  { name: "result", obj: { type: "result", subtype: "success", total_cost_usd: 0.01 } },
  { name: "unknown shape", obj: { foo: 1, nested: { a: [1, 2, 3] } } },
  { name: "non-object garbage", obj: "garbage" },
  { name: "null", obj: null },
  { name: "number", obj: 42 },
];

describe("intercept — all-seams-off identity tap (Stage-5 regression fence)", () => {
  for (const dir of ["in", "out"] as const) {
    for (const { name, obj } of frames) {
      it(`[dir=${dir}] ${name} → { frame: <deep-equal input>, forward: true }`, () => {
        const v: Verdict = intercept(obj, dir);
        expect(v.forward).toBe(true); // deny=never (observe live)
        expect(v.frame).toEqual(obj); // mutate=identity (deep-equal, not reference)
      });
    }
  }

  it("forward is ALWAYS true — the stub never denies", () => {
    for (const { obj } of frames) {
      expect(intercept(obj, "in").forward).toBe(true);
      expect(intercept(obj, "out").forward).toBe(true);
    }
  });
});
