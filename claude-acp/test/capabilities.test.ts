import { describe, expect, it } from "bun:test";
import { buildAgentCapabilities, enhancedCapabilities } from "../src/capabilities.ts";

describe("capabilities", () => {
  it("advertises the _meta.claudeCode.enhanced block with all flags OFF in Stage 1", () => {
    const caps = buildAgentCapabilities() as {
      _meta?: { claudeCode?: { enhanced?: Record<string, unknown> } };
    };
    const enhanced = caps._meta?.claudeCode?.enhanced;
    expect(enhanced).toEqual({
      version: 1,
      usage: false,
      events: false,
      subagent: false,
      governance: false,
      audit: false,
    });
  });

  it("enhancedCapabilities is versioned and all-false", () => {
    const e = enhancedCapabilities();
    expect(e.version).toBe(1);
    expect([e.usage, e.events, e.subagent, e.governance, e.audit]).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });
});
