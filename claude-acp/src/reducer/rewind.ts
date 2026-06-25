/**
 * Resolve a client-cited ACP messageId to the SDK message uuid that the Agent
 * SDK's fork/rewind levers key on (gap 8). The `messageIdToUuid` map is populated
 * by the reducer on every assistant message (`reduce.ts` handleAssistant) and
 * persists across a session's prompts. Returns the uuid, or undefined if the id is
 * unknown to this session's map (the caller may then backfill from
 * `getSessionMessages` and retry, or return an ACP resourceNotFound error).
 *
 * Pure + unit-testable; the `messageId` keys are the Anthropic `msg_…` ids the
 * client sees on `agent_message_chunk`/`agent_thought_chunk` frames.
 */
export function resolveRewindUuid(
  messageIdToUuid: ReadonlyMap<string, string>,
  messageId: string,
): string | undefined {
  return messageIdToUuid.get(messageId);
}
