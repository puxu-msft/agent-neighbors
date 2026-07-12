/**
 * message-text-split-contract — Phase 1 categorization: agentMessage splits by
 * sentinel into CATEGORY.MESSAGE (directed, tagged) vs CATEGORY.TEXT (untagged
 * work narration). Also asserts CATEGORY.COMPLETION/TEXT constants exist.
 *
 * Run: node scenarios/message-text-split-contract.mjs
 */
import assert from "node:assert";
import { normalizeNotification, categoryFor, CATEGORY, CLAUDE_SENTINEL } from "../src/codex/events.mjs";
// 带 sentinel → message
{
  const e = normalizeNotification({ method: "item/completed", params: { item: { type: "agentMessage", text: `${CLAUDE_SENTINEL} hi supervisor` } } });
  assert.equal(categoryFor(e), CATEGORY.MESSAGE, "sentinel-tagged → message");
}
// 不带 sentinel → text
{
  const e = normalizeNotification({ method: "item/completed", params: { item: { type: "agentMessage", text: "plain work narration" } } });
  assert.equal(categoryFor(e), CATEGORY.TEXT, "untagged agentMessage → text");
}
// completion 类别常量存在
assert.equal(CATEGORY.COMPLETION, "completion");
assert.equal(CATEGORY.TEXT, "text");
console.log("message-text-split-contract: OK");
