import { describe, expect, it } from "bun:test";
import { createInitialState } from "../src/reducer/state.ts";
import { reduce } from "../src/reducer/reduce.ts";
import type { SdkMessage } from "../src/reducer/types.ts";
import { decodeEventMeta } from "../src/helper/events.ts";
import { runReducer } from "./golden.ts";

// The dropped `system` subtypes are not in the real captures (the stock adapter
// silently drops them), so these are synthetic SDK messages tested for
// SPEC conformance (the documented Tier-3/Tier-4 _meta.claudeCode.event shape),
// not stock parity.

function sys(subtype: string, extra: Record<string, unknown> = {}): SdkMessage {
  return { type: "system", subtype, uuid: "u", session_id: "s", ...extra } as SdkMessage;
}

function frame(out: { frames: Record<string, unknown>[] }, i = 0): Record<string, unknown> {
  return out.frames[i]!;
}

describe("system events — Tier 4 (gated chunk + _meta.claudeCode.event)", () => {
  it("mirror_error → a client-visible data-loss warning + structured event", () => {
    const out = reduce(createInitialState(), sys("mirror_error", { error: "disk full" }));
    expect(out.events ?? []).toEqual([]); // not routed as a Tier-3 notification
    expect(out.frames).toHaveLength(1);
    const f = frame(out);
    expect(f.sessionUpdate).toBe("agent_message_chunk");
    expect((f.content as { text: string }).text).toContain("mirror_error");
    const event = decodeEventMeta(f);
    expect(event?.kind).toBe("mirror_error");
    expect(event?.data).toEqual({ error: "disk full" });
  });

  it("notification → surfaces its message as a chunk + event", () => {
    const out = reduce(createInitialState(), sys("notification", { message: "Heads up" }));
    expect((frame(out).content as { text: string }).text).toBe("Heads up");
    expect(decodeEventMeta(frame(out))?.kind).toBe("notification");
  });

  it("notification text falls back gracefully (object message / no message)", () => {
    const nested = reduce(
      createInitialState(),
      sys("notification", { message: { message: "nested" } }),
    );
    expect((frame(nested).content as { text: string }).text).toBe("nested");
    const empty = reduce(createInitialState(), sys("notification"));
    expect((frame(empty).content as { text: string }).text).toBe("Notification");
  });

  it("rate_limit_event → warning chunk + event kind normalized to rate_limit", () => {
    const out = reduce(createInitialState(), sys("rate_limit_event", { retry_after: 30 }));
    expect((frame(out).content as { text: string }).text).toContain("Rate limit");
    expect(decodeEventMeta(frame(out))?.kind).toBe("rate_limit");
    expect(decodeEventMeta(frame(out))?.data).toEqual({ retry_after: 30 });
  });
});

describe("system events — Tier 3 (_claude/event notification; neutral NOT spammed)", () => {
  it("hook_started → an event only, with NO session/update frame", () => {
    const out = reduce(createInitialState(), sys("hook_started", { name: "PostToolUse" }));
    expect(out.frames).toEqual([]); // a neutral client sees nothing — no chat spam
    expect(out.events).toEqual([{ kind: "hook_started", data: { name: "PostToolUse" } }]);
  });

  it("api_retry / task_started / files_persisted / plugin_install are Tier-3 events", () => {
    for (const subtype of ["api_retry", "task_started", "files_persisted", "plugin_install"]) {
      const out = reduce(createInitialState(), sys(subtype, { x: 1 }));
      expect(out.frames).toEqual([]);
      expect(out.events).toEqual([{ kind: subtype, data: { x: 1 } }]);
    }
  });
});

describe("system events — none (no spurious events)", () => {
  it("status / session_state_changed / compact_boundary produce no events", () => {
    for (const subtype of ["status", "session_state_changed", "compact_boundary"]) {
      const out = reduce(createInitialState(), sys(subtype, { state: "idle" }));
      expect(out.events ?? []).toEqual([]);
      expect(out.frames).toEqual([]);
    }
  });

  it("the real golden fixtures surface ZERO events (no regression / no spurious surfacing)", () => {
    expect(runReducer("simple-turn").events).toEqual([]);
    expect(runReducer("tool-turn").events).toEqual([]);
  });

  it("parent-scoped (non-task) system events are not surfaced as their own frames", () => {
    // task_* events are surfaced (they are top-level, parent_tool_use_id === null);
    // other subtypes scoped to a subagent (parent_tool_use_id != null) are not — their
    // content reaches clients via the parent Task tool_call/result instead.
    const tier4 = reduce(createInitialState(), sys("mirror_error", { parent_tool_use_id: "tu_1" }));
    expect(tier4.frames).toEqual([]);
    expect(tier4.events ?? []).toEqual([]);
    const tier3 = reduce(createInitialState(), sys("hook_started", { parent_tool_use_id: "tu_1" }));
    expect(tier3.frames).toEqual([]);
    expect(tier3.events ?? []).toEqual([]);
  });
});
