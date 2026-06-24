import { describe, expect, it } from "bun:test";
import * as lib from "../src/lib.ts";

// The published library barrel: assert the Stage 0 public surface is intact so
// downstream importers (and later stages) get a stable entrypoint.

describe("lib public surface", () => {
  it("exports the no-op agent factory and serve()", () => {
    expect(typeof lib.createNoopAgent).toBe("function");
    expect(typeof lib.serve).toBe("function");
  });

  it("exports agent identity constants", () => {
    expect(lib.AGENT_NAME).toBe("claude-acp");
    expect(typeof lib.AGENT_VERSION).toBe("string");
  });
});
