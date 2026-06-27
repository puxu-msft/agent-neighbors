import type { ClaudeSubagentMeta } from "../meta-schema.ts";

/**
 * Decode the subagent provenance (gap 5) on a tool_call/tool_call_update that came
 * from inside a Task subagent. Lets an enhanced client group the tool call under its
 * parent Task (`parentToolUseId`) and label it by `agentType`. The subagent's prose
 * is not a separate frame — it rides in the Task tool_result under
 * `_meta.claudeCode.content` (decode with `decodeContentMeta`).
 */
export function decodeSubagentMeta(frame: unknown): ClaudeSubagentMeta | undefined {
  const subagent = (
    frame as { _meta?: { claudeCode?: { subagent?: ClaudeSubagentMeta } } } | null
  )?._meta?.claudeCode?.subagent;
  return subagent && typeof subagent.parentToolUseId === "string" ? subagent : undefined;
}

/** Whether a frame is a tool call that originated inside a subagent. */
export function isSubagentFrame(frame: unknown): boolean {
  return decodeSubagentMeta(frame) !== undefined;
}
