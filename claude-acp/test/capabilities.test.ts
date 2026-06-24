import { describe, expect, it } from "bun:test";
import { buildAgentCapabilities, enhancedCapabilities } from "../src/capabilities.ts";

describe("capabilities", () => {
  it("advertises the _meta.claudeCode.enhanced block with usage + events ON (Stage 2 + 3)", () => {
    const caps = buildAgentCapabilities() as {
      _meta?: { claudeCode?: { enhanced?: Record<string, unknown> } };
    };
    const enhanced = caps._meta?.claudeCode?.enhanced;
    expect(enhanced).toEqual({
      version: 1,
      usage: true,
      events: true,
      subagent: false,
      governance: false,
      audit: false,
    });
  });

  it("enhancedCapabilities is versioned with usage+events on, the rest off", () => {
    const e = enhancedCapabilities();
    expect(e.version).toBe(1);
    expect([e.usage, e.events]).toEqual([true, true]);
    expect([e.subagent, e.governance, e.audit]).toEqual([false, false, false]);
  });
});
