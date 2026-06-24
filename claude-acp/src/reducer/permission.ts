import { toolInfoFromToolUse } from "./tools.ts";

/** A permission suggestion the SDK passes alongside a can_use_tool callback. */
export interface PermissionSuggestion {
  type: string; // setMode | addDirectories | addRules | ...
  behavior?: string;
  rules?: Array<{ toolName: string; ruleContent?: string }>;
  directories?: string[];
  [k: string]: unknown;
}

export interface PermissionOption {
  kind: "allow_always" | "allow_once" | "reject_once";
  name: string;
  optionId: string;
}

export interface PermissionRequest {
  options: PermissionOption[];
  sessionId: string;
  toolCall: {
    toolCallId: string;
    rawInput: Record<string, unknown>;
    title: string;
    kind: string;
    content: unknown[];
    locations?: unknown[];
  };
}

export interface PermissionRequestInput {
  toolName: string;
  toolInput: Record<string, unknown>;
  toolUseId: string;
  sessionId: string;
  suggestions?: PermissionSuggestion[];
  cwd?: string;
}

/** The "Always Allow" option label, derived from the SDK's permission suggestions. */
export function describeAlwaysAllow(
  suggestions: PermissionSuggestion[] | undefined,
  toolName: string,
): string {
  if (!suggestions || suggestions.length === 0) {
    return `Always Allow all ${toolName}`;
  }
  const ruleLabels: string[] = [];
  const directories: string[] = [];
  for (const update of suggestions) {
    if (update.type === "addRules" && update.behavior === "allow") {
      for (const rule of update.rules ?? []) {
        ruleLabels.push(
          rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : `all ${rule.toolName}`,
        );
      }
    } else if (update.type === "addDirectories") {
      directories.push(...(update.directories ?? []));
    }
  }
  const parts: string[] = [];
  if (ruleLabels.length > 0) {
    parts.push(ruleLabels.join(", "));
  }
  if (directories.length > 0) {
    parts.push(`access to ${directories.join(", ")}`);
  }
  if (parts.length === 0) {
    return `Always Allow all ${toolName}`;
  }
  return `Always Allow ${parts.join(" and ")}`;
}

/**
 * Map a can_use_tool callback to the ACP `session/request_permission` params. The
 * default (non-bypass) path offers allow_always / allow_once / reject_once with a
 * tool-call preview — matching the stock adapter's options exactly.
 */
export function buildPermissionRequest(input: PermissionRequestInput): PermissionRequest {
  const info = toolInfoFromToolUse({ name: input.toolName, input: input.toolInput }, input.cwd);
  return {
    options: [
      {
        kind: "allow_always",
        name: describeAlwaysAllow(input.suggestions, input.toolName),
        optionId: "allow_always",
      },
      { kind: "allow_once", name: "Allow", optionId: "allow" },
      { kind: "reject_once", name: "Reject", optionId: "reject" },
    ],
    sessionId: input.sessionId,
    toolCall: {
      toolCallId: input.toolUseId,
      rawInput: input.toolInput,
      title: info.title,
      kind: info.kind,
      content: info.content,
      locations: info.locations,
    },
  };
}

/** Client's permission decision (the outcome of session/request_permission). */
export type PermissionOutcome =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" }
  | undefined;

/** What the SDK canUseTool callback must return. */
export type CanUseToolResult =
  | { behavior: "allow"; updatedInput: Record<string, unknown>; updatedPermissions?: unknown[] }
  | { behavior: "deny"; message: string };

/**
 * Map the client's permission outcome back to the SDK canUseTool return.
 * Cancelled/aborted throws (the turn cancels), `allow` allows, `allow_always`
 * allows and persists rules, anything else denies.
 */
export function mapPermissionOutcome(
  outcome: PermissionOutcome,
  toolName: string,
  toolInput: Record<string, unknown>,
  suggestions?: PermissionSuggestion[],
): CanUseToolResult {
  if (!outcome || outcome.outcome === "cancelled") {
    throw new Error("Tool use aborted");
  }
  if (outcome.outcome === "selected" && outcome.optionId === "allow") {
    return { behavior: "allow", updatedInput: toolInput };
  }
  if (outcome.outcome === "selected" && outcome.optionId === "allow_always") {
    return {
      behavior: "allow",
      updatedInput: toolInput,
      updatedPermissions: suggestions ?? [
        { type: "addRules", rules: [{ toolName }], behavior: "allow", destination: "session" },
      ],
    };
  }
  return { behavior: "deny", message: "User refused permission to run tool" };
}
