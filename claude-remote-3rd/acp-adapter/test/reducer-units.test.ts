import { describe, expect, it } from "bun:test";
import { createInitialState } from "../src/reducer/state.ts";
import { reduce } from "../src/reducer/reduce.ts";
import { decodeSubagentMeta, isSubagentFrame } from "../src/helper/subagent.ts";
import type { SdkMessage } from "../src/reducer/types.ts";

function frameTypes(frames: { sessionUpdate?: unknown }[]): unknown[] {
  return frames.map((f) => f.sessionUpdate);
}

describe("reducer edge cases", () => {
  it("a subagent message_start does NOT clobber the top-level turn model (telemetry §4)", () => {
    const s = createInitialState();
    // Top-level message_start sets the turn model.
    reduce(s, {
      type: "stream_event",
      event: { type: "message_start", message: { id: "m1", model: "claude-opus-4-8" } },
      parent_tool_use_id: null,
    } as SdkMessage);
    expect(s.lastAssistantModel).toBe("claude-opus-4-8");
    // A subagent message_start (parent_tool_use_id set) with a DIFFERENT model must not
    // overwrite it — else the subagent's model would leak into the turn's settle/record.
    reduce(s, {
      type: "stream_event",
      event: { type: "message_start", message: { id: "m2", model: "claude-haiku-4-5-20251001" } },
      parent_tool_use_id: "tu_parent",
    } as SdkMessage);
    expect(s.lastAssistantModel).toBe("claude-opus-4-8"); // unchanged
    // The turn-final result carries the top-level model in the settle.
    const settle = reduce(s, {
      type: "result",
      subtype: "success",
      usage: {},
      total_cost_usd: 0,
      stop_reason: "end_turn",
    } as SdkMessage).settle;
    expect(settle?.model).toBe("claude-opus-4-8");
  });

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

  it("tags a subagent tool call with agentType from the Task input even without task_started (gap 5)", () => {
    const s = createInitialState();
    // Top-level Task spawn records the agentType; NO task_started arrives (taskId stays undefined).
    reduce(s, {
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "task1",
            name: "Task",
            input: { subagent_type: "general-purpose", description: "d", prompt: "p" },
          },
        ],
      },
    } as SdkMessage);
    const out = reduce(s, {
      type: "assistant",
      parent_tool_use_id: "task1",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "echo hi" } }],
      },
    } as SdkMessage);
    const f = out.frames[0] as Record<string, unknown>;
    expect(isSubagentFrame(f)).toBe(true);
    const tag = decodeSubagentMeta(f)!;
    expect(tag.parentToolUseId).toBe("task1");
    expect(tag.agentType).toBe("general-purpose");
    expect(tag.taskId).toBeUndefined(); // no task_started → taskId omitted, tag still valid
  });

  it("task_started without a tool_use_id surfaces as an event but records no parent (gap 5 guard)", () => {
    const s = createInitialState();
    const out = reduce(s, {
      type: "system",
      subtype: "task_started",
      uuid: "u",
      session_id: "sess",
      parent_tool_use_id: null,
      task_id: "t9",
      subagent_type: "general-purpose",
      // tool_use_id intentionally ABSENT (non-string) → recordTaskStarted returns early.
    } as SdkMessage);
    expect((out.events ?? []).map((e) => e.kind)).toContain("task_started"); // still surfaced
    // A later subagent tool under an unrecorded parent gets no agentType (nothing was recorded).
    const tool = reduce(s, {
      type: "assistant",
      parent_tool_use_id: "unrecorded_task",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "bb", name: "Bash", input: { command: "ls" } }],
      },
    } as SdkMessage);
    const tag = decodeSubagentMeta(tool.frames[0] as Record<string, unknown>);
    expect(tag?.parentToolUseId).toBe("unrecorded_task");
    expect(tag?.agentType).toBeUndefined();
    expect(tag?.taskId).toBeUndefined();
  });

  it("drops STREAMED subagent prose (no top-level chunk leak) but keeps streamed subagent tools (gap 5)", () => {
    const s = createInitialState();
    const textStart = reduce(s, {
      type: "stream_event",
      parent_tool_use_id: "task1",
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "subagent thinking out loud" },
      },
    } as SdkMessage);
    expect(textStart.frames).toEqual([]); // gated — would otherwise misattribute to the main agent
    const textDelta = reduce(s, {
      type: "stream_event",
      parent_tool_use_id: "task1",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "more" } },
    } as SdkMessage);
    expect(textDelta.frames).toEqual([]);
    const toolStart = reduce(s, {
      type: "stream_event",
      parent_tool_use_id: "task1",
      event: {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "b2", name: "Bash", input: { command: "ls" } },
      },
    } as SdkMessage);
    expect(frameTypes(toolStart.frames)).toEqual(["tool_call"]); // tool still surfaces
    expect(isSubagentFrame(toolStart.frames[0] as Record<string, unknown>)).toBe(true);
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

describe("structured tool result — join safety + content shapes", () => {
  function seedTwoTools(): ReturnType<typeof createInitialState> {
    const s = createInitialState();
    reduce(s, {
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id: "t1", name: "Bash", input: { command: "echo a" } },
          { type: "tool_use", id: "t2", name: "Read", input: { file_path: "/x" } },
        ],
      },
    } as SdkMessage);
    return s;
  }

  it("does NOT attribute a single tool_use_result across MULTIPLE tool_results (no misjoin)", () => {
    const s = seedTwoTools();
    const out = reduce(s, {
      type: "user",
      parent_tool_use_id: null,
      tool_use_result: { stdout: "only-belongs-to-one" },
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "out1" },
          { type: "tool_result", tool_use_id: "t2", content: "out2" },
        ],
      },
    } as SdkMessage);
    expect(out.frames).toHaveLength(2);
    for (const f of out.frames) {
      const meta = (f as { _meta?: { claudeCode?: { content?: unknown } } })._meta;
      expect(meta?.claudeCode?.content).toBeUndefined(); // omitted — safer than mis-joined
    }
  });

  it("attributes tool_use_result when there is exactly one tool_result", () => {
    const s = seedTwoTools();
    // resolve t1 alone in its own message → gets the structured result
    const out = reduce(s, {
      type: "user",
      parent_tool_use_id: null,
      tool_use_result: { stdout: "hi" },
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "hi" }],
      },
    } as SdkMessage);
    const meta = (out.frames[0] as { _meta?: { claudeCode?: { content?: { tool?: string } } } })
      ._meta;
    expect(meta?.claudeCode?.content).toEqual({ tool: "Bash", result: { stdout: "hi" } } as never);
  });

  it("builds content[] text blocks from array content and marks is_error as failed", () => {
    const s = seedTwoTools();
    const out = reduce(s, {
      type: "user",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t2",
            is_error: true,
            content: [
              { type: "text", text: "line1" },
              { type: "image", source: {} }, // non-base64 image → no native block (url/file gap)
              { type: "text", text: "line2" },
            ] as never,
          },
        ],
      },
    } as SdkMessage);
    const f = out.frames[0] as { status?: string; content?: unknown[]; rawOutput?: unknown };
    expect(f.status).toBe("failed");
    // is_error → each text block fenced in plain ``` (stock parity, tools.ts:647).
    expect(f.content).toEqual([
      { type: "content", content: { type: "text", text: "```\nline1\n```" } },
      { type: "content", content: { type: "text", text: "```\nline2\n```" } },
    ]);
    // rawOutput is the RAW tool_result.content passed through (stock parity), NOT a
    // flattened/joined string — the stock keeps whatever shape the result carried.
    expect(f.rawOutput).toEqual([
      { type: "text", text: "line1" },
      { type: "image", source: {} },
      { type: "text", text: "line2" },
    ]);
  });
});

describe("tool-result content mapping — enrichment gaps (web_search, is_error)", () => {
  // No golden fixture for these (deferred at Stage 3.2); synthesized inputs, shapes
  // from the SDK types (WebSearchResultBlock) + the stock oracle (is_error → ``` fences).

  /** Cache a tool_use (name), then reduce a tool_result; return its tool_call_update. */
  function toolResult(name: string, content: unknown, isError = false): Record<string, unknown> {
    const s = createInitialState();
    reduce(s, {
      type: "assistant",
      parent_tool_use_id: null,
      uuid: "a1",
      message: {
        id: "m1",
        role: "assistant",
        model: "claude-opus-4-8",
        content: [{ type: "tool_use", id: "tu1", name, input: {} }],
      },
    } as unknown as SdkMessage);
    const frames = reduce(s, {
      type: "user",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu1", content, is_error: isError }],
      },
    } as unknown as SdkMessage).frames;
    const upd = frames.find(
      (f) => (f as { sessionUpdate?: string }).sessionUpdate === "tool_call_update",
    );
    if (!upd) throw new Error("no tool_call_update");
    return upd as Record<string, unknown>;
  }
  function blocks(
    upd: Record<string, unknown>,
  ): Array<{ type: string; content: Record<string, unknown> }> {
    return (upd.content as Array<{ type: string; content: Record<string, unknown> }>) ?? [];
  }

  it("web_search_result → a native ACP resource_link {uri, name:title, title}", () => {
    const upd = toolResult("WebSearch", [
      {
        type: "web_search_result",
        title: "ACP",
        url: "https://agentclientprotocol.com",
        encrypted_content: "x",
        page_age: null,
      },
      { type: "web_search_result", title: "Zed", url: "https://zed.dev" },
    ]);
    const cs = blocks(upd).map((b) => b.content);
    expect(cs).toEqual([
      { type: "resource_link", uri: "https://agentclientprotocol.com", name: "ACP", title: "ACP" },
      { type: "resource_link", uri: "https://zed.dev", name: "Zed", title: "Zed" },
    ]);
    // rawOutput keeps the raw blocks (the neutral floor) — nothing lost.
    expect(Array.isArray(upd.rawOutput)).toBe(true);
  });

  it("web_search_result with no title falls back to name:url", () => {
    const upd = toolResult("WebSearch", [{ type: "web_search_result", url: "https://x.test" }]);
    expect(blocks(upd)[0]!.content).toEqual({
      type: "resource_link",
      uri: "https://x.test",
      name: "https://x.test",
    });
  });

  it("web_search_result missing a url is skipped (falls back to the rawOutput floor)", () => {
    const upd = toolResult("WebSearch", [{ type: "web_search_result", title: "no url" }]);
    expect(blocks(upd)).toEqual([]);
  });

  it("is_error fences the result text in plain ``` (stock parity)", () => {
    const upd = toolResult("Grep", "no matches found", true);
    expect(blocks(upd)[0]!.content).toEqual({ type: "text", text: "```\nno matches found\n```" });
    expect(upd.status).toBe("failed");
  });

  it("an is_error Bash result fences in plain ``` (error precedence over ```console)", () => {
    const upd = toolResult("Bash", [{ type: "text", text: "command failed" }], true);
    expect(blocks(upd)[0]!.content).toEqual({ type: "text", text: "```\ncommand failed\n```" });
  });

  it("a NON-error Bash result still fences as ```console (regression)", () => {
    const upd = toolResult("Bash", [{ type: "text", text: "ok" }], false);
    expect(blocks(upd)[0]!.content).toEqual({ type: "text", text: "```console\nok\n```" });
  });

  it("a NON-error plain text result is unfenced (regression)", () => {
    const upd = toolResult("Grep", "match", false);
    expect(blocks(upd)[0]!.content).toEqual({ type: "text", text: "match" });
  });
});
