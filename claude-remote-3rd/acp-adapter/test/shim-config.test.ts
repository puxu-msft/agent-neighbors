import { describe, expect, it } from "bun:test";
import { readShimConfig, ShimConfigError, type ShimConfig } from "../src/shim/config.ts";

// Security default (D6): capture stays "off" / trace stays false unless the EXACT
// documented token. This is a TABLE-DRIVEN property over adversarial env maps, not a
// single sample (plan-review T5). Env keys use the full `CLAUDE_ACP_SHIM_*` names.
type Env = Record<string, string | undefined>;

describe("readShimConfig — capture/trace fail-safe OFF unless exact token (D6)", () => {
  const adversarial: { name: string; env: Env }[] = [
    { name: "empty env", env: {} },
    { name: "CAPTURE uppercase FRAMES", env: { CLAUDE_ACP_SHIM_CAPTURE: "FRAMES" } },
    { name: 'CAPTURE "1"', env: { CLAUDE_ACP_SHIM_CAPTURE: "1" } },
    { name: 'CAPTURE "true"', env: { CLAUDE_ACP_SHIM_CAPTURE: "true" } },
    { name: 'CAPTURE " frames " padded', env: { CLAUDE_ACP_SHIM_CAPTURE: " frames " } },
    { name: 'CAPTURE "on"', env: { CLAUDE_ACP_SHIM_CAPTURE: "on" } },
    { name: 'TRACE "frames"', env: { CLAUDE_ACP_SHIM_TRACE: "frames" } },
    { name: 'TRACE "1"', env: { CLAUDE_ACP_SHIM_TRACE: "1" } },
    { name: 'TRACE "true"', env: { CLAUDE_ACP_SHIM_TRACE: "true" } },
    { name: 'TRACE "ON" uppercase', env: { CLAUDE_ACP_SHIM_TRACE: "ON" } },
    { name: 'CAPTURE "garbage"', env: { CLAUDE_ACP_SHIM_CAPTURE: "garbage" } },
  ];

  for (const { name, env } of adversarial) {
    it(`[${name}] → capture "off" AND trace false`, () => {
      const cfg = readShimConfig(env);
      expect(cfg.capture).toBe("off");
      expect(cfg.trace).toBe(false);
    });
  }

  it('capture flips to "frames" ONLY on the exact token (with OUT present)', () => {
    const cfg = readShimConfig({
      CLAUDE_ACP_SHIM_CAPTURE: "frames",
      CLAUDE_ACP_SHIM_OUT: "/tmp/tap.jsonl",
    });
    expect(cfg.capture).toBe("frames");
  });

  it('trace flips to true ONLY on the exact token "on"', () => {
    const cfg = readShimConfig({ CLAUDE_ACP_SHIM_TRACE: "on" });
    expect(cfg.trace).toBe(true);
  });
});

describe("readShimConfig — defaults", () => {
  it("uses documented defaults for an empty env", () => {
    const cfg = readShimConfig({});
    const expected: ShimConfig = {
      on: false,
      capture: "off",
      trace: false,
      rotateBytes: 104857600,
      retain: 8,
    };
    expect(cfg).toEqual(expected);
    expect("realExecutable" in cfg).toBe(false);
    expect("out" in cfg).toBe(false);
  });

  it('turns on ONLY on the exact token "on"', () => {
    expect(readShimConfig({ CLAUDE_ACP_SHIM: "on" }).on).toBe(true);
    expect(readShimConfig({ CLAUDE_ACP_SHIM: "1" }).on).toBe(false);
    expect(readShimConfig({ CLAUDE_ACP_SHIM: "true" }).on).toBe(false);
    expect(readShimConfig({ CLAUDE_ACP_SHIM: "ON" }).on).toBe(false);
  });

  it("reads realExecutable / out passthrough", () => {
    const cfg = readShimConfig({
      CLAUDE_ACP_SHIM_REAL_EXECUTABLE: "/usr/bin/claude",
      CLAUDE_ACP_SHIM_OUT: "/var/log/tap.jsonl",
    });
    expect(cfg.realExecutable).toBe("/usr/bin/claude");
    expect(cfg.out).toBe("/var/log/tap.jsonl");
  });

  it("parses rotateBytes / retain, ignoring garbage (falls back to defaults)", () => {
    expect(
      readShimConfig({ CLAUDE_ACP_SHIM_ROTATE_BYTES: "500", CLAUDE_ACP_SHIM_RETAIN: "3" }),
    ).toMatchObject({
      rotateBytes: 500,
      retain: 3,
    });
    expect(
      readShimConfig({ CLAUDE_ACP_SHIM_ROTATE_BYTES: "nope", CLAUDE_ACP_SHIM_RETAIN: "-2" }),
    ).toMatchObject({
      rotateBytes: 104857600,
      retain: 8,
    });
  });
});

describe("readShimConfig — fail-closed contradiction (§9.1/D6)", () => {
  it("throws ShimConfigError when CAPTURE=frames but no OUT (nowhere to write raw)", () => {
    expect(() => readShimConfig({ CLAUDE_ACP_SHIM_CAPTURE: "frames" })).toThrow(ShimConfigError);
  });

  it("does NOT throw when CAPTURE=frames AND OUT is set", () => {
    expect(() =>
      readShimConfig({ CLAUDE_ACP_SHIM_CAPTURE: "frames", CLAUDE_ACP_SHIM_OUT: "/tmp/x" }),
    ).not.toThrow();
  });

  it("does NOT throw for capture=off without OUT (no contradiction)", () => {
    expect(() => readShimConfig({})).not.toThrow();
  });

  it("ShimConfigError is an Error subclass", () => {
    expect(new ShimConfigError("x")).toBeInstanceOf(Error);
  });
});
