import { describe, expect, it } from "bun:test";
import { createInitialState } from "../src/reducer/state.ts";
import { reduce } from "../src/reducer/reduce.ts";
import type { SdkMessage } from "../src/reducer/types.ts";

function frameTypes(frames: { sessionUpdate?: unknown }[]): unknown[] {
  return frames.map((f) => f.sessionUpdate);
}

describe("reducer edge cases", () => {
  it("emits agent_thought_chunk for non-empty thinking deltas and dedups the consolidated block", () => {
    const s = createInitialState();
    reduce(s, {
      type: "stream_event",
      event: { type: "message_start", message: { id: "m1" } },
      parent_tool_use_id: null,
    } as SdkMessage);
    const start = reduce(s, {
      type: "stream_event",
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      },
      parent_tool_use_id: null,
    } as SdkMessage);
    expect(start.frames).toEqual([]); // empty thinking → no chunk
    const delta = reduce(s, {
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "pondering" },
      },
      parent_tool_use_id: null,
    } as SdkMessage);
    expect(frameTypes(delta.frames)).toEqual(["agent_thought_chunk"]);
    const consolidated = reduce(s, {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "pondering" }] },
      parent_tool_use_id: null,
    } as SdkMessage);
    expect(consolidated.frames).toEqual([]); // fully streamed → deduped
  });

  it("drops subagent prose but keeps subagent tool calls", () => {
    const s = createInitialState();
    const out = reduce(s, {
      type: "assistant",
      parent_tool_use_id: "tu_parent",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "internal reasoning" },
          { type: "tool_use", id: "x1", name: "Bash", input: { command: "ls" } },
        ],
      },
    } as SdkMessage);
    expect(frameTypes(out.frames)).toEqual(["tool_call"]);
  });

  it("forwards a consolidated text block that never streamed", () => {
    const s = createInitialState();
    const out = reduce(s, {
      type: "assistant",
      parent_tool_use_id: null,
      message: { role: "assistant", content: [{ type: "text", text: "unstreamed answer" }] },
    } as SdkMessage);
    expect(out.frames).toHaveLength(1);
    expect((out.frames[0] as { content?: { text?: string } }).content?.text).toBe(
      "unstreamed answer",
    );
  });

  it("skips an orphan tool_result with no matching tool_use", () => {
    const s = createInitialState();
    const out = reduce(s, {
      type: "user",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "missing", content: "out" }],
      },
    } as SdkMessage);
    expect(out.frames).toEqual([]);
  });

  it("settles with the result stop_reason and accumulated usage", () => {
    const s = createInitialState();
    const out = reduce(s, {
      type: "result",
      subtype: "success",
      stop_reason: "max_tokens",
      usage: { input_tokens: 5, output_tokens: 7 },
    } as SdkMessage);
    expect(out.settle?.stopReason).toBe("max_tokens");
    expect(out.settle?.usage).toEqual({
      inputTokens: 5,
      outputTokens: 7,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      totalTokens: 12,
    });
  });

  it("ignores unknown message types", () => {
    const s = createInitialState();
    expect(reduce(s, { type: "control_response" } as unknown as SdkMessage).frames).toEqual([]);
  });
});
