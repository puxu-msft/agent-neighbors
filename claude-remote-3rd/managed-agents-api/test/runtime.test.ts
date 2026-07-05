import { test, expect } from "bun:test";
import { readRuntime, markHibernated, markAwake } from "../core/runtime";
import type { SessionObj } from "../core/types";

// S2 Phase 2 — pure hibernate-state helpers over a SessionObj's metadata["ma:runtime"] JSON string.
// readRuntime parses (tolerant of absent/malformed); markHibernated/markAwake toggle the internal
// hibernate flag immutably (return a NEW SessionObj, keep the value a STRING). Used by Task 3's
// hibernateLive/reawaken. Unit-tested here: parse tolerance + the mark → read → clear → read round-trip.

function sessionWith(runtime: Record<string, unknown> | string | undefined, extraMeta: Record<string, unknown> = {}): SessionObj {
  const metadata: Record<string, unknown> = { ...extraMeta };
  if (runtime !== undefined) metadata["ma:runtime"] = typeof runtime === "string" ? runtime : JSON.stringify(runtime);
  return {
    type: "session", id: "session_x", title: null, status: "idle",
    created_at: "t0", updated_at: "t0", archived_at: null,
    environment_id: "env_1", agent: {} as SessionObj["agent"], resources: [], outcome_evaluations: [],
    stats: {}, usage: {}, vault_ids: [], metadata,
  };
}

test("readRuntime parses a well-formed ma:runtime string into its fields", () => {
  const obj = sessionWith({ claude_session_id: "cs", cwd: "/w", spawn_mode: "worktree", config_dir: "/cfg", mode: "isolated" });
  const rt = readRuntime(obj);
  expect(rt.claude_session_id).toBe("cs");
  expect(rt.cwd).toBe("/w");
  expect(rt.spawn_mode).toBe("worktree");
  expect(rt.config_dir).toBe("/cfg");
  expect(rt.mode).toBe("isolated");
  expect(rt.hibernated).toBeUndefined();
});

test("readRuntime tolerates an absent ma:runtime key (non-cloud session) → {}", () => {
  expect(readRuntime(sessionWith(undefined))).toEqual({});
});

test("readRuntime tolerates a malformed / non-JSON ma:runtime string → {}", () => {
  expect(readRuntime(sessionWith("caller-forged-not-json"))).toEqual({});
  expect(readRuntime(sessionWith("{ broken"))).toEqual({});
});

test("readRuntime tolerates a non-string ma:runtime value → {}", () => {
  const obj = sessionWith(undefined);
  (obj.metadata as Record<string, unknown>)["ma:runtime"] = { not: "a string" };
  expect(readRuntime(obj)).toEqual({});
});

test("markHibernated sets hibernated:true + hibernated_at, preserving every other field, immutably", () => {
  const obj = sessionWith({ claude_session_id: "cs", cwd: "/w", config_dir: "/cfg", mode: "isolated" }, { keep: "me" });
  const before = obj.metadata["ma:runtime"]; // snapshot the input's runtime string
  const out = markHibernated(obj, "2026-07-06T00:00:00.000Z");

  // immutable: a NEW object, input untouched
  expect(out).not.toBe(obj);
  expect(obj.metadata["ma:runtime"]).toBe(before); // input runtime string unchanged

  const rt = readRuntime(out);
  expect(rt.hibernated).toBe(true);
  expect(rt.hibernated_at).toBe("2026-07-06T00:00:00.000Z");
  // pre-existing runtime fields survive
  expect(rt.claude_session_id).toBe("cs");
  expect(rt.cwd).toBe("/w");
  expect(rt.config_dir).toBe("/cfg");
  expect(rt.mode).toBe("isolated");
  // unrelated metadata keys survive; the value stays a STRING (SDK-faithful wire)
  expect(out.metadata.keep).toBe("me");
  expect(typeof out.metadata["ma:runtime"]).toBe("string");
});

test("markAwake clears hibernated + hibernated_at, preserving every other field, immutably", () => {
  const hibernated = markHibernated(sessionWith({ claude_session_id: "cs", config_dir: "/cfg", mode: "allowlist" }), "2026-07-06T00:00:00.000Z");
  const awake = markAwake(hibernated);

  expect(awake).not.toBe(hibernated);
  const rt = readRuntime(awake);
  expect(rt.hibernated).toBeUndefined();
  expect(rt.hibernated_at).toBeUndefined();
  // the rest of the runtime survives the clear
  expect(rt.claude_session_id).toBe("cs");
  expect(rt.config_dir).toBe("/cfg");
  expect(rt.mode).toBe("allowlist");
  expect(typeof awake.metadata["ma:runtime"]).toBe("string");
});

test("round-trip: mark → read (hibernated) → clear → read (not hibernated)", () => {
  const base = sessionWith({ claude_session_id: "cs", mode: "inherit", config_dir: null });
  expect(readRuntime(base).hibernated).toBeUndefined();

  const asleep = markHibernated(base, "2026-07-06T01:02:03.000Z");
  const r1 = readRuntime(asleep);
  expect(r1.hibernated).toBe(true);
  expect(r1.hibernated_at).toBe("2026-07-06T01:02:03.000Z");

  const woke = markAwake(asleep);
  const r2 = readRuntime(woke);
  expect(r2.hibernated).toBeUndefined();
  expect(r2.hibernated_at).toBeUndefined();
  expect(r2.claude_session_id).toBe("cs"); // identity survives the whole cycle
});
