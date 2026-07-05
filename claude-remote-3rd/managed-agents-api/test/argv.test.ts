import { test, expect } from "bun:test";
import { buildClaudeArgv, DEFAULT_ARGV } from "../core/argv";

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
