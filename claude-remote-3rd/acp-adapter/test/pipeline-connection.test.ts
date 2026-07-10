import { describe, expect, it } from "bun:test";
import { wrapConnection } from "../src/pipeline/connection.ts";
import { createPipeline, emptyPipeline } from "../src/pipeline/pipeline.ts";
import type { MiddlewareStage, TurnContext } from "../src/pipeline/types.ts";
import type { TurnConnection } from "../src/turn.ts";
import {
  toolCall,
  agentMessageChunk,
  agentThoughtChunk,
  eventChunk,
} from "../src/reducer/frames.ts";
import { toolInfoFromToolUse } from "../src/reducer/tools.ts";
import type { SessionUpdate } from "@agentclientprotocol/sdk";

/** A recording underlying connection. */
function recordingConn(): {
  conn: TurnConnection;
  updates: Array<{ sessionId: string; update: SessionUpdate }>;
  permissionCalls: () => number;
} {
  const updates: Array<{ sessionId: string; update: SessionUpdate }> = [];
  let permissionCalls = 0;
  const conn: TurnConnection = {
    async sessionUpdate(params) {
      updates.push(params as { sessionId: string; update: SessionUpdate });
    },
    async requestPermission() {
      permissionCalls++;
      return { outcome: { outcome: "selected", optionId: "allow" } } as never;
    },
    async notify() {},
  };
  return { conn, updates, permissionCalls: () => permissionCalls };
}

function ctx(sessionId: string): TurnContext {
  return {
    sessionId,
    transport: "stdio",
    startedAt: Date.now(),
    toolCalls: new Map(),
    scratch: new Map(),
  };
}

/** A real reducer tool_call frame (independent oracle — NOT a hand-built {name}). */
function realToolCallFrame(id: string, name: string): SessionUpdate {
  const info = toolInfoFromToolUse({ name, input: {} }, "/tmp");
  return toolCall(id, name, info, {});
}

describe("Seam-A decorator — frame transform + drop", () => {
  it("a transform stage's rewrite reaches the underlying connection", async () => {
    const { conn, updates } = recordingConn();
    const rewritten = agentMessageChunk("rewritten", undefined);
    const p = createPipeline([
      { name: "xf", capability: "transform", onFrame: async () => rewritten } as MiddlewareStage,
    ]);
    const c = ctx("s1");
    const wrapped = wrapConnection(conn, p, (sid) => (sid === "s1" ? c : undefined));
    await wrapped.sessionUpdate({ sessionId: "s1", update: agentMessageChunk("orig", undefined) });
    expect(updates).toHaveLength(1);
    expect(updates[0]!.update).toBe(rewritten);
  });

  it("a transform returning null drops the frame (underlying not called)", async () => {
    const { conn, updates } = recordingConn();
    const p = createPipeline([
      { name: "xf", capability: "transform", onFrame: async () => null } as MiddlewareStage,
    ]);
    const c = ctx("s1");
    const wrapped = wrapConnection(conn, p, () => c);
    await wrapped.sessionUpdate({ sessionId: "s1", update: agentMessageChunk("x", undefined) });
    expect(updates).toHaveLength(0);
  });
});

describe("Seam-A decorator — tool tally (MEDIUM-2: _meta.claudeCode.toolName)", () => {
  it("tallies distinct tool_call frames by name from _meta", async () => {
    const { conn } = recordingConn();
    const p = createPipeline([
      { name: "o", capability: "observe", onFrame: async () => {} } as MiddlewareStage,
    ]);
    const c = ctx("s1");
    const wrapped = wrapConnection(conn, p, () => c);
    await wrapped.sessionUpdate({ sessionId: "s1", update: realToolCallFrame("t1", "Read") });
    await wrapped.sessionUpdate({ sessionId: "s1", update: realToolCallFrame("t2", "Bash") });
    expect(Object.fromEntries(c.toolCalls)).toEqual({ Read: 1, Bash: 1 });
  });

  it("does not double-count the same toolCallId", async () => {
    const { conn } = recordingConn();
    const p = createPipeline([
      { name: "o", capability: "observe", onFrame: async () => {} } as MiddlewareStage,
    ]);
    const c = ctx("s1");
    const wrapped = wrapConnection(conn, p, () => c);
    await wrapped.sessionUpdate({ sessionId: "s1", update: realToolCallFrame("t1", "Read") });
    await wrapped.sessionUpdate({ sessionId: "s1", update: realToolCallFrame("t1", "Read") });
    expect(Object.fromEntries(c.toolCalls)).toEqual({ Read: 1 });
  });
});

describe("Seam-A decorator — ttft pinning (§4 LOW-2)", () => {
  it("first real assistant TEXT chunk sets firstChunkAt", async () => {
    const { conn } = recordingConn();
    const p = createPipeline([
      { name: "o", capability: "observe", onFrame: async () => {} } as MiddlewareStage,
    ]);
    const c = ctx("s1");
    const wrapped = wrapConnection(conn, p, () => c);
    await wrapped.sessionUpdate({ sessionId: "s1", update: agentMessageChunk("hi", "m1") });
    expect(c.firstChunkAt).toBeGreaterThan(0);
  });

  it("a thought chunk does NOT set firstChunkAt", async () => {
    const { conn } = recordingConn();
    const p = createPipeline([
      { name: "o", capability: "observe", onFrame: async () => {} } as MiddlewareStage,
    ]);
    const c = ctx("s1");
    const wrapped = wrapConnection(conn, p, () => c);
    await wrapped.sessionUpdate({ sessionId: "s1", update: agentThoughtChunk("thinking", "m1") });
    expect(c.firstChunkAt).toBeUndefined();
  });

  it("an event chunk (agent_message_chunk with _meta.claudeCode.event) does NOT set firstChunkAt", async () => {
    const { conn } = recordingConn();
    const p = createPipeline([
      { name: "o", capability: "observe", onFrame: async () => {} } as MiddlewareStage,
    ]);
    const c = ctx("s1");
    const wrapped = wrapConnection(conn, p, () => c);
    const ev = eventChunk("notice", { kind: "hook_started", data: {} } as never);
    await wrapped.sessionUpdate({ sessionId: "s1", update: ev });
    expect(c.firstChunkAt).toBeUndefined();
  });

  it("only the FIRST text chunk sets firstChunkAt (idempotent)", async () => {
    const { conn } = recordingConn();
    const p = createPipeline([
      { name: "o", capability: "observe", onFrame: async () => {} } as MiddlewareStage,
    ]);
    const c = ctx("s1");
    const wrapped = wrapConnection(conn, p, () => c);
    await wrapped.sessionUpdate({ sessionId: "s1", update: agentMessageChunk("a", "m1") });
    const first = c.firstChunkAt;
    await new Promise((r) => setTimeout(r, 5));
    await wrapped.sessionUpdate({ sessionId: "s1", update: agentMessageChunk("b", "m1") });
    expect(c.firstChunkAt).toBe(first);
  });
});

describe("Seam-A decorator — sessionId routing (HIGH-1)", () => {
  it("frames route to the ctx of their own sessionId, not another session's", async () => {
    const { conn } = recordingConn();
    const p = createPipeline([
      { name: "o", capability: "observe", onFrame: async () => {} } as MiddlewareStage,
    ]);
    const cA = ctx("A");
    const cB = ctx("B");
    const wrapped = wrapConnection(conn, p, (sid) =>
      sid === "A" ? cA : sid === "B" ? cB : undefined,
    );
    await wrapped.sessionUpdate({ sessionId: "A", update: realToolCallFrame("t1", "Read") });
    await wrapped.sessionUpdate({ sessionId: "B", update: realToolCallFrame("t2", "Bash") });
    expect(Object.fromEntries(cA.toolCalls)).toEqual({ Read: 1 });
    expect(Object.fromEntries(cB.toolCalls)).toEqual({ Bash: 1 });
  });

  it("a frame with NO active ctx is forwarded raw (no crash, no transform)", async () => {
    const { conn, updates } = recordingConn();
    // A transform stage that WOULD rewrite — but with no ctx it must be skipped.
    const p = createPipeline([
      {
        name: "xf",
        capability: "transform",
        onFrame: async () => agentMessageChunk("SHOULD-NOT", undefined),
      } as MiddlewareStage,
    ]);
    const wrapped = wrapConnection(conn, p, () => undefined); // no active ctx for any session
    const orig = agentMessageChunk("orig", undefined);
    await wrapped.sessionUpdate({ sessionId: "loadSessionReplay", update: orig });
    expect(updates).toHaveLength(1);
    expect(updates[0]!.update).toBe(orig); // forwarded raw, transform skipped
  });
});

describe("Seam-A decorator — permission decide", () => {
  it("a decide stage short-circuit is returned without calling the underlying conn", async () => {
    const rec = recordingConn();
    const sc = { outcome: { outcome: "cancelled" } } as never;
    const p = createPipeline([
      {
        name: "d",
        capability: "decide",
        onPermissionRequest: async () => ({ shortCircuit: sc }),
      } as MiddlewareStage,
    ]);
    const c = ctx("s1");
    const wrapped = wrapConnection(rec.conn, p, () => c);
    const res = await wrapped.requestPermission({ sessionId: "s1" } as never);
    expect(res).toBe(sc);
    expect(rec.permissionCalls()).toBe(0);
  });

  it("no decision defers to the underlying conn", async () => {
    const rec = recordingConn();
    const p = createPipeline([{ name: "o", capability: "observe" } as MiddlewareStage]);
    const c = ctx("s1");
    const wrapped = wrapConnection(rec.conn, p, () => c);
    await wrapped.requestPermission({ sessionId: "s1" } as never);
    expect(rec.permissionCalls()).toBe(1);
  });
});

describe("Seam-A decorator — zero cost with emptyPipeline", () => {
  it("forwards frames unchanged", async () => {
    const { conn, updates } = recordingConn();
    const wrapped = wrapConnection(conn, emptyPipeline, () => undefined);
    const f = agentMessageChunk("x", undefined);
    await wrapped.sessionUpdate({ sessionId: "s1", update: f });
    expect(updates[0]!.update).toBe(f);
  });
});
