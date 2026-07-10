import { describe, expect, it } from "bun:test";
import { buildAgentCapabilities, enhancedCapabilities } from "../src/capabilities.ts";

describe("capabilities", () => {
  it("advertises the _meta.claudeCode.enhanced block with usage + events + subagent + rewind + steering ON", () => {
    const caps = buildAgentCapabilities() as {
      _meta?: { claudeCode?: { enhanced?: Record<string, unknown> } };
    };
    const enhanced = caps._meta?.claudeCode?.enhanced;
    expect(enhanced).toEqual({
      version: 4,
      usage: true,
      events: true,
      subagent: true,
      rewind: true,
      steering: true,
      governance: false,
      audit: false,
    });
  });

  it("advertises the gap-8 session-control surface (load + fork + resume)", () => {
    const caps = buildAgentCapabilities() as {
      loadSession?: boolean;
      sessionCapabilities?: { fork?: unknown; resume?: unknown };
    };
    expect(caps.loadSession).toBe(true);
    expect(caps.sessionCapabilities).toEqual({ fork: {}, resume: {} });
  });

  it("enhancedCapabilities is versioned with usage+events+subagent+rewind+steering on, the rest off", () => {
    const e = enhancedCapabilities();
    expect(e.version).toBe(4);
    expect([e.usage, e.events, e.subagent, e.rewind, e.steering]).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect([e.governance, e.audit]).toEqual([false, false]);
  });
});
