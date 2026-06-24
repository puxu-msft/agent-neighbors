import { describe, expect, it } from "bun:test";
import { toDisplayPath, toolInfoFromToolUse, toolKindFor } from "../src/reducer/tools.ts";

describe("toolKindFor", () => {
  it("maps known built-ins and falls back to other", () => {
    expect(toolKindFor("Bash")).toBe("execute");
    expect(toolKindFor("Read")).toBe("read");
    expect(toolKindFor("Write")).toBe("edit");
    expect(toolKindFor("Grep")).toBe("search");
    expect(toolKindFor("WebSearch")).toBe("fetch");
    expect(toolKindFor("TodoWrite")).toBe("think");
    expect(toolKindFor("ExitPlanMode")).toBe("switch_mode");
    expect(toolKindFor("some_mcp__tool")).toBe("other");
  });
});

describe("toDisplayPath", () => {
  it("relativizes inside the cwd, keeps absolute outside / without cwd", () => {
    expect(toDisplayPath("/work/src/a.ts", "/work")).toBe("src/a.ts");
    expect(toDisplayPath("/work", "/work")).toBe("");
    expect(toDisplayPath("/elsewhere/a.ts", "/work")).toBe("/elsewhere/a.ts");
    expect(toDisplayPath("/work/a.ts")).toBe("/work/a.ts");
  });
});

describe("toolInfoFromToolUse", () => {
  it("Edit → diff with old/new and relative title under cwd", () => {
    const info = toolInfoFromToolUse(
      { name: "Edit", input: { file_path: "/work/a.ts", old_string: "x", new_string: "y" } },
      "/work",
    );
    expect(info).toEqual({
      title: "Edit a.ts",
      kind: "edit",
      content: [{ type: "diff", path: "/work/a.ts", oldText: "x", newText: "y" }],
      locations: [{ path: "/work/a.ts" }],
    });
  });

  it("Read → range title and line location", () => {
    const info = toolInfoFromToolUse(
      { name: "Read", input: { file_path: "/work/a.ts", offset: 10, limit: 5 } },
      "/work",
    );
    expect(info.title).toBe("Read a.ts (10 - 14)");
    expect(info.kind).toBe("read");
    expect(info.locations).toEqual([{ path: "/work/a.ts", line: 10 }]);
  });

  it("Read without range → File fallback when no path", () => {
    expect(toolInfoFromToolUse({ name: "Read", input: {} }).title).toBe("Read File");
    expect(toolInfoFromToolUse({ name: "Read", input: { file_path: "/x", offset: 3 } }).title).toBe(
      "Read /x (from line 3)",
    );
  });

  it("Bash → command as title, execute kind", () => {
    expect(toolInfoFromToolUse({ name: "Bash", input: { command: "ls -la" } })).toEqual({
      title: "ls -la",
      kind: "execute",
      content: [],
      locations: [],
    });
    expect(toolInfoFromToolUse({ name: "Bash", input: {} }).title).toBe("Bash");
  });

  it("Bash rm/mv → delete/move ToolKind (gap 10 recovery)", () => {
    expect(toolInfoFromToolUse({ name: "Bash", input: { command: "rm -rf /tmp/x" } }).kind).toBe(
      "delete",
    );
    expect(toolInfoFromToolUse({ name: "Bash", input: { command: "rmdir /tmp/x" } }).kind).toBe(
      "delete",
    );
    expect(toolInfoFromToolUse({ name: "Bash", input: { command: "unlink a" } }).kind).toBe(
      "delete",
    );
    expect(toolInfoFromToolUse({ name: "Bash", input: { command: "mv a b" } }).kind).toBe("move");
    expect(toolInfoFromToolUse({ name: "Bash", input: { command: "rename a b" } }).kind).toBe(
      "move",
    );
    // not the first token → stays execute (no false positives)
    expect(toolInfoFromToolUse({ name: "Bash", input: { command: "echo rm" } }).kind).toBe(
      "execute",
    );
    expect(toolInfoFromToolUse({ name: "Bash", input: { command: "  rm   a" } }).kind).toBe(
      "delete",
    );
  });

  it("Glob → Find with path/pattern and a location", () => {
    const info = toolInfoFromToolUse({ name: "Glob", input: { path: "/work", pattern: "*.ts" } });
    expect(info.title).toBe("Find `/work` `*.ts`");
    expect(info.kind).toBe("search");
    expect(info.locations).toEqual([{ path: "/work" }]);
  });

  it("WebFetch → Fetch url with prompt content", () => {
    const info = toolInfoFromToolUse({
      name: "WebFetch",
      input: { url: "https://x", prompt: "summarize" },
    });
    expect(info.title).toBe("Fetch https://x");
    expect(info.kind).toBe("fetch");
    expect(info.content).toEqual([
      { type: "content", content: { type: "text", text: "summarize" } },
    ]);
  });

  it("WebSearch → Search query", () => {
    expect(toolInfoFromToolUse({ name: "WebSearch", input: { query: "acp" } }).title).toBe(
      "Search acp",
    );
    expect(toolInfoFromToolUse({ name: "WebSearch", input: {} }).title).toBe("Search");
  });

  it("Write with content but no path → content block", () => {
    const info = toolInfoFromToolUse({ name: "Write", input: { content: "hi" } });
    expect(info.title).toBe("Write");
    expect(info.content).toEqual([{ type: "content", content: { type: "text", text: "hi" } }]);
    expect(info.locations).toEqual([]);
  });

  it("unknown tool → description-or-name title, other kind", () => {
    expect(toolInfoFromToolUse({ name: "mcp__foo", input: { description: "do foo" } })).toEqual({
      title: "do foo",
      kind: "other",
      content: [],
      locations: [],
    });
    expect(toolInfoFromToolUse({ name: "mcp__foo", input: {} }).title).toBe("mcp__foo");
  });
});
