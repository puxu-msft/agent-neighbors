import { describe, expect, it } from "bun:test";
import * as lib from "../src/lib.ts";

// The published library barrel: assert the Stage 0 public surface is intact so
// downstream importers (and later stages) get a stable entrypoint.

describe("lib public surface", () => {
  it("exports the agent factory, serve(), and the reducer core", () => {
    expect(typeof lib.createAgent).toBe("function");
    expect(typeof lib.serve).toBe("function");
    expect(typeof lib.reduce).toBe("function");
    expect(typeof lib.createInitialState).toBe("function");
    expect(typeof lib.buildAgentCapabilities).toBe("function");
  });

  it("exports the reference helper + the drift detector", () => {
    expect(typeof lib.summarizeTurn).toBe("function");
    expect(typeof lib.decodeEventMeta).toBe("function");
    expect(typeof lib.isBuildDrift).toBe("function");
    expect(lib.FIXTURE_CLAUDE_BUILD).toBe("2.1.175");
  });

  it("exports agent identity + enrichment version constants", () => {
    expect(lib.AGENT_NAME).toBe("claude-acp");
    expect(typeof lib.AGENT_VERSION).toBe("string");
    expect(typeof lib.ENHANCED_VERSION).toBe("number");
  });
});
