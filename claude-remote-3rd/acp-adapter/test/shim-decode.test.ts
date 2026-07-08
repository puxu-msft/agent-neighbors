import { describe, expect, it } from "bun:test";
import { classifyFrame, FrameSplitter, type DecodedFrame } from "../src/shim/decode.ts";

describe("classifyFrame — metadata-only frame classification (§8)", () => {
  it("classifies a system:init frame and extracts the build via version.ts", () => {
    const f = classifyFrame({ type: "system", subtype: "init", claude_code_version: "2.1.9" });
    expect(f).toEqual({ type: "system", subtype: "init", build: "2.1.9" });
  });

  it("normalizes a decorated claude_code_version to the bare triple (parseClaudeVersion)", () => {
    const f = classifyFrame({
      type: "system",
      subtype: "init",
      claude_code_version: "2.1.175 (Claude Code)",
    });
    expect(f.build).toBe("2.1.175");
  });

  it("lifts a control_request's request_id into correlationId", () => {
    const f = classifyFrame({ type: "control_request", request_id: "r1" });
    expect(f.type).toBe("control_request");
    expect(f.correlationId).toBe("r1");
  });

  it("classifies a control_response's response_id into correlationId", () => {
    const f = classifyFrame({ type: "control_response", response_id: "r7" });
    expect(f.type).toBe("control_response");
    expect(f.correlationId).toBe("r7");
  });

  it("a shape with no recognizable `type` → { type: 'unknown' }", () => {
    expect(classifyFrame({ foo: 1 })).toEqual({ type: "unknown" });
  });

  it("a non-object (garbage) → { type: 'unknown' } (no throw)", () => {
    expect(classifyFrame("garbage")).toEqual({ type: "unknown" });
    expect(classifyFrame(null)).toEqual({ type: "unknown" });
    expect(classifyFrame(42)).toEqual({ type: "unknown" });
    expect(classifyFrame(undefined)).toEqual({ type: "unknown" });
  });

  it("does NOT set build for a non-init frame carrying claude_code_version", () => {
    const f = classifyFrame({ type: "assistant", claude_code_version: "9.9.9" });
    expect(f.build).toBeUndefined();
  });

  it("ignores a non-string subtype / request_id (metadata primitives only)", () => {
    const f = classifyFrame({ type: "system", subtype: 5, request_id: { nested: true } });
    expect(f.type).toBe("system");
    expect(f.subtype).toBeUndefined();
    expect(f.correlationId).toBeUndefined();
  });
});

describe("FrameSplitter — partial-line-safe ndjson framing FOR DECORATION ONLY", () => {
  it("reassembles a frame split mid-line across two push() calls", () => {
    const s = new FrameSplitter();
    expect(s.push(Buffer.from('{"type":"sys'))).toEqual([]);
    const out = s.push(Buffer.from('tem"}\n'));
    expect(out).toEqual([{ line: '{"type":"system"}', obj: { type: "system" } }]);
  });

  it("emits multiple complete lines from one chunk, holds the trailing partial", () => {
    const s = new FrameSplitter();
    const out = s.push(Buffer.from('{"a":1}\n{"b":2}\n{"c":'));
    expect(out).toEqual([
      { line: '{"a":1}', obj: { a: 1 } },
      { line: '{"b":2}', obj: { b: 2 } },
    ]);
    expect(s.push(Buffer.from("3}\n"))).toEqual([{ line: '{"c":3}', obj: { c: 3 } }]);
  });

  it("a non-JSON line → { line, obj: undefined } (parse failure never throws)", () => {
    const s = new FrameSplitter();
    const out = s.push(Buffer.from("not json at all\n"));
    expect(out).toEqual([{ line: "not json at all", obj: undefined }]);
  });

  it("skips blank / whitespace-only lines (no spurious undefined records)", () => {
    const s = new FrameSplitter();
    const out = s.push(Buffer.from('\n  \n{"x":1}\n'));
    expect(out).toEqual([{ line: '{"x":1}', obj: { x: 1 } }]);
  });

  it("handles a multi-byte UTF-8 char split across a chunk boundary", () => {
    const s = new FrameSplitter();
    const full = Buffer.from('{"e":"é"}\n', "utf8");
    // é is 0xC3 0xA9 at bytes 6-7; cut=7 splits BETWEEN its two bytes (true mid-char),
    // so a naive per-chunk toString() would yield mojibake and fail — this pins the
    // StringDecoder, which is the only reason FrameSplitter buffers bytes.
    const cut = 7;
    expect(s.push(full.subarray(0, cut))).toEqual([]);
    const out = s.push(full.subarray(cut));
    expect(out).toEqual([{ line: '{"e":"é"}', obj: { e: "é" } }]);
  });

  it("strips a trailing CR so \\r\\n framing decodes cleanly", () => {
    const s = new FrameSplitter();
    const out = s.push(Buffer.from('{"z":1}\r\n'));
    expect(out).toEqual([{ line: '{"z":1}', obj: { z: 1 } }]);
  });
});

describe("DecodedFrame type", () => {
  it("is structurally the documented shape", () => {
    const f: DecodedFrame = { type: "unknown" };
    expect(f.type).toBe("unknown");
  });
});
