import { describe, expect, it } from "bun:test";
import { createSessionManager, type AgentSdk } from "../src/session.ts";
import { resolveRewindUuid } from "../src/reducer/rewind.ts";
import type { SdkMessage } from "../src/reducer/types.ts";
import type { TurnConnection } from "../src/turn.ts";

// gap-8 fork-core contract tests. The session manager drives the Agent SDK via an
// INJECTED `AgentSdk`, so we assert the by-message fork wiring deterministically
// (no live model, no stock oracle — same approach as the web-fetch/subagent
// enhancements). A fake `query` yields a minimal SDK stream so the reducer
// populates the session's messageId→uuid map across a prompt.

function noopConnection(): TurnConnection {
  return {
    async sessionUpdate() {},
    async requestPermission() {
      return { outcome: { outcome: "selected", optionId: "allow" } } as never;
    },
    async notify() {},
  };
}

/** A connection that records the `session/update` frames it receives (for replay tests). */
function recordingConnection(): {
  connection: TurnConnection;
  frames: Array<Record<string, unknown>>;
} {
  const frames: Array<Record<string, unknown>> = [];
  const connection: TurnConnection = {
    async sessionUpdate(params) {
      frames.push((params as { update: Record<string, unknown> }).update);
    },
    async requestPermission() {
      return { outcome: { outcome: "selected", optionId: "allow" } } as never;
    },
    async notify() {},
  };
  return { connection, frames };
}

/** A minimal SDK stream for one prompt: system:init (carries the session id) + one
 *  assistant message (id `msg_1`, uuid `uuid_1`) + a result. */
function fakeStream(sessionId: string): SdkMessage[] {
  return [
    { type: "system", subtype: "init", session_id: sessionId, model: "claude-opus-4-8[1m]", uuid: "u0" },
    {
      type: "assistant",
      parent_tool_use_id: null,
      uuid: "uuid_1",
      message: { id: "msg_1", role: "assistant", model: "claude-opus-4-8[1m]", content: [{ type: "text", text: "hi" }] },
    },
    { type: "result", subtype: "success", uuid: "u2", usage: {}, total_cost_usd: 0, stop_reason: "end_turn" },
  ] as unknown as SdkMessage[];
}

function fakeSdk(overrides: Partial<AgentSdk> = {}): {
  sdk: AgentSdk;
  forkCalls: Array<{ sessionId: string; options: Record<string, unknown> }>;
  getMessagesCalls: string[];
  queryCalls: Array<Record<string, unknown>>;
} {
  const forkCalls: Array<{ sessionId: string; options: Record<string, unknown> }> = [];
  const getMessagesCalls: string[] = [];
  const queryCalls: Array<Record<string, unknown>> = [];
  const sdk: AgentSdk = {
    query: ((args: { options?: Record<string, unknown> }) => {
      const opts = args.options ?? {};
      queryCalls.push(opts);
      const sid = (opts.sessionId as string) ?? (opts.resume as string) ?? "sess_unknown";
      const messages = fakeStream(sid);
      return (async function* () {
        for (const m of messages) yield m;
      })();
    }) as unknown as AgentSdk["query"],
    forkSession: (async (sessionId: string, options: Record<string, unknown>) => {
      forkCalls.push({ sessionId, options: options ?? {} });
      return { sessionId: "forked_1" };
    }) as unknown as AgentSdk["forkSession"],
    getSessionMessages: (async (sessionId: string) => {
      getMessagesCalls.push(sessionId);
      return [];
    }) as unknown as AgentSdk["getSessionMessages"],
    ...overrides,
  };
  return { sdk, forkCalls, getMessagesCalls, queryCalls };
}

describe("resolveRewindUuid", () => {
  it("returns the uuid for a known messageId, undefined otherwise", () => {
    const map = new Map([["msg_1", "uuid_1"]]);
    expect(resolveRewindUuid(map, "msg_1")).toBe("uuid_1");
    expect(resolveRewindUuid(map, "msg_unknown")).toBeUndefined();
  });
});

describe("session manager — gap-8 fork core", () => {
  it("whole-session fork: forkSession with NO upToMessageId; returns the new id", async () => {
    const { sdk, forkCalls } = fakeSdk();
    const mgr = createSessionManager(noopConnection(), sdk);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    const res = await mgr.unstable_forkSession({ sessionId, cwd: "/tmp" } as never);
    expect(res.sessionId).toBe("forked_1");
    expect(forkCalls).toHaveLength(1);
    expect(forkCalls[0]!.sessionId).toBe(sessionId); // unified id (R1)
    expect(forkCalls[0]!.options.upToMessageId).toBeUndefined();
  });

  it("by-message fork: resolves the cited messageId (accumulated across the prompt) to upToMessageId", async () => {
    const { sdk, forkCalls } = fakeSdk();
    const mgr = createSessionManager(noopConnection(), sdk);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    // The prompt drives the fake stream → the reducer records msg_1 → uuid_1 on the
    // persistent session map.
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    const res = await mgr.unstable_forkSession({
      sessionId,
      cwd: "/tmp",
      _meta: { claudeCode: { rewind: { messageId: "msg_1" } } },
    } as never);
    expect(res.sessionId).toBe("forked_1");
    expect(forkCalls[0]!.options.upToMessageId).toBe("uuid_1"); // by-message slice
  });

  it("by-message fork with an unknown id: backfills from getSessionMessages, then resourceNotFound", async () => {
    const { sdk, getMessagesCalls } = fakeSdk(); // getSessionMessages returns []
    const mgr = createSessionManager(noopConnection(), sdk);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    await expect(
      mgr.unstable_forkSession({
        sessionId,
        cwd: "/tmp",
        _meta: { claudeCode: { rewind: { messageId: "msg_does_not_exist" } } },
      } as never),
    ).rejects.toThrow();
    expect(getMessagesCalls).toContain(sessionId); // backfill was attempted
  });

  it("rejects rewindFiles (deferred to Phase 4)", async () => {
    const { sdk } = fakeSdk();
    const mgr = createSessionManager(noopConnection(), sdk);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    await expect(
      mgr.unstable_forkSession({
        sessionId,
        cwd: "/tmp",
        _meta: { claudeCode: { rewind: { messageId: "msg_1", rewindFiles: true } } },
      } as never),
    ).rejects.toThrow(/rewindFiles/i);
  });

  it("forking a never-prompted session is resourceNotFound (no SDK transcript)", async () => {
    const { sdk } = fakeSdk();
    const mgr = createSessionManager(noopConnection(), sdk);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await expect(mgr.unstable_forkSession({ sessionId, cwd: "/tmp" } as never)).rejects.toThrow();
  });

  it("in-place rewind: session/resume + rewind arms resumeSessionAt on the next prompt (one-shot)", async () => {
    const { sdk, queryCalls } = fakeSdk();
    const mgr = createSessionManager(noopConnection(), sdk);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    // Prompt populates the map (msg_1 -> uuid_1) and sets sdkSessionId.
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    // session/resume + rewind arms the truncation point.
    await mgr.resumeSession({
      sessionId,
      cwd: "/tmp",
      _meta: { claudeCode: { rewind: { messageId: "msg_1" } } },
    } as never);
    // The NEXT prompt carries options.resumeSessionAt = the resolved uuid.
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "again" }] } as never);
    expect(queryCalls[queryCalls.length - 1]!.resumeSessionAt).toBe("uuid_1");
    // One-shot: a subsequent prompt does NOT carry resumeSessionAt.
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "third" }] } as never);
    expect(queryCalls[queryCalls.length - 1]!.resumeSessionAt).toBeUndefined();
  });

  it("resumeSession adopts an external (cross-process) id so the next prompt resumes it", async () => {
    const { sdk } = fakeSdk();
    const mgr = createSessionManager(noopConnection(), sdk);
    // No newSession — simulate a fresh process reconnecting by the persisted id.
    const res = await mgr.resumeSession({ sessionId: "prior-id", cwd: "/tmp" } as never);
    expect(res).toEqual({});
    // The adopted session is usable: a prompt + fork round-trips.
    await mgr.prompt({ sessionId: "prior-id", prompt: [{ type: "text", text: "hi" }] } as never);
    const fork = await mgr.unstable_forkSession({ sessionId: "prior-id", cwd: "/tmp" } as never);
    expect(fork.sessionId).toBe("forked_1");
  });

  it("prompt on an unknown session is resourceNotFound", async () => {
    const { sdk } = fakeSdk();
    const mgr = createSessionManager(noopConnection(), sdk);
    await expect(
      mgr.prompt({ sessionId: "nope", prompt: [{ type: "text", text: "hi" }] } as never),
    ).rejects.toThrow();
  });

  it("loadSession replays history: a user_message_chunk for past prompts + assistant frames", async () => {
    const history = [
      { type: "user", uuid: "u1", message: { role: "user", content: [{ type: "text", text: "hello" }] } },
      {
        type: "assistant",
        uuid: "uuid_a",
        message: { id: "msg_a", role: "assistant", model: "m", content: [{ type: "text", text: "hi there" }] },
      },
    ];
    const { connection, frames } = recordingConnection();
    const { sdk } = fakeSdk({
      getSessionMessages: (async () => history) as unknown as AgentSdk["getSessionMessages"],
    });
    const mgr = createSessionManager(connection, sdk);
    const res = await mgr.loadSession({ sessionId: "sess-x", cwd: "/tmp" } as never);
    expect(res).toEqual({});
    const kinds = frames.map((f) => f.sessionUpdate);
    // The MUST-FIX: a past USER prompt is surfaced as a user_message_chunk (the reducer
    // never emits these on the live path).
    expect(kinds).toContain("user_message_chunk");
    expect(kinds).toContain("agent_message_chunk");
    expect(
      (frames.find((f) => f.sessionUpdate === "user_message_chunk")!.content as { text: string }).text,
    ).toBe("hello");
    expect(
      (frames.find((f) => f.sessionUpdate === "agent_message_chunk")!.content as { text: string }).text,
    ).toBe("hi there");
  });

  it("loadSession backfills the map so a later fork-by-message resolves a replayed id", async () => {
    const history = [
      {
        type: "assistant",
        uuid: "uuid_a",
        message: { id: "msg_a", role: "assistant", model: "m", content: [{ type: "text", text: "x" }] },
      },
    ];
    const { connection } = recordingConnection();
    // Return history ONLY on the first (replay) call → the fork can resolve msg_a
    // ONLY if replaySessionHistory populated the session map (not via the fork's own
    // backfill, which would see []). This isolates "replay backfilled the map".
    let getCalls = 0;
    const { sdk, forkCalls } = fakeSdk({
      getSessionMessages: (async () =>
        getCalls++ === 0 ? history : []) as unknown as AgentSdk["getSessionMessages"],
    });
    const mgr = createSessionManager(connection, sdk);
    await mgr.loadSession({ sessionId: "sess-x", cwd: "/tmp" } as never);
    await mgr.unstable_forkSession({
      sessionId: "sess-x",
      cwd: "/tmp",
      _meta: { claudeCode: { rewind: { messageId: "msg_a" } } },
    } as never);
    expect(forkCalls[0]!.options.upToMessageId).toBe("uuid_a"); // resolved from the replayed history
  });

  it("R4: rejects an overlapping fork while a prompt is in flight, then succeeds after it settles", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { sdk, forkCalls } = fakeSdk({
      // A gated query: the prompt stays in flight (busy) until we release the gate.
      query: ((args: { options?: { sessionId?: string; resume?: string } }) => {
        const sid = args.options?.sessionId ?? args.options?.resume ?? "s";
        return (async function* () {
          await gate;
          for (const m of fakeStream(sid)) yield m;
        })();
      }) as unknown as AgentSdk["query"],
    });
    const mgr = createSessionManager(noopConnection(), sdk);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);

    const inflight = mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    // busy is set synchronously before the first await, so the overlapping fork rejects.
    await expect(mgr.unstable_forkSession({ sessionId, cwd: "/tmp" } as never)).rejects.toThrow(
      /busy/i,
    );
    expect(forkCalls).toHaveLength(0); // the rejected fork never reached the SDK

    release();
    await inflight; // prompt settles → busy cleared
    const res = await mgr.unstable_forkSession({ sessionId, cwd: "/tmp" } as never);
    expect(res.sessionId).toBe("forked_1");
    expect(forkCalls).toHaveLength(1);
  });
});
