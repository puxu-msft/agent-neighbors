import type { ClaudeContentMeta } from "../meta-schema.ts";

/**
 * Decode the structured tool-result content (gap 11) the agent passes through
 * losslessly under `_meta.claudeCode.content`. The native `rawOutput` text is the
 * neutral floor; this is the enhanced, structured copy. `result` is the raw
 * per-tool `*Output` object — a consumer interprets it by `tool`.
 */
export function decodeContentMeta(frame: unknown): ClaudeContentMeta | undefined {
  const content = (frame as { _meta?: { claudeCode?: { content?: ClaudeContentMeta } } } | null)
    ?._meta?.claudeCode?.content;
  return content && typeof content.tool === "string" ? content : undefined;
}

/** Pull the human-readable body out of a known structured result, if present. */
export function contentResultText(content: ClaudeContentMeta): string | undefined {
  const result = content.result as { result?: unknown; stdout?: unknown } | null;
  if (result && typeof result === "object") {
    if (typeof result.result === "string") {
      return result.result; // WebFetch / WebSearch `.result`
    }
    if (typeof result.stdout === "string") {
      return result.stdout; // Bash `.stdout`
    }
  }
  return undefined;
}
