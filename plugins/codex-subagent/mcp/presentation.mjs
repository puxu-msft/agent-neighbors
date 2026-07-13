// ==VENDORED from claude-remote-3rd/codex-broker/src/mcp/presentation.mjs; regenerate via plugins/codex-subagent/scripts/sync-core.mjs; edit the source, not this copy ==END==
const EMPTY_TURN = "?";

export function escapePresentation(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function attr(name, value) {
  return `${name}="${escapePresentation(value ?? "?")}"`;
}

function attrs(entries) {
  return entries.filter(([, value]) => value !== undefined && value !== null && value !== "").map(([name, value]) => attr(name, value)).join(" ");
}

function codexBlock(handle, inner) {
  return `<codex ${attr("handle", handle)}>\n${inner}\n</codex>`;
}

function taggedBlock(tag, attributes, lines = []) {
  const renderedAttrs = attrs(attributes);
  const open = renderedAttrs ? `<${tag} ${renderedAttrs}>` : `<${tag}>`;
  const body = lines.filter((line) => line !== undefined && line !== null && line !== "").join("\n");
  return body ? `${open}\n${body}\n</${tag}>` : `${open}</${tag}>`;
}

function turnOf(value = {}) {
  return value.from_turn ?? value.turn_id ?? value.turnId ?? value.turn ?? EMPTY_TURN;
}

function statusLines(status) {
  const categories = Array.isArray(status.categories) ? status.categories.join(",") : status.categories;
  return [
    status.thread_id != null ? `thread=${escapePresentation(status.thread_id)}` : null,
    categories != null ? `categories=${escapePresentation(categories)}` : null,
    status.open_gates != null ? `open_gates=${escapePresentation(status.open_gates)}` : null,
    status.gate_id != null ? `gate_id=${escapePresentation(status.gate_id)}` : null,
    (status.action ?? status.action_type) != null ? `action=${escapePresentation(status.action ?? status.action_type)}` : null,
    status.prompt != null ? `prompt=${escapePresentation(status.prompt)}` : null,
    status.schema != null ? `schema=${escapePresentation(JSON.stringify(status.schema))}` : null,
    status.turn_age_ms != null ? `turn_age_ms=${escapePresentation(status.turn_age_ms)}` : null,
    status.last_activity_ms != null ? `last_activity_ms=${escapePresentation(status.last_activity_ms)}` : null
  ];
}

export function formatPresentationStatus(status = {}, { change } = {}) {
  if (!status || typeof status !== "object") return "<codex handle=\"?\">\n<status state=\"unknown\" turn=\"?\"></status>\n</codex>";
  const inner = taggedBlock("status", [
    ["state", status.status ?? "unknown"],
    ["turn", turnOf(status)],
    ["change", change ?? status.change],
    ["mode", status.mode]
  ], statusLines(status));
  return codexBlock(status.handle ?? "?", inner);
}

export function formatPresentationEvent(handle, event = {}) {
  const eventId = event.seq ?? event.id ?? "?";
  const turn = turnOf(event);
  const category = event.category ?? (event.kind === "completion" ? "completion" : event.kind);
  switch (category) {
    case "message":
      return codexBlock(handle, taggedBlock("message", [["id", eventId], ["turn", turn]], [escapePresentation(event.text)]));
    case "text":
      return codexBlock(handle, taggedBlock("text", [["id", eventId], ["turn", turn]], [escapePresentation(event.text)]));
    case "completion":
      return formatPresentationCompletion({ handle, ...event });
    case "gate":
    case "requires-action":
      return formatPresentationGate({ handle, ...event });
    default:
      return formatPresentationLifecycle(handle, event);
  }
}

export function formatPresentationGate(payload = {}, { nudge = false } = {}) {
  const turn = turnOf(payload);
  const lines = nudge
    ? ["wake-only: run ll_poll to inspect and answer this gate"]
    : [
        payload.prompt != null ? escapePresentation(payload.prompt) : null,
        payload.schema != null ? `schema=${escapePresentation(JSON.stringify(payload.schema))}` : null,
        `answer_with=ll_answer gate_id=${escapePresentation(payload.gate_id ?? "?")} decision=approve|decline${payload.action_type === "user-input" ? " input={...}" : ""}`
      ];
  const inner = taggedBlock("gate", [
    ["id", payload.gate_id ?? payload.id ?? "?"],
    ["turn", turn],
    ["action", payload.action_type],
    ["state", payload.open === false ? "closed" : "open"],
    ["delivery", nudge ? "nudge" : "body"]
  ], lines);
  return codexBlock(payload.handle ?? "?", inner);
}

export function formatPresentationCompletion(payload = {}) {
  const errors = Array.isArray(payload.errors) ? payload.errors : [];
  const refs = Array.isArray(payload.message_refs) ? payload.message_refs : [];
  const tokens = payload.tokens && typeof payload.tokens === "object" ? payload.tokens : null;
  const body = String(payload.text ?? "");
  const lines = [];
  if (body) lines.push(escapePresentation(body));
  else if (refs.length > 0) lines.push("This turn's delivery is in the message blocks above.");
  else lines.push("No text or directed message was produced for this turn.");
  if (refs.length > 0) lines.push(`<message_refs>${refs.map(escapePresentation).join(",")}</message_refs>`);
  if (errors.length > 0) lines.push(`<errors>${errors.map(escapePresentation).join(" | ")}</errors>`);
  const inner = taggedBlock("completion", [
    ["id", payload.seq ?? payload.id ?? "?"],
    ["turn", turnOf(payload)],
    ["status", payload.status ?? "completed"],
    ["thread", payload.thread_id],
    ["tokens_total", tokens?.total],
    ["context_window", tokens?.context_window ?? tokens?.contextWindow],
    ["errors", errors.length]
  ], lines);
  return codexBlock(payload.handle ?? "?", inner);
}

export function formatPresentationBody(payload = {}) {
  const tag = payload.category === "text" || payload.reason === "text" ? "text" : "message";
  const hint = payload.truncated ? "\n[truncated: run ll_poll for the full body]" : "";
  const inner = taggedBlock(tag, [
    ["id", payload.seq ?? "?"],
    ["turn", turnOf(payload)],
    ["thread", payload.thread_id],
    ["truncated", payload.truncated === true ? "true" : null]
  ], [`${escapePresentation(payload.text)}${hint}`]);
  return codexBlock(payload.handle ?? "?", inner);
}

export function formatPresentationNudge(payload = {}) {
  if (payload.reason === "gate") return formatPresentationGate(payload, { nudge: true });
  if (payload.reason === "turn-completed") {
    const inner = taggedBlock("completion", [
      ["id", payload.seq ?? "?"],
      ["turn", turnOf(payload)],
      ["thread", payload.thread_id],
      ["delivery", "nudge"]
    ], ["wake-only: run ll_poll for the full completion"]);
    return codexBlock(payload.handle ?? "?", inner);
  }
  const inner = taggedBlock("status", [
    ["state", payload.reason ?? "changed"],
    ["turn", turnOf(payload)],
    ["delivery", "nudge"]
  ], ["wake-only: run ll_poll for details"]);
  return codexBlock(payload.handle ?? "?", inner);
}

function formatPresentationLifecycle(handle, event) {
  const kind = event.kind ?? "unknown";
  const lines = [];
  if (kind === "token-usage") lines.push(`tokens=${escapePresentation(event.total ?? "?")}/${escapePresentation(event.contextWindow ?? "?")}`);
  else if (kind === "error") lines.push(escapePresentation(event.message ?? "codex error"));
  else if (kind === "compacted") lines.push("context compacted");
  else if (kind === "connection-dead") lines.push(escapePresentation(event.detail));
  else if (kind === "dropped") lines.push(`dropped=${escapePresentation(event.count ?? 0)} older events; buffer overflow`);
  else if (kind === "near-cap") lines.push(`backlog=${escapePresentation(event.backlog ?? "?")}/${escapePresentation(event.cap ?? "?")}; poll more often`);
  else if (kind === "stale") lines.push(`reason=${escapePresentation(event.reason ?? "unknown")} idle_ms=${escapePresentation(event.idle_ms ?? "?")} turn_ms=${escapePresentation(event.turn_ms ?? "?")}`);
  else if (kind === "turn-stalled") lines.push(`turn_ms=${escapePresentation(event.turn_ms ?? "?")}; consider ll_interrupt or continue polling`);
  else if (kind === "turn-started") lines.push("turn state changed to running");
  else if (kind === "turn-completed") lines.push(`turn state changed to ${escapePresentation(event.status ?? "completed")}`);
  else lines.push(escapePresentation(JSON.stringify(event)));
  const inner = taggedBlock("status", [["state", kind], ["turn", turnOf(event)], ["id", event.seq]], lines);
  return codexBlock(handle, inner);
}
