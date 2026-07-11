// ==VENDORED from claude-remote-3rd/codex-broker/src/mcp/tools.mjs; regenerate via plugins/codex-subagent/scripts/sync-core.mjs; edit the source, not this copy ==END==
/**
 * tools.mjs — the 10 codex_* MCP tool definitions over an McpCodexManager.
 *
 * Kept transport-free: each tool is { name, description, params, handler } where
 * `params` is a plain descriptor (server.mjs maps it to a zod inputSchema at
 * registration, keeping this module $0-testable without the MCP SDK). Handlers
 * translate manager results into MCP `{ content:[{ type:"text", text }] }` and
 * surface manager failures LOUDLY as text rather than hanging or swallowing.
 */

const STR = (description, { required = false, enumValues } = {}) => ({ type: "string", required, description, ...(enumValues ? { enum: enumValues } : {}) });
const OBJ = (description) => ({ type: "object", required: false, description });
const BOOL = (description) => ({ type: "boolean", required: false, description });
const NUM = (description) => ({ type: "number", required: false, description });

function text(t) {
  return { content: [{ type: "text", text: t }] };
}

/** Build the 10 tools bound to a manager. */
export function codexTools(manager) {
  return [
    {
      name: "codex_start",
      description:
        "Open a private, task-scoped codex subagent (a thread on this session's codex app-server; spawned lazily on the first call). Returns a handle you drive with codex_send/poll/answer/interrupt/stop. Codex must be configured/usable out of band (login or a working model_provider); the plugin does not check — a misconfigured codex surfaces its own error on the first turn.",
      params: {
        cwd: STR("Working directory for the codex worker (defaults to the session cwd)."),
        model: STR("Optional model override."),
        model_provider: STR("Optional model provider override."),
        service_tier: STR("Optional service tier."),
        sandbox: STR("Thread sandbox mode.", { enumValues: ["read-only", "workspace-write", "danger-full-access"] }),
        approval_policy: STR("Optional approval policy (e.g. on-request, never)."),
        base_instructions: STR("Replace codex's built-in system prompt for this thread (the worker's 'soul'). Use to give codex a specific persona/instructions; omit to keep codex's default."),
        developer_instructions: STR("APPEND developer instructions on top of the base system prompt (not a replacement)."),
        personality: STR("Optional built-in personality preset.", { enumValues: ["none", "friendly", "pragmatic"] }),
        permissions: STR("Optional named permission profile id (mutually exclusive with sandbox)."),
        config: OBJ("Optional codex config overrides (free-form map, e.g. reasoning effort)."),
        thread_options: OBJ("Escape hatch: extra native thread/start fields (e.g. runtimeWorkspaceRoots, environments, approvalsReviewer). First-class params override these; internal/test fields are dropped."),
        keep_alive: BOOL("Keep this handle alive: exempt it from the watchdog's idle auto-reap and unattended-turn interrupt (for a handle you intend to detach and re-dispatch later, or a keep_alive codex_spawn). Default false."),
        push: BOOL("Per-handle master switch for server-initiated push over `notifications/claude/channel`: when on, this handle pushes codex output to you in real time (a reliable primary channel inline — you don't have to poll blindly). What the push carries is set by push_body/push_filter (defaults: the codex assistant body, filtered to ⟦to-claude⟧-tagged messages). Defaults to the PUSH_NUDGES plugin option. Only effective for a handle driven INLINE in the main session — a driver subagent / a subagent-issued codex_spawn shares the top-level stdout and can't receive its own push (its frames land on the top-level session)."),
        push_body: BOOL("Whether server-initiated pushes carry the codex assistant body (default PUSH_BODY plugin option, true). false = wake-nudge only; the body is still available via codex_poll."),
        push_filter: STR("Which codex assistant messages trigger a push: 'all' (every mid-turn message — noisiest, watch codex live), 'tagged' (default; only messages codex prefixes with ⟦to-claude⟧ — directed fire-and-forget), 'gated-only' (only approval gates push; body via poll).", { enumValues: ["all", "tagged", "gated-only"] }),
        label: STR("Optional stable handle id to assign yourself (for abort recovery / deterministic re-dispatch of a kept handle); defaults to an auto-minted codex_N. Must be unique among open handles.")
      },
      handler: async (a = {}) => {
        try {
          const r = await manager.start(a);
          return text(`codex handle ${r.handle} started (thread ${r.thread_id}). Drive it with codex_send/codex_poll/codex_answer; end with codex_stop.`);
        } catch (error) {
          return text(`[codex_start failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "codex_send",
      description:
        "Send text to a codex handle. If the worker is idle it starts a new turn; if a turn is running it STEERS it mid-flight (turn/steer). Then codex_poll for output.",
      params: {
        handle: STR("The codex handle from codex_start.", { required: true }),
        text: STR("The instruction / message to inject.", { required: true })
      },
      handler: async (a = {}) => {
        try {
          const r = await manager.send(a.handle, a.text);
          if (r.status === "deferred") return text(`[deferred] ${r.detail}`);
          if (r.status === "error") return text(`[codex_send failed] ${r.detail}`);
          return text(`sent (turn ${r.turn_id ?? "?"}). codex_poll for output.`);
        } catch (error) {
          return text(`[codex_send failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "codex_poll",
      description:
        "Drain new output from a codex handle since the last poll: assistant messages, turn lifecycle, token pressure, and any requires-action gates (answer those with codex_answer). Open gates re-surface until answered.",
      params: { handle: STR("The codex handle from codex_start.", { required: true }) },
      handler: async (a = {}) => {
        try {
          const events = manager.poll(a.handle);
          return text(formatEvents(events));
        } catch (error) {
          return text(`[codex_poll failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "codex_answer",
      description:
        "Answer a requires-action gate a codex handle raised (from codex_poll), by its stable gate_id. decision approve|decline; for a user-input gate pass structured `input` keyed by the question ids in the gate's schema.",
      params: {
        handle: STR("The codex handle.", { required: true }),
        gate_id: STR("The stable gate id from codex_poll (e.g. g1).", { required: true }),
        decision: STR("approve or decline.", { required: true, enumValues: ["approve", "decline"] }),
        input: OBJ("Optional structured answer for user-input gates: { [questionId]: string[] }.")
      },
      handler: async (a = {}) => {
        try {
          const r = manager.answer(a.handle, a.gate_id, a.decision, a.input);
          if (r.ok) return text(`gate ${a.gate_id} answered (${a.decision}).`);
          if (r.reason === "expired") return text(`gate ${a.gate_id} already resolved/expired (a safe default was applied); the turn has moved on.`);
          return text(`gate ${a.gate_id} is not open (unknown or already answered).`);
        } catch (error) {
          return text(`[codex_answer failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "codex_interrupt",
      description: "Interrupt (cancel) the active turn on a codex handle without ending the thread. The handle stays usable for the next codex_send.",
      params: { handle: STR("The codex handle.", { required: true }) },
      handler: async (a = {}) => {
        try {
          await manager.interrupt(a.handle);
          return text(`interrupted the active turn on ${a.handle}.`);
        } catch (error) {
          return text(`[codex_interrupt failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "codex_stop",
      description: "End a codex handle's task-scoped thread (the shared app-server survives for other/future handles). Frees the slot.",
      params: { handle: STR("The codex handle.", { required: true }) },
      handler: async (a = {}) => {
        try {
          const r = await manager.stop(a.handle);
          if (r.ok) return text(`codex handle ${a.handle} stopped (thread closed; app-server still running for other handles).`);
          return text(`codex handle ${a.handle} is not open (unknown or already stopped).`);
        } catch (error) {
          return text(`[codex_stop failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "codex_list",
      description: "List the open codex handles (handle id, thread_id, status idle/running/gated, turn age, open gates, idle time). Use it to find a handle whose id you've lost (e.g. a driver subagent that died) so you can codex_stop it.",
      params: {},
      handler: async () => {
        try {
          const rows = manager.list();
          if (!rows || rows.length === 0) return text("(no open codex handles)");
          return text(rows.map(formatHandleRow).join("\n"));
        } catch (error) {
          return text(`[codex_list failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "codex_resume",
      description:
        "Reattach a PERSISTED codex thread and drive it as a new handle — durable resume across an app-server restart or a new session (e.g. a driver subagent continuing a long thread). Address the thread by its `thread_id`, OR by a durable `label` you assigned on a prior codex_start/codex_resume (the label->thread registry survives restarts / new sessions, so you needn't remember the thread_id). Labels are namespaced per session: a bare `label` resolves your own session first, then across sessions — if the same label exists in MULTIPLE sessions it fails with an ambiguity error (pass `owner_sid` or `thread_id` to disambiguate; it NEVER silently picks one). Returns a handle you drive with codex_send/poll. Note: restores the conversation CONTEXT, not an in-flight turn; the thread must be under the same CODEX_HOME its rollout was written to.",
      params: {
        thread_id: STR("The codex thread_id to resume (from a prior codex_start/codex_list). Optional — supply thread_id OR label (at least one)."),
        label: STR("A durable label to resume by (assigned on a prior codex_start/codex_resume). Resolved via the label->thread registry (own session first, then across sessions; ambiguous across sessions -> error). Also becomes the resumed handle's id. Supply thread_id OR label (at least one)."),
        owner_sid: STR("Optional session id that owns the label — resolves the label strictly from that session's registry (disambiguates a label used in multiple sessions)."),
        keep_alive: BOOL("Keep the resumed handle alive (exempt from the watchdog's idle-reap / unattended interrupt)."),
        push: BOOL("Per-handle master switch for server-initiated push over `notifications/claude/channel` on the resumed handle (reliable primary channel inline — real-time codex output without blind polling; push_body/push_filter set what it carries). Defaults to the PUSH_NUDGES plugin option. Only effective inline in the main session (a driver subagent can't receive its own push)."),
        push_body: BOOL("Whether server-initiated pushes carry the codex assistant body (default PUSH_BODY plugin option, true). false = wake-nudge only; the body is still available via codex_poll."),
        push_filter: STR("Which codex assistant messages trigger a push: 'all' (every mid-turn message — noisiest, watch codex live), 'tagged' (default; only messages codex prefixes with ⟦to-claude⟧ — directed fire-and-forget), 'gated-only' (only approval gates push; body via poll).", { enumValues: ["all", "tagged", "gated-only"] })
      },
      handler: async (a = {}) => {
        try {
          const r = await manager.resume(a);
          return text(`codex handle ${r.handle} resumed (thread ${r.thread_id}). Drive it with codex_send/codex_poll; end with codex_stop.`);
        } catch (error) {
          return text(`[codex_resume failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "codex_spawn",
      description:
        "Spawn a DISTILLED codex turn and return a handle IMMEDIATELY (async — never blocks): run `prompt` in a private worker, keeping the intermediate reasoning/delta noise out of your context. Collect the distilled final result with codex_await(handle), or receive it via a pushed completion frame. If codex hits an approval gate it is PINNED and surfaced to you (never auto-declined) — answer it with codex_answer, then codex_await. Pass an existing idle `handle` to run a distilled CONTINUATION turn on it. For raw interactive steering use codex_send; for autonomous non-interactive work pass approval_policy=\"never\" + a tight sandbox.",
      params: {
        prompt: STR("The task/instruction for the codex worker.", { required: true }),
        handle: STR("Optional: run a distilled continuation turn on this EXISTING idle handle (from a prior codex_spawn/codex_start) instead of opening a new one. A busy handle -> immediate error (codex_send to steer, codex_await to wait)."),
        keep_alive: BOOL("Keep the handle alive after completion (reapMode until-stop) for iteration/debug; default false = reaped after completion. Default false."),
        label: STR("Optional durable label to assign (re-attachable via codex_resume after the handle is reaped). Strongly recommended."),
        push_filter: STR("Which codex assistant messages push mid-turn: 'gated-only' (default; only completion/gate frames), 'tagged' (⟦to-claude⟧-prefixed), 'all' (every message).", { enumValues: ["all", "tagged", "gated-only"] }),
        timeout_ms: NUM("Background turn hard upper bound / app-server-death backstop (default 600000; a pinned gate is exempt)."),
        cwd: STR("Working directory (defaults to the session cwd)."),
        model: STR("Optional model override."),
        sandbox: STR("Thread sandbox mode.", { enumValues: ["read-only", "workspace-write", "danger-full-access"] }),
        approval_policy: STR("Approval policy (use \"never\" for autonomous non-interactive work)."),
        base_instructions: STR("Replace codex's built-in system prompt (the worker's 'soul')."),
        developer_instructions: STR("APPEND developer instructions on top of the base prompt."),
        personality: STR("Optional personality preset.", { enumValues: ["none", "friendly", "pragmatic"] }),
        permissions: STR("Optional named permission profile id (mutually exclusive with sandbox)."),
        config: OBJ("Optional codex config overrides (free-form map)."),
        thread_options: OBJ("Escape hatch for extra native thread/start fields.")
      },
      handler: async (a = {}) => {
        try {
          const r = await manager.spawn(a);
          return text(`codex handle ${r.handle} spawned (thread ${r.thread_id}); status=${r.status}. Collect the distilled result with codex_await("${r.handle}"), or watch for the pushed completion frame.`);
        } catch (error) {
          return text(`[codex_spawn failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "codex_await",
      description:
        "Block up to attach_timeout_ms for a codex_spawn handle's in-flight distilled turn to finish, and return its distilled final message. Idle (no in-flight distilled turn) returns immediately (snapshot or {status:idle}); an open gate returns {status:'gated'} for you to codex_answer. TaskOutput-equivalent.",
      params: {
        handle: STR("The codex handle from codex_spawn.", { required: true }),
        attach_timeout_ms: NUM("Max ms to block on an in-flight distilled turn (default 30000).")
      },
      handler: async (a = {}) => {
        try {
          return text(formatAwait(await manager.await(a.handle, a.attach_timeout_ms)));
        } catch (error) {
          return text(`[codex_await failed] ${errMsg(error)}`);
        }
      }
    }
  ];
}

function errMsg(error) {
  return String(error?.message ?? error);
}

function formatHandleRow(h) {
  const secs = (ms) => (ms == null ? "?" : Math.round(ms / 1000));
  const age = h.status === "idle" ? "" : ` turn-age=${secs(h.turn_age_ms)}s`;
  const gates = h.open_gates > 0 ? ` open-gates=${h.open_gates}` : "";
  return `${h.handle} [${h.status}] thread=${h.thread_id ?? "?"}${age}${gates} idle=${secs(h.last_activity_ms)}s`;
}

function formatEvents(events) {
  if (!events || events.length === 0) return "(no new events)";
  return events.map(formatEvent).join("\n");
}

/**
 * Render a codex_await result union: {status, text?, from_turn?, tokens?, errors?, gate_id?, action?, prompt?}.
 * (manager.await returns the stub error until Task 3; this renders the eventual shapes.)
 */
function formatAwait(r) {
  if (!r || typeof r !== "object") return "(no await result)";
  const status = r.status ?? "unknown";
  if (status === "gated") {
    return `[codex_await gated] gate ${r.gate_id ?? "?"} ${r.action ?? ""}: ${r.prompt ?? ""}\n  -> codex_answer(handle="${r.handle ?? "?"}", gate_id="${r.gate_id ?? "?"}", decision="approve"|"decline") then codex_await again to collect.`;
  }
  if (status === "running") {
    return `[codex_await running] the distilled turn is still in flight — call codex_await again to keep waiting.`;
  }
  if (status === "idle") {
    return `[codex_await idle] no in-flight distilled turn and no finalized snapshot on this handle — use codex_poll for raw output, or codex_spawn to start a distilled turn.`;
  }
  // completed | completed-with-errors | connection-dead (partial snapshot)
  const errs = r.errors && r.errors.length ? `\n[await errors] ${r.errors.join(" | ")}` : "";
  const foot = `\n\n[codex_await] status=${status}${r.from_turn ? ` from_turn=${r.from_turn}` : ""}${r.tokens ? ` tokens=${r.tokens.total ?? "?"}/${r.tokens.context_window ?? "?"}` : ""}`;
  return (r.text || "(codex produced no assistant message)") + errs + foot;
}

function formatEvent(e) {
  switch (e.kind) {
    case "message":
      return `[message] ${e.text ?? ""}`;
    case "turn-started":
      return `[turn started] ${e.turnId ?? ""}`;
    case "turn-completed":
      return `[turn ${e.status ?? "completed"}] ${e.turnId ?? ""}`;
    case "token-usage":
      return `[tokens] ${e.total ?? "?"}/${e.contextWindow ?? "?"}`;
    case "compacted":
      return "[context compacted]";
    case "error":
      return `[error] ${e.message ?? ""}`;
    case "requires-action": {
      const schema = e.schema ? ` schema=${JSON.stringify(e.schema)}` : "";
      return `[gate ${e.gate_id}${e.open ? " (open)" : ""}] ${e.action_type}: ${e.prompt ?? ""}${schema}\n  -> answer with codex_answer(gate_id="${e.gate_id}", decision="approve"|"decline"${e.action_type === "user-input" ? ", input={...}" : ""})`;
    }
    case "dropped":
      return `[dropped ${e.count} older event(s) — buffer overflow]`;
    case "near-cap":
      return `[near-cap] output backlog ${e.backlog}/${e.cap} — poll more often, or older events will start dropping`;
    case "stale": {
      const mins = (ms) => (ms == null ? "?" : Math.round(ms / 60000));
      if (e.reason === "runaway")
        return `[stale] no poll for ~${mins(e.idle_ms)}m on a turn running ~${mins(e.turn_ms)}m — interrupted it (unattended upper bound). codex_send to continue or codex_stop.`;
      if (e.reason === "idle")
        return `[stale] this handle has been idle (no turn, no gate) and untouched for ~${mins(e.idle_ms)}m — codex_stop it if you're done (an un-stopped handle holds a slot), or codex_send to reuse it.`;
      return `[stale] no poll for ~${mins(e.idle_ms)}m while a turn is running — poll to keep watching, or codex_stop to end it (an un-stopped handle keeps billing).`;
    }
    case "turn-stalled":
      return `[turn-stalled] this turn has been running ~${e.turn_ms == null ? "?" : Math.round(e.turn_ms / 60000)}m and hasn't completed — codex_interrupt if it looks wedged, or keep polling.`;
    case "connection-dead":
      return `[connection dead] ${e.detail ?? ""}`;
    default:
      return `[${e.kind}] ${JSON.stringify(e)}`;
  }
}
