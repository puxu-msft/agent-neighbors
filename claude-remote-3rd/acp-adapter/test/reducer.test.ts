import { describe, expect, it } from "bun:test";
import {
  divergentToolCallIds,
  expectedFrames,
  expectedFramesParity,
  isReducerReproduced,
  loadStock,
  project,
  projectParity,
  runReducer,
} from "./golden.ts";
import { decodeSubagentMeta } from "../src/helper/subagent.ts";

// Golden tests: feed the Stage-0 fixtures (real stock-adapter captures) through
// the forked reducer and assert it reproduces the stock BEHAVIOR — same frame
// sequence / types / key fields, and the same PromptResponse usage. The oracle
// is the real capture filtered by documented divergences (see golden.ts).

describe("reducer golden — simple-turn", () => {
  it("reproduces the stock ACP frame sequence", () => {
    const run = runReducer("simple-turn");
    const actual = run.frames.map(project);
    expect(actual).toEqual(expectedFrames("simple-turn"));
  });

  it("settles with the stock stopReason and neutral usage", () => {
    const run = runReducer("simple-turn");
    const stock = loadStock("simple-turn");
    expect(run.settle).toEqual({
      stopReason: stock.response.stopReason,
      usage: stock.response.usage as never,
      costUsd: 0.021598,
      model: "claude-opus-4-8",
      numTurns: 1,
    });
  });

  it("settle carries cost/model/numTurns for telemetry (§4)", () => {
    const run = runReducer("simple-turn");
    // NB: model is the last TOP-LEVEL assistant message's model, NOT "[1m]" (that
    // string appears only on message_start/modelUsage) — verified from the fixture.
    expect(run.settle?.costUsd).toBe(0.021598);
    expect(run.settle?.model).toBe("claude-opus-4-8");
    expect(run.settle?.numTurns).toBe(1);
  });
});

describe("reducer golden — tool-turn", () => {
  it("reproduces the stock ACP frame sequence (incl. tool_call lifecycle)", () => {
    const run = runReducer("tool-turn");
    const actual = run.frames.map(project);
    expect(actual).toEqual(expectedFrames("tool-turn"));
  });

  it("settles with the stock stopReason and neutral usage", () => {
    const run = runReducer("tool-turn");
    const stock = loadStock("tool-turn");
    expect(run.settle).toEqual({
      stopReason: stock.response.stopReason,
      usage: stock.response.usage as never,
      costUsd: 0.047446,
      model: "claude-opus-4-8",
      numTurns: 2,
    });
  });
});

describe("reducer golden — fetch-turn (WebFetch)", () => {
  it("reproduces the stock ACP frame sequence (native fields; _meta additive)", () => {
    const run = runReducer("fetch-turn");
    // The WebFetch completed update's content[] is a Stage-3.2 DESIGNED divergence
    // (native `resource` vs stock text) — exclude that one field from strict parity
    // (asserted separately below); every other frame/field stays strict stock parity.
    const divergent = divergentToolCallIds(run.frames);
    expect(divergent.size).toBe(1); // exactly the WebFetch completed update
    const actual = run.frames.map((f) => projectParity(f, divergent));
    expect(actual).toEqual(expectedFramesParity("fetch-turn", divergent));
  });

  it("emits a native `resource` ContentBlock from the structured tool_use_result", () => {
    const run = runReducer("fetch-turn");
    const stock = loadStock("fetch-turn");
    // The reducer's WebFetch completed update.
    const completed = run.frames.find(
      (f) =>
        f.sessionUpdate === "tool_call_update" &&
        f.status === "completed" &&
        Array.isArray(f.content) &&
        (f.content as Array<{ content?: { type?: string } }>)[0]?.content?.type === "resource",
    );
    expect(completed).toBeDefined();
    const resource = (
      completed!.content as Array<{ content: { resource: Record<string, unknown> } }>
    )[0]!.content.resource;
    // Sourced from the structured tool_use_result {url, result}.
    const structured = (completed!._meta as { claudeCode?: { content?: { result?: { url?: string; result?: string } } } })
      .claudeCode?.content?.result;
    expect(resource.uri).toBe(structured?.url);
    expect(resource.text).toBe(structured?.result);
    expect(resource.mimeType).toBe("text/markdown");
    // rawOutput stays the neutral floor: the raw tool_result.content (stock text).
    const stockCompleted = stock.updates.find(
      (u) => u.sessionUpdate === "tool_call_update" && u.params.status === "completed",
    );
    expect(completed!.rawOutput).toEqual(stockCompleted?.params.rawOutput);
  });

  it("settles with the stock stopReason and neutral usage", () => {
    const run = runReducer("fetch-turn");
    const stock = loadStock("fetch-turn");
    expect(run.settle).toEqual({
      stopReason: stock.response.stopReason,
      usage: stock.response.usage as never,
      costUsd: 0.069327,
      model: "claude-opus-4-8",
      numTurns: 2,
    });
  });
});

describe("reducer golden — read-image (Read image: result-block parity)", () => {
  // read-image is NOT a full-frame strict-parity fixture: its Bash *pending*
  // tool_call hits a pre-existing documented Stage-1 delta — the stock uses the
  // generic placeholder title "Terminal" while the fork titles it "Bash" (the
  // refining update recovers the real command + rawInput identically in both). That
  // input-side title delta is orthogonal to Stage 3.2, so full-frame parity would
  // trip on it. We instead assert EXACT parity on the Stage-3.2 RESULT frames — the
  // native image block + the Bash ```console fencing — plus the image-block shape
  // directly. (simple-turn/tool-turn carry full-frame parity.)
  const readImageCompleted = (run: ReturnType<typeof runReducer>) =>
    run.frames.find(
      (f) =>
        f.sessionUpdate === "tool_call_update" &&
        f.status === "completed" &&
        Array.isArray(f.content) &&
        (f.content as Array<{ content?: { type?: string } }>).some(
          (b) => b.content?.type === "image",
        ),
    );

  it("reproduces the stock native `image` result block EXACTLY (closes the Stage-3.1 image-drop gap)", () => {
    const run = runReducer("read-image");
    const stock = loadStock("read-image");
    const actual = readImageCompleted(run);
    expect(actual).toBeDefined();
    const stockImage = stock.updates.find(
      (u) =>
        u.sessionUpdate === "tool_call_update" &&
        u.params.status === "completed" &&
        Array.isArray(u.params.content) &&
        (u.params.content as Array<{ content?: { type?: string } }>).some(
          (b) => b.content?.type === "image",
        ),
    );
    expect(actual!.content).toEqual(stockImage!.params.content);
    expect(actual!.rawOutput).toEqual(stockImage!.params.rawOutput); // raw image-block array
  });

  it("emits the image as a native ACP `image` block (data + mimeType), not dropped", () => {
    const run = runReducer("read-image");
    const block = (
      readImageCompleted(run)!.content as Array<{
        content: { type: string; data: string; mimeType: string };
      }>
    ).find((b) => b.content.type === "image")!.content;
    expect(typeof block.data).toBe("string");
    expect(block.data.length).toBeGreaterThan(0);
    expect(block.mimeType).toBe("image/png");
  });

  it("fences the Bash result content like the stock (```console), with raw rawOutput", () => {
    const run = runReducer("read-image");
    const stock = loadStock("read-image");
    const bashCompleted = (frames: Record<string, unknown>[]) =>
      frames.find(
        (f) =>
          f.sessionUpdate === "tool_call_update" &&
          f.status === "completed" &&
          Array.isArray(f.content) &&
          (f.content as Array<{ content?: { type?: string; text?: string } }>)[0]?.content?.text?.startsWith(
            "```console",
          ),
      );
    const actual = bashCompleted(run.frames);
    expect(actual).toBeDefined();
    const stockBash = stock.updates
      .map((u) => ({ ...u.params }))
      .find(
        (p) =>
          p.sessionUpdate === "tool_call_update" &&
          p.status === "completed" &&
          Array.isArray(p.content) &&
          (p.content as Array<{ content?: { type?: string; text?: string } }>)[0]?.content?.text?.startsWith(
            "```console",
          ),
      );
    expect(actual!.content).toEqual(stockBash!.content);
    expect(actual!.rawOutput).toEqual(stockBash!.rawOutput); // raw, unfenced
  });

  it("settles with the stock stopReason and neutral usage", () => {
    const run = runReducer("read-image");
    const stock = loadStock("read-image");
    expect(run.settle).toEqual({
      stopReason: stock.response.stopReason,
      usage: stock.response.usage as never,
      costUsd: 0.22156449999999994,
      model: "claude-opus-4-8",
      numTurns: 3,
    });
  });
});

describe("reducer golden — subagent-turn (Task subagent: tagging + transparency)", () => {
  // gap 5. A Task spawns a general-purpose subagent that runs `echo`. The inner Bash
  // tool frames are surfaced at top level (stock parity) but additionally TAGGED with
  // `_meta.claudeCode.subagent` so a client can attribute them to the parent Task.
  // Targeted (not full-frame) because the parent Task pending tool_call title diverges
  // (stock "Task" vs fork generic-fallback "Agent") — a pre-existing Stage-1 delta.
  const TASK_TOOL_ID = "toolu_01RZJrhMdKSkZpfroscUABe8";
  const bashName = (f: Record<string, unknown>) =>
    (f._meta as { claudeCode?: { toolName?: string } } | undefined)?.claudeCode?.toolName === "Bash";

  it("reproduces the inner subagent Bash result frame at stock parity (native fields)", () => {
    const run = runReducer("subagent-turn");
    const stock = loadStock("subagent-turn");
    // The Bash COMPLETED tool_call_update matches the stock exactly (```console fence +
    // raw rawOutput). The pending tool_call has a pre-existing Stage-1 delta (stock
    // renders the Bash `description` as a content block; the fork emits content:[]) —
    // orthogonal to gap-5, asserted as native-fields-minus-content below.
    const forkCompleted = run.frames.find((f) => bashName(f) && f.status === "completed");
    const stockCompleted = stock.updates
      .filter(isReducerReproduced)
      .map((u) => u.params)
      .find((p) => bashName(p) && p.status === "completed");
    expect(project(forkCompleted!)).toEqual(project(stockCompleted!));

    // pending tool_call: parity on every native field except the `content` delta.
    const forkPending = run.frames.find((f) => bashName(f) && f.sessionUpdate === "tool_call");
    const stockPending = stock.updates.map((u) => u.params).find((p) => bashName(p) && p.status === "pending");
    const { content: _fc, ...forkRest } = project(forkPending!);
    const { content: _sc, ...stockRest } = project(stockPending!);
    void _fc;
    void _sc;
    expect(forkRest).toEqual(stockRest);
  });

  it("TAGS the subagent Bash frames with `subagent` {parentToolUseId, agentType, taskId}", () => {
    const run = runReducer("subagent-turn");
    const bashFrames = run.frames.filter(bashName);
    expect(bashFrames.length).toBeGreaterThan(0);
    for (const f of bashFrames) {
      expect(decodeSubagentMeta(f)).toEqual({
        parentToolUseId: TASK_TOOL_ID,
        agentType: "general-purpose",
        taskId: "af833d212cc640c38",
      });
    }
    // The parent Task frame itself is NOT tagged (it is the parent, not a child).
    const taskFrames = run.frames.filter(
      (f) =>
        (f._meta as { claudeCode?: { toolName?: string } } | undefined)?.claudeCode?.toolName ===
        "Agent",
    );
    expect(taskFrames.length).toBeGreaterThan(0);
    for (const f of taskFrames) {
      expect(decodeSubagentMeta(f)).toBeUndefined();
    }
  });

  it("delivers subagent prose via the Task tool_result `content` (Stage 3.1), not a separate frame", () => {
    const run = runReducer("subagent-turn");
    // The completed Task update carries the subagent's full transcript under
    // _meta.claudeCode.content.result (the structured tool_use_result).
    const taskCompleted = run.frames.find(
      (f) =>
        f.sessionUpdate === "tool_call_update" &&
        f.status === "completed" &&
        (f._meta as { claudeCode?: { toolName?: string } } | undefined)?.claudeCode?.toolName ===
          "Agent",
    );
    expect(taskCompleted).toBeDefined();
    const result = (
      taskCompleted!._meta as {
        claudeCode?: { content?: { result?: { content?: Array<{ text?: string }> } } };
      }
    ).claudeCode?.content?.result;
    expect(result?.content?.[0]?.text).toMatch(/^The echo command prints/);
    // And the subagent's prose is NOT leaked as a top-level chat chunk.
    const prose = run.frames.filter(
      (f) => f.sessionUpdate === "agent_message_chunk" || f.sessionUpdate === "agent_thought_chunk",
    );
    for (const f of prose) {
      expect((f.content as { text?: string }).text ?? "").not.toContain("The echo command prints");
    }
  });

  it("surfaces the Task completion as a Tier-3 `task_notification` event", () => {
    const run = runReducer("subagent-turn");
    const kinds = run.events.map((e) => e.kind);
    expect(kinds).toContain("task_notification");
    expect(kinds).toContain("task_started");
    const notif = run.events.find((e) => e.kind === "task_notification");
    expect(notif!.data.status).toBe("completed");
    expect((notif!.data.usage as Record<string, unknown> | undefined)?.total_tokens).toBeDefined();
  });

  it("settles with the stock stopReason and neutral usage", () => {
    const run = runReducer("subagent-turn");
    const stock = loadStock("subagent-turn");
    expect(run.settle).toEqual({
      stopReason: stock.response.stopReason,
      usage: stock.response.usage as never,
      costUsd: 0.09722,
      model: "claude-opus-4-8",
      numTurns: 2,
    });
  });
});
