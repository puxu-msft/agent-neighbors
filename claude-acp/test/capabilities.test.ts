import { describe, expect, it } from "bun:test";
import { buildAgentCapabilities, enhancedCapabilities } from "../src/capabilities.ts";

describe("capabilities", () => {
  it("advertises the _meta.claudeCode.enhanced block with usage + events + subagent + rewind ON", () => {
    const caps = buildAgentCapabilities() as {
      _meta?: { claudeCode?: { enhanced?: Record<string, unknown> } };
    };
    const enhanced = caps._meta?.claudeCode?.enhanced;
    expect(enhanced).toEqual({
      version: 3,
      usage: true,
      events: true,
      subagent: true,
      rewind: true,
      governance: false,
      audit: false,
    });
  });

  it("advertises the gap-8 session-control surface (fork + resume), loadSession off", () => {
    const caps = buildAgentCapabilities() as {
      loadSession?: boolean;
      sessionCapabilities?: { fork?: unknown; resume?: unknown };
    };
    expect(caps.loadSession).toBe(false);
    expect(caps.sessionCapabilities).toEqual({ fork: {}, resume: {} });
  });

  it("enhancedCapabilities is versioned with usage+events+subagent+rewind on, the rest off", () => {
    const e = enhancedCapabilities();
    expect(e.version).toBe(3);
    expect([e.usage, e.events, e.subagent, e.rewind]).toEqual([true, true, true, true]);
    expect([e.governance, e.audit]).toEqual([false, false]);
  });
});
