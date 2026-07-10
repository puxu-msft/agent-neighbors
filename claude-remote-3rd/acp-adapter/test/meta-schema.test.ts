import { describe, expect, it } from "bun:test";
import { decodeSteered, isSteeredResponse } from "../src/helper/steered.ts";

// Phase E T1: the `_meta.claudeCode.steered` enrichment (a superseded turn settles
// wire `cancelled` + this meta so an enhanced client distinguishes "steered by a
// follow-up" from a plain user cancel). `decodeSteered` is the reference-client
// helper that reads it back defensively from a `PromptResponse`.
describe("decodeSteered", () => {
  it("extracts a well-formed steered meta (byPromptUuid)", () => {
    const res = {
      stopReason: "cancelled",
      _meta: { claudeCode: { steered: { steered: true, byPromptUuid: "u2" } } },
    };
    expect(decodeSteered(res)).toEqual({ steered: true, byPromptUuid: "u2" });
  });

  it("extracts bySessionMessageId when present", () => {
    const res = { _meta: { claudeCode: { steered: { steered: true, bySessionMessageId: "m5" } } } };
    expect(decodeSteered(res)).toEqual({ steered: true, bySessionMessageId: "m5" });
  });

  it("keeps only the known fields (drops extras + non-string link values, no undefined keys)", () => {
    const res = {
      _meta: {
        claudeCode: {
          steered: { steered: true, byPromptUuid: "u2", bySessionMessageId: 5, extra: "x" },
        },
      },
    };
    // bySessionMessageId is non-string → dropped; extra → dropped.
    expect(decodeSteered(res)).toEqual({ steered: true, byPromptUuid: "u2" });
  });

  it("returns undefined for missing / malformed / steered!==true", () => {
    expect(decodeSteered(undefined)).toBeUndefined();
    expect(decodeSteered(null)).toBeUndefined();
    expect(decodeSteered({})).toBeUndefined();
    expect(decodeSteered({ _meta: null })).toBeUndefined();
    expect(decodeSteered({ _meta: { claudeCode: null } })).toBeUndefined();
    expect(decodeSteered({ _meta: { claudeCode: { steered: null } } })).toBeUndefined();
    expect(
      decodeSteered({ _meta: { claudeCode: { steered: { steered: false } } } }),
    ).toBeUndefined();
    expect(
      decodeSteered({ _meta: { claudeCode: { steered: { steered: "true" } } } }),
    ).toBeUndefined();
    expect(decodeSteered({ _meta: { claudeCode: { steered: {} } } })).toBeUndefined();
  });

  it("isSteeredResponse mirrors decodeSteered presence", () => {
    expect(isSteeredResponse({ _meta: { claudeCode: { steered: { steered: true } } } })).toBe(true);
    expect(isSteeredResponse({ stopReason: "cancelled" })).toBe(false);
  });
});
