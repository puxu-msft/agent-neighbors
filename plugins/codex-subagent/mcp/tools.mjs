// ==VENDORED from claude-remote-3rd/codex-broker/src/mcp/tools.mjs; regenerate via plugins/codex-subagent/scripts/sync-core.mjs; edit the source, not this copy ==END==
/**
 * tools.mjs — the 13 MCP tool definitions over an McpCodexManager: 11 low-level
 * `ll_*` primitives (the full parameter surface) + 2 transitional high-level bare-named tools
 * `spawn`/`await` (a trimmed async-delegation face over the same manager).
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
const STR_ARRAY = (description) => ({ type: "array", items: "string", required: false, description });

function text(t) {
  return { content: [{ type: "text", text: t }] };
}

/** Build the Phase-5 surface: 11 ll_* primitives plus transitional spawn + await. */
export function codexTools(manager) {
  return [
    {
      name: "ll_open",
      description:
        "Open a private, task-scoped codex subagent (a thread on this session's codex app-server; spawned lazily on the first call). Returns a handle you drive with ll_send/ll_poll/ll_answer/ll_interrupt/ll_stop. Codex must be configured/usable out of band (login or a working model_provider); the plugin does not check — a misconfigured codex surfaces its own error on the first turn.",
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
        keep_alive: BOOL("Keep this handle alive: exempt it from the watchdog's idle auto-reap and unattended-turn interrupt (for a handle you intend to detach and re-dispatch later, or a keep_alive spawn). Default false."),
        reap_mode: STR("Post-completion reap policy for this handle.", { enumValues: ["until-stop", "after-completion"] }),
        ingest_categories: STR_ARRAY("Restrict which event categories this handle ingests/buffers internally (omit = all)."),
        push_categories: STR_ARRAY("Which event categories trigger a server push for this handle (omit = none beyond the default push_filter behavior)."),
        push: BOOL("Per-handle master switch for server-initiated push over `notifications/claude/channel`: when on, this handle pushes codex output to you in real time (a reliable primary channel inline — you don't have to poll blindly). What the push carries is set by push_body/push_filter (defaults: the codex assistant body, filtered to ⟦to-claude⟧-tagged messages). Defaults to the PUSH_NUDGES plugin option. Only effective for a handle driven INLINE in the main session — a driver subagent / a subagent-issued spawn shares the top-level stdout and can't receive its own push (its frames land on the top-level session)."),
        push_body: BOOL("Whether server-initiated pushes carry the codex assistant body (default PUSH_BODY plugin option, true). false = wake-nudge only; the body is still available via ll_poll."),
        push_filter: STR("Which codex assistant messages trigger a push: 'all' (every mid-turn message — noisiest, watch codex live), 'tagged' (default; only messages codex prefixes with ⟦to-claude⟧ — directed fire-and-forget), 'gated-only' (only approval gates push; body via poll).", { enumValues: ["all", "tagged", "gated-only"] }),
        label: STR("Optional stable handle id to assign yourself (for abort recovery / deterministic re-dispatch of a kept handle); defaults to an auto-minted codex_N. Must be unique among open handles.")
      },
      handler: async (a = {}) => {
        try {
          const r = await manager.start(a);
          return text(`codex handle ${r.handle} started (thread ${r.thread_id}). Drive it with ll_send/ll_poll/ll_answer; end with ll_stop.`);
        } catch (error) {
          return text(`[ll_open failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "ll_send",
      description:
        "Send text to a codex handle. If the worker is idle it starts a new turn; if a turn is running it STEERS it mid-flight (turn/steer). Then ll_poll for output.",
      params: {
        handle: STR("The codex handle from ll_open.", { required: true }),
        text: STR("The instruction / message to inject.", { required: true })
      },
      handler: async (a = {}) => {
        try {
          const r = await manager.send(a.handle, a.text);
          if (r.status === "deferred") return text(`[deferred] ${r.detail}`);
          if (r.status === "error") return text(`[ll_send failed] ${r.detail}`);
          return text(`sent (turn ${r.turn_id ?? "?"}). ll_poll for output.`);
        } catch (error) {
          return text(`[ll_send failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "ll_poll",
      description:
        "Drain new output from a codex handle using its persistent ll_recv_mode categories. Pure pull: it does not change mode. Warning: switching this shared handle to pull with ll_recv_mode stops push for every role sharing it.",
      params: {
        handle: STR("The codex handle from ll_open.", { required: true })
      },
      handler: async (a = {}) => {
        try {
          const events = manager.poll(a.handle);
          return text(formatEvents(events));
        } catch (error) {
          return text(`[ll_poll failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "ll_recv_mode",
      description:
        "Set a handle's persistent receive mode and channel categories. mode=pull stops server push; mode=push enables it. Omitted fields preserve current state. Warning: mode/categories are shared by every role using this handle.",
      params: {
        handle: STR("The codex handle.", { required: true }),
        mode: STR("Receive mode.", { enumValues: ["pull", "push"] }),
        categories: STR_ARRAY("Persistent optional categories used by both ll_poll and push."),
        push_body: BOOL("In push mode, true carries eligible bodies; false sends wake nudges.")
      },
      handler: async (a = {}) => {
        try {
          return text(formatStatus(manager.recvMode(a.handle, a)));
        } catch (error) {
          return text(`[ll_recv_mode failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "ll_status",
      description: "Read one codex handle's current status, receive mode, categories, turn age, and open-gate count without changing it.",
      params: { handle: STR("The codex handle.", { required: true }) },
      handler: async (a = {}) => {
        try {
          return text(formatStatus(manager.status(a.handle)));
        } catch (error) {
          return text(`[ll_status failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "ll_answer",
      description:
        "Answer a requires-action gate a codex handle raised (from ll_poll), by its stable gate_id. decision approve|decline; for a user-input gate pass structured `input` keyed by the question ids in the gate's schema.",
      params: {
        handle: STR("The codex handle.", { required: true }),
        gate_id: STR("The stable gate id from ll_poll (e.g. g1).", { required: true }),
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
          return text(`[ll_answer failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "ll_interrupt",
      description: "Interrupt (cancel) the active turn on a codex handle without ending the thread. The handle stays usable for the next ll_send.",
      params: { handle: STR("The codex handle.", { required: true }) },
      handler: async (a = {}) => {
        try {
          await manager.interrupt(a.handle);
          return text(`interrupted the active turn on ${a.handle}.`);
        } catch (error) {
          return text(`[ll_interrupt failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "ll_stop",
      description: "End a codex handle's task-scoped thread (the shared app-server survives for other/future handles). Frees the slot.",
      params: { handle: STR("The codex handle.", { required: true }) },
      handler: async (a = {}) => {
        try {
          const r = await manager.stop(a.handle);
          if (r.ok) return text(`codex handle ${a.handle} stopped (thread closed; app-server still running for other handles).`);
          return text(`codex handle ${a.handle} is not open (unknown or already stopped).`);
        } catch (error) {
          return text(`[ll_stop failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "ll_list",
      description: "List the open codex handles (handle id, thread_id, status idle/running/gated, turn age, open gates, idle time). Use it to find a handle whose id you've lost (e.g. a driver subagent that died) so you can ll_stop it.",
      params: {},
      handler: async () => {
        try {
          const rows = manager.list();
          if (!rows || rows.length === 0) return text("(no open codex handles)");
          return text(rows.map(formatHandleRow).join("\n"));
        } catch (error) {
          return text(`[ll_list failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "ll_resume",
      description:
        "Reattach a PERSISTED codex thread and drive it as a new handle — durable resume across an app-server restart or a new session (e.g. a driver subagent continuing a long thread). Address the thread by its `thread_id`, OR by a durable `label` you assigned on a prior ll_open/ll_resume (the label->thread registry survives restarts / new sessions, so you needn't remember the thread_id). Labels are namespaced per session: a bare `label` resolves your own session first, then across sessions — if the same label exists in MULTIPLE sessions it fails with an ambiguity error (pass `owner_sid` or `thread_id` to disambiguate; it NEVER silently picks one). Returns a handle you drive with ll_send/ll_poll. Note: restores the conversation CONTEXT, not an in-flight turn; the thread must be under the same CODEX_HOME its rollout was written to.",
      params: {
        thread_id: STR("The codex thread_id to resume (from a prior ll_open/ll_list). Optional — supply thread_id OR label (at least one)."),
        label: STR("A durable label to resume by (assigned on a prior ll_open/ll_resume). Resolved via the label->thread registry (own session first, then across sessions; ambiguous across sessions -> error). Also becomes the resumed handle's id. Supply thread_id OR label (at least one)."),
        owner_sid: STR("Optional session id that owns the label — resolves the label strictly from that session's registry (disambiguates a label used in multiple sessions)."),
        keep_alive: BOOL("Keep the resumed handle alive (exempt from the watchdog's idle-reap / unattended interrupt)."),
        reap_mode: STR("Post-completion reap policy for this handle.", { enumValues: ["until-stop", "after-completion"] }),
        ingest_categories: STR_ARRAY("Restrict which event categories this handle ingests/buffers internally (omit = all)."),
        push_categories: STR_ARRAY("Which event categories trigger a server push for this handle (omit = none beyond the default push_filter behavior)."),
        push: BOOL("Per-handle master switch for server-initiated push over `notifications/claude/channel` on the resumed handle (reliable primary channel inline — real-time codex output without blind polling; push_body/push_filter set what it carries). Defaults to the PUSH_NUDGES plugin option. Only effective inline in the main session (a driver subagent can't receive its own push)."),
        push_body: BOOL("Whether server-initiated pushes carry the codex assistant body (default PUSH_BODY plugin option, true). false = wake-nudge only; the body is still available via ll_poll."),
        push_filter: STR("Which codex assistant messages trigger a push: 'all' (every mid-turn message — noisiest, watch codex live), 'tagged' (default; only messages codex prefixes with ⟦to-claude⟧ — directed fire-and-forget), 'gated-only' (only approval gates push; body via poll).", { enumValues: ["all", "tagged", "gated-only"] })
      },
      handler: async (a = {}) => {
        try {
          const r = await manager.resume(a);
          return text(`codex handle ${r.handle} resumed (thread ${r.thread_id}). Drive it with ll_send/ll_poll; end with ll_stop.`);
        } catch (error) {
          return text(`[ll_resume failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "ll_await",
      description:
        "阻塞至多 attach_timeout_ms，等待 handle 的下一次状态变化（turn started/completed、gate、connection-dead），然后返回新状态。它不返回蒸馏结论；结论由 completion/message 帧经 push 或 ll_poll 交付。",
      params: {
        handle: STR("The codex handle.", { required: true }),
        attach_timeout_ms: NUM("Max ms to wait for the next state transition (default 30000).")
      },
      handler: async (a = {}) => {
        try {
          return text(formatAwait(await manager.await(a.handle, a.attach_timeout_ms)));
        } catch (error) {
          return text(`[ll_await failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "spawn",
      description:
        "异步委派一个 codex turn，立即返回 handle（不阻塞）。结论经 completion 帧 push 或 ll_poll 收取；撞审批门会 PIN 并 surface，绝不 auto-decline。",
      params: {
        prompt: STR("任务/指令。", { required: true }),
        handle: STR("在已有 idle handle 上跑续期 turn。"),
        keep_alive: BOOL("完成后保活（until-stop）；默认 false=完成即回收。"),
        label: STR("durable 标签（reap 后可 resume）。"),
        timeout_ms: NUM("后台 turn 硬上限 / app-server 死亡兜底（默认 600000）。"),
        cwd: STR("工作目录。"),
        model: STR("模型覆盖。"),
        sandbox: STR("sandbox 模式。", { enumValues: ["read-only", "workspace-write", "danger-full-access"] }),
        approval_policy: STR("审批策略（自治非交互用 never）。"),
        base_instructions: STR("替换 codex 系统提示。"),
        developer_instructions: STR("追加 developer 指令。"),
        personality: STR("人格预设。", { enumValues: ["none", "friendly", "pragmatic"] }),
        config: OBJ("codex 配置覆盖。")
      },
      handler: async (a = {}) => {
        try {
          const r = await manager.spawn(a);
          return text(`codex handle ${r.handle} spawned (thread ${r.thread_id}); status=${r.status}. Collect its completion frame via push or ll_poll.`);
        } catch (error) {
          return text(`[spawn failed] ${errMsg(error)}`);
        }
      }
    },
    {
      name: "await",
      description:
        "兼容入口：阻塞至多 attach_timeout_ms 等待下一次状态变化并返回新状态，不返回蒸馏结论。后续高层面会移除此裸名；新调用请用 ll_await。",
      params: {
        handle: STR("handle。", { required: true }),
        attach_timeout_ms: NUM("最长阻塞 ms（默认 30000）。")
      },
      handler: async (a = {}) => {
        try {
          return text(formatAwait(await manager.await(a.handle, a.attach_timeout_ms)));
        } catch (error) {
          return text(`[await failed] ${errMsg(error)}`);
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

function formatStatus(h) {
  if (!h || typeof h !== "object") return "(no handle status)";
  const categories = Array.isArray(h.categories) ? h.categories.join(",") : "";
  return `${formatHandleRow(h)} mode=${h.mode ?? "?"} categories=${categories}`;
}

function formatEvents(events) {
  if (!events || events.length === 0) return "(no new events)";
  return events.map(formatEvent).join("\n");
}

/**
 * Render an await result union: {status, text?, from_turn?, tokens?, errors?, gate_id?, action?, prompt?}.
 * (manager.await returns the stub error until Task 3; this renders the eventual shapes.)
 */
function formatAwait(r) {
  if (!r || typeof r !== "object") return "(no await result)";
  const status = r.status ?? "unknown";
  const change = r.change ?? "unknown";
  const turn = r.turn_id ? ` turn=${r.turn_id}` : "";
  if (status === "gated") {
    return `[ll_await] change=${change} status=gated${turn} gate=${r.gate_id ?? "?"} ${r.action ?? ""}: ${r.prompt ?? ""}`;
  }
  return `[ll_await] change=${change} status=${status}${turn}`;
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
      return `[gate ${e.gate_id}${e.open ? " (open)" : ""}] ${e.action_type}: ${e.prompt ?? ""}${schema}\n  -> answer with ll_answer(gate_id="${e.gate_id}", decision="approve"|"decline"${e.action_type === "user-input" ? ", input={...}" : ""})`;
    }
    case "dropped":
      return `[dropped ${e.count} older event(s) — buffer overflow]`;
    case "near-cap":
      return `[near-cap] output backlog ${e.backlog}/${e.cap} — poll more often, or older events will start dropping`;
    case "stale": {
      const mins = (ms) => (ms == null ? "?" : Math.round(ms / 60000));
      if (e.reason === "runaway")
        return `[stale] no poll for ~${mins(e.idle_ms)}m on a turn running ~${mins(e.turn_ms)}m — interrupted it (unattended upper bound). ll_send to continue or ll_stop.`;
      if (e.reason === "idle")
        return `[stale] this handle has been idle (no turn, no gate) and untouched for ~${mins(e.idle_ms)}m — ll_stop it if you're done (an un-stopped handle holds a slot), or ll_send to reuse it.`;
      return `[stale] no poll for ~${mins(e.idle_ms)}m while a turn is running — poll to keep watching, or ll_stop to end it (an un-stopped handle keeps billing).`;
    }
    case "turn-stalled":
      return `[turn-stalled] this turn has been running ~${e.turn_ms == null ? "?" : Math.round(e.turn_ms / 60000)}m and hasn't completed — ll_interrupt if it looks wedged, or keep polling.`;
    case "connection-dead":
      return `[connection dead] ${e.detail ?? ""}`;
    default:
      return `[${e.kind}] ${JSON.stringify(e)}`;
  }
}
