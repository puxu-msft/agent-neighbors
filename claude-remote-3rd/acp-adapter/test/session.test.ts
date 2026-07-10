import { describe, expect, it } from "bun:test";
import {
  createSessionManager,
  createSessionManagerWithDriver,
  type AgentSdk,
} from "../src/session.ts";
import { ServerRegistry, type SessionRegistry } from "../src/server/registry.ts";
import { resolveRewindUuid } from "../src/reducer/rewind.ts";
import { decodeSteered } from "../src/helper/steered.ts";
import { Pushable } from "../src/pushable.ts";
import type { SdkMessage } from "../src/reducer/types.ts";
import type { TurnConnection } from "../src/turn.ts";

// gap-8 fork-core contract tests, rewritten for the LONG-LIVED local query model
// (Phase C cutover). The session manager now drives one long-lived `sdk.query({
// prompt: <streaming input> })` per session via the injected `AgentSdk`; the fake
// query drains the pushed input, echoes each user message (so the consumer correlates
// the turn), and yields a minimal assistant + result so the reducer records
// msg_1 → uuid_1 on the persistent session map. We assert the fork/resume/rewind
// wiring deterministically (no live model, no stock oracle).

const tick = () => new Promise((r) => setTimeout(r, 0));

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

// ---- long-lived-query fake SDK ------------------------------------------------

function initMsg(sid: string): SdkMessage {
  return {
    type: "system",
    subtype: "init",
    session_id: sid,
    model: "claude-opus-4-8[1m]",
    uuid: "u0",
  } as unknown as SdkMessage;
}
function echoMsg(uuid: string): SdkMessage {
  return {
    type: "user",
    message: { role: "user", content: "hi" },
    parent_tool_use_id: null,
    uuid,
    isReplay: true,
  } as unknown as SdkMessage;
}
function assistantMsg(): SdkMessage {
  return {
    type: "assistant",
    parent_tool_use_id: null,
    uuid: "uuid_1",
    message: {
      id: "msg_1",
      role: "assistant",
      model: "claude-opus-4-8[1m]",
      content: [{ type: "text", text: "hi" }],
    },
  } as unknown as SdkMessage;
}
function resultMsg(): SdkMessage {
  return {
    type: "result",
    subtype: "success",
    uuid: "u2",
    usage: {},
    total_cost_usd: 0,
    stop_reason: "end_turn",
  } as unknown as SdkMessage;
}

/**
 * A long-lived-query fake SDK. `query({ prompt, options })` records the options,
 * drains the streaming input, and for each pushed user message emits the echo (so
 * the consumer activates the turn) + an assistant (msg_1 → uuid_1) + a terminal
 * result. `gate` (optional) holds each turn's response so a test can keep it in
 * flight (R4 / busy). `queryCalls` records every createQuery's options (so recreation
 * / in-place-rewind is inspectable).
 */
function fakeSdk(
  overrides: Partial<AgentSdk> & {
    gate?: Promise<void>;
    models?: Array<{ value: string; displayName: string; description: string }>;
  } = {},
): {
  sdk: AgentSdk;
  forkCalls: Array<{ sessionId: string; options: Record<string, unknown> }>;
  getMessagesCalls: string[];
  queryCalls: Array<Record<string, unknown>>;
} {
  const forkCalls: Array<{ sessionId: string; options: Record<string, unknown> }> = [];
  const getMessagesCalls: string[] = [];
  const queryCalls: Array<Record<string, unknown>> = [];
  const { gate, models, ...sdkOverrides } = overrides;
  const sdk: AgentSdk = {
    query: ((args: {
      prompt: AsyncIterable<{ uuid?: string }>;
      options?: Record<string, unknown>;
    }) => {
      const options = args.options ?? {};
      queryCalls.push(options);
      const sid = (options.sessionId as string) ?? (options.resume as string) ?? "sess_unknown";
      const out = new Pushable<SdkMessage>();
      out.push(initMsg(sid));
      const iter = out[Symbol.asyncIterator]();
      // Drain the pushed input; auto-respond to each user message.
      void (async () => {
        for await (const um of args.prompt) {
          if (gate) {
            await gate;
          }
          out.push(echoMsg(um.uuid ?? "u?"));
          out.push(assistantMsg());
          out.push(resultMsg());
        }
      })();
      return {
        next: () => iter.next(),
        async interrupt() {},
        async setModel() {},
        close() {
          out.end();
        },
        async initializationResult() {
          return { models: models ?? [] };
        },
      };
    }) as unknown as AgentSdk["query"],
    forkSession: (async (sessionId: string, options: Record<string, unknown>) => {
      forkCalls.push({ sessionId, options: options ?? {} });
      return { sessionId: "forked_1" };
    }) as unknown as AgentSdk["forkSession"],
    getSessionMessages: (async (sessionId: string) => {
      getMessagesCalls.push(sessionId);
      return [];
    }) as unknown as AgentSdk["getSessionMessages"],
    ...sdkOverrides,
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

describe("session manager — cross-connection registry (server mode, Amendment B)", () => {
  const prompt = (mgr: ReturnType<typeof createSessionManager>, sessionId: string) =>
    mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);

  it("rejects a second connection resuming a sessionId owned by the first", async () => {
    const registry = new ServerRegistry({ maxSessions: 10 });
    const mgrA = createSessionManager(noopConnection(), fakeSdk().sdk, { registry, connId: "A" });
    const mgrB = createSessionManager(noopConnection(), fakeSdk().sdk, { registry, connId: "B" });
    const { sessionId } = mgrA.newSession({ cwd: "/tmp" } as never);
    await expect(mgrB.resumeSession({ sessionId, cwd: "/tmp" } as never)).rejects.toThrow(
      /in use on another connection/,
    );
  });

  it("releases ownership on dispose so another connection can adopt the id", async () => {
    const registry = new ServerRegistry({ maxSessions: 10 });
    const mgrA = createSessionManager(noopConnection(), fakeSdk().sdk, { registry, connId: "A" });
    const mgrB = createSessionManager(noopConnection(), fakeSdk().sdk, { registry, connId: "B" });
    const { sessionId } = mgrA.newSession({ cwd: "/tmp" } as never);
    await mgrA.dispose();
    // Now B may take over the (persisted) session id — reconnect handoff.
    await expect(mgrB.resumeSession({ sessionId, cwd: "/tmp" } as never)).resolves.toEqual({});
  });

  it("evicts an idle spawned session when a new spawn hits the ceiling", async () => {
    const registry = new ServerRegistry({ maxSessions: 1 });
    const mgr = createSessionManager(noopConnection(), fakeSdk().sdk, { registry, connId: "A" });
    const s1 = mgr.newSession({ cwd: "/tmp" } as never).sessionId;
    await prompt(mgr, s1); // spawns s1, then it goes idle (markActive false in finally)
    const s2 = mgr.newSession({ cwd: "/tmp" } as never).sessionId;
    await prompt(mgr, s2); // capacity 1, s1 idle → s1 is evicted, s2 spawns
    // s1 was torn down by the eviction → it is gone from the manager.
    await expect(prompt(mgr, s1)).rejects.toThrow();
  });

  it("refuses a new spawn at capacity while the only session is mid-turn (never evicts active)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const registry = new ServerRegistry({ maxSessions: 1 });
    const mgr = createSessionManager(noopConnection(), fakeSdk({ gate }).sdk, {
      registry,
      connId: "A",
    });
    const s1 = mgr.newSession({ cwd: "/tmp" } as never).sessionId;
    const p1 = prompt(mgr, s1); // held in flight by the gate → s1 is active
    await tick();
    const s2 = mgr.newSession({ cwd: "/tmp" } as never).sessionId;
    await expect(prompt(mgr, s2)).rejects.toThrow(/at session capacity/);
    release();
    await p1;
  });

  it("prompt marks the session ACTIVE before admitting its spawn (ordering guards the TOCTOU)", async () => {
    // The session.ts markActive-BEFORE-admitSpawn ordering is the essential protection
    // (a session admitted-but-not-yet-active could be evicted by a concurrent admit).
    // Assert the order directly via a recording fake registry — deterministic, no race.
    const calls: string[] = [];
    const recordingRegistry: SessionRegistry = {
      claim: () => "ok",
      release: () => {},
      markActive: (_id, active) => {
        if (active) calls.push("markActive");
      },
      admitSpawn: async () => {
        calls.push("admitSpawn");
        return "ok";
      },
      releaseSpawn: () => {},
    };
    const mgr = createSessionManager(noopConnection(), fakeSdk().sdk, {
      registry: recordingRegistry,
      connId: "A",
    });
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await prompt(mgr, sessionId);
    expect(calls).toEqual(["markActive", "admitSpawn"]);
  });
});

describe("session manager — per-session env isolation (server mode, Amendment A)", () => {
  it("threads hooks.envForSession into the local query's options.env", async () => {
    const { sdk, queryCalls } = fakeSdk();
    const seen: string[] = [];
    const mgr = createSessionManager(noopConnection(), sdk, {
      envForSession: (sessionId) => {
        seen.push(sessionId);
        return {
          CLAUDE_CONFIG_DIR: `/tmp/cfg/${sessionId}`,
          CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: `ns-${sessionId}`,
        };
      },
    });
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    expect(seen).toEqual([sessionId]); // computed once per session (lazy, D6)
    const env = queryCalls[0]!.env as Record<string, string>;
    expect(env.CLAUDE_CONFIG_DIR).toBe(`/tmp/cfg/${sessionId}`);
    expect(env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE).toBe(`ns-${sessionId}`);
  });

  it("omits options.env entirely when no hooks are supplied (stdio parity)", async () => {
    const { sdk, queryCalls } = fakeSdk();
    const mgr = createSessionManager(noopConnection(), sdk); // no hooks
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    expect("env" in queryCalls[0]!).toBe(false);
  });
});

describe("session manager — gap-8 fork core (long-lived)", () => {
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

  it("in-place rewind: session/resume + rewind RECREATES the next query at the truncation point (one-shot)", async () => {
    const { sdk, queryCalls } = fakeSdk();
    const mgr = createSessionManager(noopConnection(), sdk);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    // Prompt 1 CREATEs the long-lived query (options.sessionId) and populates the map.
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0]!.sessionId).toBe(sessionId);
    expect(queryCalls[0]!.resumeSessionAt).toBeUndefined();
    // session/resume + rewind arms the truncation point.
    await mgr.resumeSession({
      sessionId,
      cwd: "/tmp",
      _meta: { claudeCode: { rewind: { messageId: "msg_1" } } },
    } as never);
    // Prompt 2 RECREATES the query at the rewind point: a SECOND createQuery that
    // RESUMEs (not create) and carries options.resumeSessionAt = the resolved uuid.
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "again" }] } as never);
    expect(queryCalls).toHaveLength(2);
    expect(queryCalls[1]!.resume).toBe(sessionId); // resumes the unified id
    expect(queryCalls[1]!.sessionId).toBeUndefined();
    expect(queryCalls[1]!.resumeSessionAt).toBe("uuid_1");
    // One-shot: a subsequent prompt reuses the live query (NO new createQuery, no rewind).
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "third" }] } as never);
    expect(queryCalls).toHaveLength(2);
  });

  it("resumeSession adopts an external (cross-process) id so the next prompt resumes it", async () => {
    const { sdk, queryCalls } = fakeSdk();
    const mgr = createSessionManager(noopConnection(), sdk);
    // No newSession — simulate a fresh process reconnecting by the persisted id.
    const res = await mgr.resumeSession({ sessionId: "prior-id", cwd: "/tmp" } as never);
    expect(res).toEqual({});
    // The adopted session is usable: a prompt RESUMEs (not creates) the prior id.
    await mgr.prompt({ sessionId: "prior-id", prompt: [{ type: "text", text: "hi" }] } as never);
    expect(queryCalls[0]!.resume).toBe("prior-id"); // HIGH-1: adopted → resume on first prompt
    expect(queryCalls[0]!.sessionId).toBeUndefined();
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
      {
        type: "user",
        uuid: "u1",
        message: { role: "user", content: [{ type: "text", text: "hello" }] },
      },
      {
        type: "assistant",
        uuid: "uuid_a",
        message: {
          id: "msg_a",
          role: "assistant",
          model: "m",
          content: [{ type: "text", text: "hi there" }],
        },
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
      (frames.find((f) => f.sessionUpdate === "user_message_chunk")!.content as { text: string })
        .text,
    ).toBe("hello");
    expect(
      (frames.find((f) => f.sessionUpdate === "agent_message_chunk")!.content as { text: string })
        .text,
    ).toBe("hi there");
  });

  it("loadSession backfills the map so a later fork-by-message resolves a replayed id", async () => {
    const history = [
      {
        type: "assistant",
        uuid: "uuid_a",
        message: {
          id: "msg_a",
          role: "assistant",
          model: "m",
          content: [{ type: "text", text: "x" }],
        },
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
    // A gated query: the prompt's turn stays unsettled (busy) until we release the gate.
    const { sdk, forkCalls } = fakeSdk({ gate });
    const mgr = createSessionManager(noopConnection(), sdk);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);

    const inflight = mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    // busy is set synchronously at prompt entry, so the overlapping fork rejects.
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

  it("dispose() tears down live sessions", async () => {
    const { sdk } = fakeSdk();
    const mgr = createSessionManager(noopConnection(), sdk);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    await mgr.dispose();
    // After dispose the session is gone → a follow-up prompt is resourceNotFound.
    await expect(
      mgr.prompt({ sessionId, prompt: [{ type: "text", text: "again" }] } as never),
    ).rejects.toThrow();
  });
});

// ---- Phase E T3: setModel config-option surface (advertise + set + capability gate) ----

describe("session manager — setModel config option (Phase E T3)", () => {
  const M1 = { value: "m1", displayName: "Model One", description: "" };
  const M2 = { value: "m2", displayName: "Model Two", description: "" };

  it("advertises the model config option after the first query initializes (opted-in client)", async () => {
    const { sdk } = fakeSdk({ models: [M1, M2] });
    const { connection, frames } = recordingConnection();
    const mgr = createSessionManager(connection, sdk);
    mgr.noteClientCapabilities({ session: { configOptions: {} } } as never);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    await tick();
    const cfg = frames.find((f) => f.sessionUpdate === "config_option_update") as
      | {
          configOptions: Array<{
            id: string;
            type: string;
            currentValue: string;
            options: unknown;
          }>;
        }
      | undefined;
    expect(cfg).toBeDefined();
    expect(cfg!.configOptions[0]!.id).toBe("model");
    expect(cfg!.configOptions[0]!.type).toBe("select");
    // currentValue defaults to the first model when the client has not set one.
    expect(cfg!.configOptions[0]!.currentValue).toBe("m1");
  });

  it("a neutral client (no configOptions capability) does NOT receive config_option_update", async () => {
    const { sdk } = fakeSdk({ models: [M1] });
    const { connection, frames } = recordingConnection();
    const mgr = createSessionManager(connection, sdk);
    // no noteClientCapabilities → flag stays false
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    await tick();
    expect(frames.find((f) => f.sessionUpdate === "config_option_update")).toBeUndefined();
  });

  it("setSessionConfigOption('model', v) round-trips + echoes the new currentValue", async () => {
    const { sdk } = fakeSdk({ models: [M1, M2] });
    const mgr = createSessionManager(noopConnection(), sdk);
    mgr.noteClientCapabilities({ session: { configOptions: {} } } as never);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    const res = await mgr.setSessionConfigOption({
      sessionId,
      configId: "model",
      value: "m2",
    } as never);
    expect(res.configOptions[0]!.id).toBe("model");
    expect(res.configOptions[0]!.currentValue).toBe("m2");
  });

  it("setSessionConfigOption before the first prompt holds the value (seeded at first create)", async () => {
    const { sdk, queryCalls } = fakeSdk({ models: [M1, M2] });
    const mgr = createSessionManager(noopConnection(), sdk);
    mgr.noteClientCapabilities({ session: { configOptions: {} } } as never);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    // No prompt yet → runtime not spawned. Setting the model must not NPE; it is held.
    const res = await mgr.setSessionConfigOption({
      sessionId,
      configId: "model",
      value: "m2",
    } as never);
    expect(res.configOptions[0]!.currentValue).toBe("m2");
    // The first prompt then creates the query with options.model === "m2".
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    expect(queryCalls[0]!.model).toBe("m2");
  });

  it("rejects an unknown configId", async () => {
    const { sdk } = fakeSdk({ models: [M1] });
    const mgr = createSessionManager(noopConnection(), sdk);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    await expect(
      mgr.setSessionConfigOption({ sessionId, configId: "bogus", value: "x" } as never),
    ).rejects.toThrow();
  });

  it("advertises for an ADOPTED (resumed) session too — not just brand-new (regression: isFirstSpawn tied to firstCreate)", async () => {
    // An adopted session's first spawn resumes (firstCreate=false). Advertisement must
    // NOT be gated on firstCreate, or a reconnected client never gets the model selector.
    const { sdk } = fakeSdk({ models: [M1, M2] });
    const { connection, frames } = recordingConnection();
    const mgr = createSessionManager(connection, sdk);
    mgr.noteClientCapabilities({ session: { configOptions: {} } } as never);
    await mgr.resumeSession({ sessionId: "adopted-sess", cwd: "/tmp" } as never);
    await mgr.prompt({
      sessionId: "adopted-sess",
      prompt: [{ type: "text", text: "hi" }],
    } as never);
    await tick();
    const cfg = frames.find((f) => f.sessionUpdate === "config_option_update");
    expect(cfg).toBeDefined();
  });

  it("does NOT re-advertise on an in-place-rewind recreation (dedup: one config_option_update)", async () => {
    const { sdk } = fakeSdk({ models: [M1, M2] });
    const { connection, frames } = recordingConnection();
    const mgr = createSessionManager(connection, sdk);
    mgr.noteClientCapabilities({ session: { configOptions: {} } } as never);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    // Turn 1 → advertise once.
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "one" }] } as never);
    // Turn 2 with an in-place rewind → recreates the query (2nd spawn) but must NOT re-advertise.
    await mgr.resumeSession({
      sessionId,
      cwd: "/tmp",
      _meta: { claudeCode: { rewind: { messageId: "msg_1" } } },
    } as never);
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "two" }] } as never);
    await tick();
    const ads = frames.filter((f) => f.sessionUpdate === "config_option_update");
    expect(ads).toHaveLength(1);
  });
});

// ---- Phase E T4: RC-1 gate split (prompt vs control vs setModel) + RC-2 markActive span ----

describe("session manager — gate split (Phase E T4)", () => {
  /** A recording registry that lets a test drive admitSpawn (hang it to open the
   *  prompt-pending race window) and observe markActive calls (RC-2 span). */
  function recordingRegistry(admitGate?: Promise<void>): {
    registry: SessionRegistry;
    markActive: Array<boolean>;
  } {
    const markActive: Array<boolean> = [];
    const registry: SessionRegistry = {
      claim: () => "ok",
      release: () => {},
      markActive: (_id, active) => {
        markActive.push(active);
      },
      admitSpawn: async () => {
        if (admitGate) {
          await admitGate;
        }
        return "ok";
      },
      releaseSpawn: () => {},
    };
    return { registry, markActive };
  }

  it("RC-1 race: a control op (fork) arriving while a prompt is mid-admitSpawn STILL rejects busy", async () => {
    // The prompt is parked inside `await registry.admitSpawn` — its turn is NOT yet
    // pushed, so `runtime.isBusy()` is still false. Only the synchronous `promptPending`
    // guard blocks the concurrent fork. If the gate relied on isBusy() alone, the fork
    // would slip through (the RC-1 B-axis race).
    let releaseAdmit!: () => void;
    const admitGate = new Promise<void>((r) => (releaseAdmit = r));
    const { registry } = recordingRegistry(admitGate);
    const { sdk } = fakeSdk();
    const mgr = createSessionManager(noopConnection(), sdk, { registry, connId: "A" });
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    const inflight = mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    await tick(); // let the prompt reach the admitSpawn await
    await expect(mgr.unstable_forkSession({ sessionId, cwd: "/tmp" } as never)).rejects.toThrow(
      /busy/i,
    );
    releaseAdmit();
    await inflight;
  });

  it("a rewind-armed prompt is a CONTROL op: a concurrent plain prompt rejects busy (RC-4 exclusivity)", async () => {
    // A re-armable gate: turn 1 runs ungated (to build the msg_1 map for the rewind),
    // then the rewind-prompt is held in flight so we can fire a concurrent plain prompt.
    const gateBox: { resolve: (() => void) | null } = { resolve: null };
    let armed = false;
    const nextGate = (): Promise<void> => {
      if (!armed) return Promise.resolve();
      return new Promise<void>((r) => {
        gateBox.resolve = r;
      });
    };
    const { sdk } = fakeSdk({ gate: { then: (cb: () => void) => nextGate().then(cb) } as never });
    const mgr = createSessionManager(noopConnection(), sdk);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "one" }] } as never); // builds msg_1
    await mgr.resumeSession({
      sessionId,
      cwd: "/tmp",
      _meta: { claudeCode: { rewind: { messageId: "msg_1" } } },
    } as never); // arms resumeAt → next prompt is classified "control"
    armed = true; // gate the rewind-prompt's turn so it stays in flight
    const rewindInflight = mgr.prompt({
      sessionId,
      prompt: [{ type: "text", text: "two" }],
    } as never);
    await tick();
    // A concurrent PLAIN prompt must reject busy (the rewind-prompt is an exclusive
    // control op — a plain 2nd prompt cannot steer onto a recreating query, RC-4).
    await expect(
      mgr.prompt({ sessionId, prompt: [{ type: "text", text: "three" }] } as never),
    ).rejects.toThrow(/busy/i);
    gateBox.resolve?.();
    await rewindInflight;
  });

  it("B3: setModel is NOT rejected while a turn is in flight (mid-turn model switch)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { sdk } = fakeSdk({ gate });
    const mgr = createSessionManager(noopConnection(), sdk);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    const inflight = mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    await tick(); // turn is in flight (gated, unsettled)
    // setModel must NOT reject busy (B3) — it uses its own configBusy gate, not the turn.
    const res = await mgr.setSessionConfigOption({
      sessionId,
      configId: "model",
      value: "m9",
    } as never);
    expect(res.configOptions[0]!.currentValue).toBe("m9");
    release();
    await inflight;
  });

  it("configBusy (setModel) is orthogonal: it never blocks a control op", async () => {
    const { sdk } = fakeSdk();
    const mgr = createSessionManager(noopConnection(), sdk);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await mgr.setSessionConfigOption({ sessionId, configId: "model", value: "m1" } as never);
    // A fork on a never-prompted session throws resourceNotFound (no transcript), NOT
    // busy — proving the setModel op did not leave a lingering gate that blocks control.
    await expect(mgr.unstable_forkSession({ sessionId, cwd: "/tmp" } as never)).rejects.toThrow(
      /not found|resource/i,
    );
  });

  it("NEW-B: a busy-rejected rewind-armed prompt KEEPS resumeAt armed (no silent loss on retry)", async () => {
    // Hold a rewind-prompt in flight (control), fire a concurrent plain prompt that is
    // busy-rejected — the rejected prompt must not have consumed the armed truncation
    // point (peek-not-clear). We observe this indirectly: after the rewind-prompt
    // completes, the recreation happened exactly once (the rejected prompt did not run).
    const gateBox: { resolve: (() => void) | null } = { resolve: null };
    let armed = false;
    const nextGate = (): Promise<void> => {
      if (!armed) return Promise.resolve();
      return new Promise<void>((r) => {
        gateBox.resolve = r;
      });
    };
    const { sdk, queryCalls } = fakeSdk({
      gate: { then: (cb: () => void) => nextGate().then(cb) } as never,
    });
    const mgr = createSessionManager(noopConnection(), sdk);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "one" }] } as never); // builds msg_1 (1 query)
    await mgr.resumeSession({
      sessionId,
      cwd: "/tmp",
      _meta: { claudeCode: { rewind: { messageId: "msg_1" } } },
    } as never);
    armed = true;
    const rewindInflight = mgr.prompt({
      sessionId,
      prompt: [{ type: "text", text: "two" }],
    } as never);
    await tick();
    // The concurrent plain prompt is busy-rejected; because resumeAt was only PEEKed
    // (not cleared) it did not consume the armed rewind, and it never ran a turn.
    await expect(
      mgr.prompt({ sessionId, prompt: [{ type: "text", text: "three" }] } as never),
    ).rejects.toThrow(/busy/i);
    gateBox.resolve?.();
    await rewindInflight;
    // Exactly 2 createQuery: the initial + the ONE recreation for the rewind-prompt.
    // A 3rd would mean the rejected prompt (or a lost/rearmed resumeAt) spawned again.
    expect(queryCalls).toHaveLength(2);
  });

  it("MA (per-turn) backend: a 2nd concurrent prompt STILL rejects busy (no steer), fork too", async () => {
    // MA has no runtime → serialization rests on `promptPending` alone. A gated MA turn
    // holds promptPending; a concurrent prompt/fork must reject busy (per-turn is serial).
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const driver = {
      runTurn: (): AsyncIterable<SdkMessage> => ({
        async *[Symbol.asyncIterator]() {
          await gate; // hold the turn in flight
          yield {
            type: "result",
            subtype: "success",
            uuid: "u",
            usage: {},
            stop_reason: "end_turn",
          } as unknown as SdkMessage;
        },
      }),
      forkSession: async () => ({ sessionId: "f" }),
      getSessionMessages: async () => [],
    };
    const mgr = createSessionManagerWithDriver(noopConnection(), driver);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    const inflight = mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    await tick();
    await expect(
      mgr.prompt({ sessionId, prompt: [{ type: "text", text: "two" }] } as never),
    ).rejects.toThrow(/busy/i);
    await expect(mgr.unstable_forkSession({ sessionId, cwd: "/tmp" } as never)).rejects.toThrow(
      /busy/i,
    );
    release();
    await inflight;
  });
});

// ---- Phase E T7: steer cutover — manager-level end-to-end steer + RC-2 markActive span ----

/** A steer-capable fake SDK: exposes the live `out` Pushable + the pushed uuids so a
 *  test can script echo/result ordering across two concurrent prompts (a manager-level
 *  steer). Unlike the auto-responding fakeSdk, this one is fully test-driven. */
function steerFakeSdk(): {
  sdk: AgentSdk;
  out: Pushable<SdkMessage>;
  inputs: string[];
  waitInput: (n: number) => Promise<void>;
} {
  const out = new Pushable<SdkMessage>();
  const inputs: string[] = [];
  const waitInput = (n: number): Promise<void> =>
    new Promise((r) => {
      const poll = () => {
        if (inputs.length >= n) r();
        else setTimeout(poll, 5);
      };
      poll();
    });
  const sdk: AgentSdk = {
    query: ((args: {
      prompt: AsyncIterable<{ uuid?: string }>;
      options?: Record<string, unknown>;
    }) => {
      const iter = out[Symbol.asyncIterator]();
      out.push(initMsg("sess"));
      void (async () => {
        for await (const um of args.prompt) {
          inputs.push(um.uuid ?? "u?");
        }
      })();
      return {
        next: () => iter.next(),
        async interrupt() {},
        async setModel() {},
        close() {
          out.end();
        },
        async initializationResult() {
          return { models: [] };
        },
      };
    }) as unknown as AgentSdk["query"],
    forkSession: (async () => ({ sessionId: "f" })) as unknown as AgentSdk["forkSession"],
    getSessionMessages: (async () => []) as unknown as AgentSdk["getSessionMessages"],
  };
  return { sdk, out, inputs, waitInput };
}

function toolUseMsg(uuid: string): SdkMessage {
  return {
    type: "assistant",
    parent_tool_use_id: null,
    uuid,
    message: {
      id: "m_" + uuid,
      role: "assistant",
      model: "claude-opus-4-8[1m]",
      content: [{ type: "tool_use", id: "tu", name: "Write", input: {} }],
    },
  } as unknown as SdkMessage;
}
function echoReplay(uuid: string): SdkMessage {
  return {
    type: "user",
    message: { role: "user", content: "hi" },
    parent_tool_use_id: null,
    uuid,
    isReplay: true,
  } as unknown as SdkMessage;
}
function resultOk(usage: Record<string, number> = {}): SdkMessage {
  return {
    type: "result",
    subtype: "success",
    uuid: "r_" + Math.random().toString(36).slice(2),
    usage,
    total_cost_usd: 0,
    stop_reason: "end_turn",
  } as unknown as SdkMessage;
}

describe("session manager — steer cutover (Phase E T7)", () => {
  it("a 2nd prompt while turn-1 is mid-tool steers turn-1 (cancelled + _meta.steered), turn-2 gets the result", async () => {
    const { sdk, out, inputs, waitInput } = steerFakeSdk();
    const markActiveCalls: boolean[] = [];
    const registry: SessionRegistry = {
      claim: () => "ok",
      release: () => {},
      markActive: (_id, a) => markActiveCalls.push(a),
      admitSpawn: async () => "ok",
      releaseSpawn: () => {},
    };
    const mgr = createSessionManager(noopConnection(), sdk, { registry, connId: "A" });
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    const p1 = mgr.prompt({ sessionId, prompt: [{ type: "text", text: "one" }] } as never);
    await waitInput(1);
    out.push(echoReplay(inputs[0]!)); // turn-1 active
    out.push(toolUseMsg("a1")); // turn-1 partial (mid-tool)
    // 2nd prompt — NOT busy-rejected (steer). Its echo lands before any result.
    const p2 = mgr.prompt({ sessionId, prompt: [{ type: "text", text: "two" }] } as never);
    await waitInput(2);
    out.push(echoReplay(inputs[1]!)); // steer: supersede turn-1, activate turn-2
    out.push(resultOk({ input_tokens: 5, output_tokens: 5 })); // ONE merged result → turn-2
    const s1 = await p1;
    const s2 = await p2;
    expect(s1.stopReason).toBe("cancelled");
    expect(decodeSteered(s1)).toEqual({ steered: true, byPromptUuid: inputs[1] });
    expect(s2.stopReason).toBe("end_turn");
    // RC-2: markActive must NOT have gone false while turn-2 was still in flight — the
    // last markActive before both settle should be true (no mid-steer idle).
    expect(markActiveCalls.filter((a) => a === false)).toHaveLength(1); // exactly one final idle
    out.end();
  });
});

// ---- Phase E T8: forced interrupt-and-redirect threads through the manager ----

describe("session manager — forced interrupt (Phase E T8)", () => {
  it("_meta.claudeCode.interrupt:true on a prompt interrupts the in-flight turn then runs", async () => {
    const { sdk, out, inputs, waitInput } = steerFakeSdk();
    const mgr = createSessionManager(noopConnection(), sdk);
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    const p1 = mgr.prompt({ sessionId, prompt: [{ type: "text", text: "count to 100" }] } as never);
    await waitInput(1);
    out.push(echoReplay(inputs[0]!)); // turn-1 active
    out.push(toolUseMsg("a1")); // in flight
    await tick(); // let turn-1's echo be consumed → turn-1 is genuinely ACTIVE before the interrupt
    // Forced interrupt via _meta: stop turn-1 NOW, run turn-2.
    const p2 = mgr.prompt({
      sessionId,
      prompt: [{ type: "text", text: "APPLE" }],
      _meta: { claudeCode: { interrupt: true } },
    } as never);
    await waitInput(2);
    out.push(idle()); // interrupt's trailing idle → the ACTIVE turn-1 cancelled (user-cancel, not steered)
    const s1 = await p1;
    expect(s1.stopReason).toBe("cancelled");
    expect(decodeSteered(s1)).toBeUndefined(); // forced interrupt is a plain cancel
    out.push(resultOk()); // turn-1's own orphan result — dropped
    out.push(echoReplay(inputs[1]!)); // turn-2 activates
    out.push(resultOk({ input_tokens: 2, output_tokens: 2 }));
    const s2 = await p2;
    expect(s2.stopReason).toBe("end_turn");
    out.end();
  });
});

function idle(): SdkMessage {
  return {
    type: "system",
    subtype: "status",
    state: "idle",
    uuid: "ui_" + Math.random().toString(36).slice(2),
  } as unknown as SdkMessage;
}
