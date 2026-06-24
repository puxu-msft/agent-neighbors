import { describe, expect, it } from "bun:test";
import { expectedFrames, loadStock, project, runReducer } from "./golden.ts";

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
    });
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
    });
  });
});

describe("reducer golden — fetch-turn (WebFetch)", () => {
  it("reproduces the stock ACP frame sequence (native fields; _meta additive)", () => {
    const run = runReducer("fetch-turn");
    const actual = run.frames.map(project);
    expect(actual).toEqual(expectedFrames("fetch-turn"));
  });

  it("settles with the stock stopReason and neutral usage", () => {
    const run = runReducer("fetch-turn");
    const stock = loadStock("fetch-turn");
    expect(run.settle).toEqual({
      stopReason: stock.response.stopReason,
      usage: stock.response.usage as never,
    });
  });
});
