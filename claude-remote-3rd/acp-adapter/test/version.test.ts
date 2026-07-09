import { describe, expect, it } from "bun:test";
import {
  claudeBuildFromInit,
  driftWarning,
  FIXTURE_CLAUDE_BUILD,
  isBuildDrift,
  parseClaudeVersion,
} from "../src/version.ts";

describe("claude build-version detector", () => {
  it("parses the version out of `claude --version` output", () => {
    expect(parseClaudeVersion("2.1.175 (Claude Code)")).toBe("2.1.175");
    expect(parseClaudeVersion("claude 2.2.0-beta\n")).toBe("2.2.0");
    expect(parseClaudeVersion("node 22.0.0 / claude 2.1.175")).toBe("2.1.175"); // prefer claude-labelled
    expect(parseClaudeVersion("no version here")).toBeUndefined();
  });

  it("reads the build from a system:init message", () => {
    expect(claudeBuildFromInit({ claude_code_version: "2.1.175" })).toBe("2.1.175");
    expect(claudeBuildFromInit({})).toBeUndefined();
    expect(claudeBuildFromInit({ claude_code_version: 42 })).toBeUndefined();
  });

  it("flags drift only when a known build differs from the fixture build", () => {
    // Pin the anchor with a LITERAL (not FIXTURE_CLAUDE_BUILD itself — feeding the function
    // its own reference constant is `x !== x` = false by construction, an untestable tautology).
    expect(isBuildDrift("2.1.175")).toBe(false); // == the fixture build → no drift
    expect(isBuildDrift("9.9.9")).toBe(true);
    expect(isBuildDrift(undefined)).toBe(false); // unknown build → don't cry wolf
  });

  it("the drift warning names both builds", () => {
    const w = driftWarning("9.9.9");
    expect(w).toContain("9.9.9");
    expect(w).toContain(FIXTURE_CLAUDE_BUILD);
  });
});
