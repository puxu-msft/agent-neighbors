import path from "node:path";
import type { ToolCallContent, ToolCallLocation, ToolKind } from "@agentclientprotocol/sdk";

export interface ToolInfo {
  title: string;
  kind: ToolKind;
  content: ToolCallContent[];
  /** Omitted (undefined) for tools the stock adapter leaves location-less (Bash/Grep/web/...). */
  locations?: ToolCallLocation[];
}

export interface ToolUse {
  name: string;
  input: Record<string, unknown>;
}

/** Tool name → ACP ToolKind. Mirrors the stock adapter (it never emits delete/move). */
const TOOL_KIND: Record<string, ToolKind> = {
  Agent: "think",
  Task: "think",
  TodoWrite: "think",
  TaskCreate: "think",
  TaskUpdate: "think",
  TaskList: "think",
  TaskGet: "think",
  Bash: "execute",
  Read: "read",
  Write: "edit",
  Edit: "edit",
  Glob: "search",
  Grep: "search",
  WebFetch: "fetch",
  WebSearch: "fetch",
  ExitPlanMode: "switch_mode",
};

export function toolKindFor(name: string): ToolKind {
  return TOOL_KIND[name] ?? "other";
}

/**
 * Refine a Bash tool's ACP ToolKind from its command's first token: `rm`-family →
 * `delete`, `mv`/`rename` → `move`, else `execute`. The stock adapter never emits
 * the `delete`/`move` kinds (gap 10) — forking lets us recover the semantic intent
 * so a deletion/rename renders with the right icon instead of a generic execute.
 */
export function bashKind(command: string | undefined): ToolKind {
  if (!command) {
    return "execute";
  }
  const first = command.trim().split(/\s+/)[0];
  if (first === "rm" || first === "rmdir" || first === "unlink") {
    return "delete";
  }
  if (first === "mv" || first === "rename") {
    return "move";
  }
  return "execute";
}

/** Convert an absolute path to a project-relative one for display (stock parity). */
export function toDisplayPath(filePath: string, cwd?: string): string {
  if (!cwd) {
    return filePath;
  }
  const resolvedCwd = path.resolve(cwd);
  const resolvedFile = path.resolve(filePath);
  if (resolvedFile.startsWith(resolvedCwd + path.sep) || resolvedFile === resolvedCwd) {
    return path.relative(resolvedCwd, resolvedFile);
  }
  return filePath;
}

function str(input: Record<string, unknown>, key: string): string | undefined {
  const v = input[key];
  return typeof v === "string" ? v : undefined;
}

function num(input: Record<string, unknown>, key: string): number | undefined {
  const v = input[key];
  return typeof v === "number" ? v : undefined;
}

/**
 * Map a tool_use to its ACP presentation (title/kind/content/locations). Forked
 * from the stock `toolInfoFromToolUse`; covers the common Claude Code built-ins,
 * with a generic fallback for everything else (incl. MCP tools).
 */
export function toolInfoFromToolUse(toolUse: ToolUse, cwd?: string): ToolInfo {
  const name = toolUse.name;
  const input = toolUse.input ?? {};
  const kind = toolKindFor(name);

  switch (name) {
    case "Write": {
      const filePath = str(input, "file_path");
      const fileContent = str(input, "content");
      let content: ToolCallContent[] = [];
      if (filePath) {
        content = [{ type: "diff", path: filePath, oldText: null, newText: fileContent ?? "" }];
      } else if (fileContent) {
        content = [{ type: "content", content: { type: "text", text: fileContent } }];
      }
      const displayPath = filePath ? toDisplayPath(filePath, cwd) : undefined;
      return {
        title: displayPath ? `Write ${displayPath}` : "Write",
        kind,
        content,
        locations: filePath ? [{ path: filePath }] : [],
      };
    }

    case "Edit": {
      const filePath = str(input, "file_path");
      const oldString = str(input, "old_string");
      const newString = str(input, "new_string");
      let content: ToolCallContent[] = [];
      if (filePath && (oldString || newString)) {
        content = [
          { type: "diff", path: filePath, oldText: oldString || null, newText: newString ?? "" },
        ];
      }
      const displayPath = filePath ? toDisplayPath(filePath, cwd) : undefined;
      return {
        title: displayPath ? `Edit ${displayPath}` : "Edit",
        kind,
        content,
        locations: filePath ? [{ path: filePath }] : [],
      };
    }

    case "Read": {
      const filePath = str(input, "file_path");
      const offset = num(input, "offset");
      const limit = num(input, "limit");
      let range = "";
      if (limit && limit > 0) {
        const from = offset ?? 1;
        range = ` (${from} - ${from + limit - 1})`;
      } else if (offset) {
        range = ` (from line ${offset})`;
      }
      const displayPath = filePath ? toDisplayPath(filePath, cwd) : "File";
      return {
        title: `Read ${displayPath}${range}`,
        kind,
        content: [],
        locations: filePath ? [{ path: filePath, line: offset ?? 1 }] : [],
      };
    }

    case "Bash": {
      const command = str(input, "command");
      // Stock omits `locations` for Bash.
      return { title: command ?? "Bash", kind: bashKind(command), content: [] };
    }

    case "Glob": {
      let label = "Find";
      const globPath = str(input, "path");
      const pattern = str(input, "pattern");
      if (globPath) {
        label += ` \`${globPath}\``;
      }
      if (pattern) {
        label += ` \`${pattern}\``;
      }
      return { title: label, kind, content: [], locations: globPath ? [{ path: globPath }] : [] };
    }

    case "WebFetch": {
      const url = str(input, "url");
      const prompt = str(input, "prompt");
      // Stock omits `locations` for WebFetch.
      return {
        title: url ? `Fetch ${url}` : "Fetch",
        kind,
        content: prompt ? [{ type: "content", content: { type: "text", text: prompt } }] : [],
      };
    }

    case "WebSearch": {
      const query = str(input, "query");
      // Stock omits `locations` for WebSearch.
      return { title: query ? `Search ${query}` : "Search", kind, content: [] };
    }

    default: {
      const description = str(input, "description");
      // Stock omits `locations` for the generic / MCP fallback.
      return {
        title: description ?? name,
        kind,
        content: [],
      };
    }
  }
}
