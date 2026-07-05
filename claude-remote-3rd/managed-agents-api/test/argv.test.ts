import { test, expect } from "bun:test";
import { buildClaudeArgv, DEFAULT_ARGV, type ClaudeConfig } from "../core/argv";

// Independent oracle: scan an argv for `--session-id` occurrences and pair each
// with the token that follows it. Kept deliberately separate from the builder's
// own logic so the tests check properties, not a byte-pinned template.
function sessionIdPairs(argv: string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--session-id") values.push(argv[i + 1]!);
  }
  return values;
}

// Preserved subsequence check: every element of `sub`, in order, appears in
// `full` (gaps allowed). Proves base flags survive and keep their relative order.
function isSubsequence(sub: string[], full: string[]): boolean {
  let j = 0;
  for (const el of full) {
    if (j < sub.length && el === sub[j]) j++;
  }
  return j === sub.length;
}

test("injects --session-id immediately followed by the id, exactly once", () => {
  const base = ["claude", "--print"];
  const out = buildClaudeArgv(base, { sessionId: "X" });
  const ids = sessionIdPairs(out);
  expect(ids).toEqual(["X"]);
  // adjacency: the flag is directly before its value
  const idx = out.indexOf("--session-id");
  expect(out[idx + 1]).toBe("X");
});

test("preserves all base flags in their original order", () => {
  const out = buildClaudeArgv(DEFAULT_ARGV, { sessionId: "sess_1" });
  expect(isSubsequence(DEFAULT_ARGV, out)).toBe(true);
});

test("with no extras, result is base plus exactly the id pair (additive)", () => {
  const base = ["claude", "--print", "--verbose"];
  const out = buildClaudeArgv(base, { sessionId: "sid" });
  // additive: length grows by exactly the flag+value pair
  expect(out.length).toBe(base.length + 2);
  // every base element still present, in order
  expect(isSubsequence(base, out)).toBe(true);
  // only one session-id, and it's the new one
  expect(sessionIdPairs(out)).toEqual(["sid"]);
});

test("appends extraArgs in order after the base flags", () => {
  const base = ["claude", "--print"];
  const out = buildClaudeArgv(base, { sessionId: "sid", extraArgs: ["--foo", "bar"] });
  expect(isSubsequence(["--foo", "bar"], out)).toBe(true);
  // --foo bar stay adjacent and in order
  const fooIdx = out.indexOf("--foo");
  expect(out[fooIdx + 1]).toBe("bar");
  // base flags still present
  expect(isSubsequence(base, out)).toBe(true);
});

test("dedup/override: a base --session-id is replaced by the per-session id, kept once", () => {
  const out = buildClaudeArgv(["claude", "--session-id", "OLD", "--print"], { sessionId: "NEW" });
  expect(sessionIdPairs(out)).toEqual(["NEW"]);
  expect(out).toContain("--print");
  expect(out).not.toContain("OLD");
});

test("does not mutate the input base array", () => {
  const base = ["claude", "--session-id", "OLD", "--print"];
  const snapshot = [...base];
  buildClaudeArgv(base, { sessionId: "NEW", extraArgs: ["--foo"] });
  expect(base).toEqual(snapshot);
});

// ---- S3 Phase 1: native config flags ----------------------------------------
//
// Independent oracle: collect the values that immediately follow each occurrence
// of `flag`. Used to check flag+value adjacency without byte-pinning the whole
// argv (intercom-test-discipline: assert presence + adjacency, not a template).
function valuesAfter(argv: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag) out.push(argv[i + 1]!);
  }
  return out;
}

const BASE = ["claude", "--print"];

test("config.model emits --model immediately followed by the model, once", () => {
  const out = buildClaudeArgv(BASE, { sessionId: "s", config: { model: "claude-x" } });
  expect(valuesAfter(out, "--model")).toEqual(["claude-x"]);
});

test("config.systemPrompt emits the pre-decided flag + text adjacent (append variant)", () => {
  const config: ClaudeConfig = { systemPrompt: { flag: "--append-system-prompt", text: "T" } };
  const out = buildClaudeArgv(BASE, { sessionId: "s", config });
  expect(valuesAfter(out, "--append-system-prompt")).toEqual(["T"]);
  expect(out).not.toContain("--system-prompt");
});

test("config.systemPrompt honors the --system-prompt flag choice (not hardcoded)", () => {
  const config: ClaudeConfig = { systemPrompt: { flag: "--system-prompt", text: "U" } };
  const out = buildClaudeArgv(BASE, { sessionId: "s", config });
  expect(valuesAfter(out, "--system-prompt")).toEqual(["U"]);
  expect(out).not.toContain("--append-system-prompt");
});

test("config.addDirs emits one --add-dir per entry, in array order", () => {
  const out = buildClaudeArgv(BASE, { sessionId: "s", config: { addDirs: ["a", "b"] } });
  expect(valuesAfter(out, "--add-dir")).toEqual(["a", "b"]);
});

test("config.permissionMode emits --permission-mode <mode>", () => {
  const out = buildClaudeArgv(BASE, { sessionId: "s", config: { permissionMode: "acceptEdits" } });
  expect(valuesAfter(out, "--permission-mode")).toEqual(["acceptEdits"]);
});

test("config.mcpConfigPath emits --mcp-config <path>; --strict-mcp-config only when strict is true", () => {
  const noStrict = buildClaudeArgv(BASE, { sessionId: "s", config: { mcpConfigPath: "/tmp/x.json" } });
  expect(valuesAfter(noStrict, "--mcp-config")).toEqual(["/tmp/x.json"]);
  expect(noStrict).not.toContain("--strict-mcp-config");

  const withStrict = buildClaudeArgv(BASE, {
    sessionId: "s",
    config: { mcpConfigPath: "/tmp/x.json", strictMcpConfig: true },
  });
  expect(valuesAfter(withStrict, "--mcp-config")).toEqual(["/tmp/x.json"]);
  expect(withStrict).toContain("--strict-mcp-config");

  const strictFalse = buildClaudeArgv(BASE, {
    sessionId: "s",
    config: { mcpConfigPath: "/tmp/x.json", strictMcpConfig: false },
  });
  expect(strictFalse).not.toContain("--strict-mcp-config");
});

test("config.allowedTools emits --allowedTools carrying every tool; absent unless populated", () => {
  const out = buildClaudeArgv(BASE, {
    sessionId: "s",
    config: { allowedTools: ["Read", "mcp__acp-custom__foo"] },
  });
  const values = valuesAfter(out, "--allowedTools");
  expect(values.length).toBe(1);
  expect(values[0]).toContain("Read");
  expect(values[0]).toContain("mcp__acp-custom__foo");

  // A5-preservation at the builder level: absent when the config doesn't carry it.
  const without = buildClaudeArgv(BASE, { sessionId: "s", config: { model: "m" } });
  expect(without).not.toContain("--allowedTools");
  // and strict is likewise builder-invented-free
  expect(without).not.toContain("--strict-mcp-config");
});

test("config.disallowedTools emits --disallowedTools carrying every tool", () => {
  const out = buildClaudeArgv(BASE, { sessionId: "s", config: { disallowedTools: ["Bash"] } });
  const values = valuesAfter(out, "--disallowedTools");
  expect(values.length).toBe(1);
  expect(values[0]).toContain("Bash");
});

test("empty tool arrays emit nothing (builder must not invent flags)", () => {
  const out = buildClaudeArgv(BASE, {
    sessionId: "s",
    config: { allowedTools: [], disallowedTools: [], addDirs: [] },
  });
  expect(out).not.toContain("--allowedTools");
  expect(out).not.toContain("--disallowedTools");
  expect(out).not.toContain("--add-dir");
});

test("regression: no config => byte-identical to the pre-S3 argv, and base is unmutated", () => {
  const base = ["claude", "--print", "--verbose"];
  const snapshot = [...base];
  const withoutConfig = buildClaudeArgv(base, { sessionId: "sid", extraArgs: ["--foo", "bar"] });
  const undefinedConfig = buildClaudeArgv(base, {
    sessionId: "sid",
    extraArgs: ["--foo", "bar"],
    config: undefined,
  });
  const allUndefined = buildClaudeArgv(base, {
    sessionId: "sid",
    extraArgs: ["--foo", "bar"],
    config: {},
  });
  const expected = [...base, "--session-id", "sid", "--foo", "bar"];
  expect(withoutConfig).toEqual(expected);
  expect(undefinedConfig).toEqual(expected);
  expect(allUndefined).toEqual(expected);
  expect(base).toEqual(snapshot);
});

test("combined config emits every requested flag (presence, not a byte-pinned array)", () => {
  const config: ClaudeConfig = {
    model: "claude-x",
    systemPrompt: { flag: "--append-system-prompt", text: "SP" },
    permissionMode: "acceptEdits",
    addDirs: ["d1", "d2"],
    mcpConfigPath: "/tmp/m.json",
    strictMcpConfig: true,
    allowedTools: ["Read"],
    disallowedTools: ["Bash"],
  };
  const out = buildClaudeArgv(BASE, { sessionId: "s", config });
  expect(valuesAfter(out, "--model")).toEqual(["claude-x"]);
  expect(valuesAfter(out, "--append-system-prompt")).toEqual(["SP"]);
  expect(valuesAfter(out, "--permission-mode")).toEqual(["acceptEdits"]);
  expect(valuesAfter(out, "--add-dir")).toEqual(["d1", "d2"]);
  expect(valuesAfter(out, "--mcp-config")).toEqual(["/tmp/m.json"]);
  expect(out).toContain("--strict-mcp-config");
  expect(valuesAfter(out, "--allowedTools")[0]).toContain("Read");
  expect(valuesAfter(out, "--disallowedTools")[0]).toContain("Bash");
  // session-id still injected exactly once
  expect(sessionIdPairs(out)).toEqual(["s"]);
  // base preserved
  expect(isSubsequence(BASE, out)).toBe(true);
});
