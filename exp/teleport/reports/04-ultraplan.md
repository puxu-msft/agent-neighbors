# 04 — Ultraplan: teleporting a plan from cloud back to local

> Build: `claude-code-2.1.191`. Refs into `refs/claude-code-2.1.191/app.pretty.js`.

**Ultraplan** is a thin product feature layered on the teleport (cloud-session) infrastructure. The user
asks for a plan; a **cloud** session drafts it (optionally with multiple sub-agents and a critique pass);
the user reviews/edits/approves it in Claude Code on the web; and then — if they want — the approved plan
is **teleported back to the local terminal** to be implemented locally. UI catalog blurb (`321313`):
*"Claude Code on the web drafts a plan you can edit and approve."*

## (A) How ultraplan is requested

Triggers (`311148`, gated by `Ude()` at `310967` — `Ude()` itself is `tengu_ultraplan_config.enabled &&
SVe() && !sa()`; the `allow_remote_sessions` policy clause is applied separately at the trigger site,
`311145`):
- slash command `/ultraplan <prompt>` (`q1l`, `311221`);
- the word "ultraplan" appearing in a prompt (keyword detection `Ude()`).

Launcher `rCf` (`311151`) builds an initial message (`Qwf`, `311071`) that prepends an optional seed/draft
plan plus one of three remote-planning **system-reminder prompts** (`VPo`, `311219`):
`simple_plan` (default `G1l`), `visual_plan`, `three_subagents_with_critique` — the prompt blobs at
`310969`/`310993`/`311017`, selected via `tengu_ultraplan_prompt_identifier`. It then calls the teleport
core:

```js
// 311164
g = await w5({ initialMessage: d, source: "ultraplan", description: t3 || "Refine local plan",
               permissionMode: "plan", ultraplan: true, signal: i,
               useDefaultEnvironment: true, allowBundle: true, ... });
```

So ultraplan is literally **`teleportToRemote` with `permissionMode:"plan", ultraplan:true`**. On success
it registers a `remoteTaskType:"ultraplan"` task (`Nbe`, `218696`) and starts the poller `Zwf`→`O1l`.
(The remote-task-type whitelist `uBp` = `["remote-agent","ultraplan","ultrareview","autofix-pr",
"remote-workflow"]`, `218842`.)

## (B) The `ultraplan` flag on the wire

The events seed builder `zWa` (`218206`) emits the boolean as part of the first control message:
```js
// 218208
if (e9.permissionMode) t3.push({ type:"event", data:{ type:"control_request",
  request_id:`set-mode-${randomUUID()}`,
  request:{ subtype:"set_permission_mode", mode:e9.permissionMode, ultraplan:e9.ultraplan } } });
```
And the session **title** is prefixed: `title: ultraplan ? `ultraplan: ${title}` : title` (`218348`).

Receiver side (`321783`, `354467`): handling `set_permission_mode` into `plan` with the ultraplan flag
updates session metadata `notifyMetadataChanged({ permission_mode, is_ultraplan_mode })`. So one flag
flows: request `ultraplan` ⇄ metadata `is_ultraplan_mode` ⇄ app-state `isUltraplanMode`.

## (C) The `__ULTRAPLAN_TELEPORT_LOCAL__` sentinel

Constant (`310949`): `Uwf = "__ULTRAPLAN_TELEPORT_LOCAL__"`.

**Meaning**: a marker embedded in the *rejection feedback* of the cloud session's `ExitPlanMode` tool
call. It signals the cloud agent: *don't revise or implement — the plan has been pulled to the user's
local terminal; stand down.* The three remote-planning prompts instruct the cloud agent (`310987` et al.):

> *"if the feedback contains `__ULTRAPLAN_TELEPORT_LOCAL__`, DO NOT revise — the plan has been teleported
> to the user's local terminal. Respond only with 'Plan teleported. Return to your terminal to continue.'"*

**Detection point (this binary)** — `jwf` (`310933`), called by the poller's stream parser
`$1l.ingest` (`310862`). `ingest` reconstructs `ExitPlanMode` call/result pairs from polled
`assistant`/`user`/`result` events; for an `is_error:true` result it runs `jwf` on the content:
```js
// 310883
else if (s.is_error === true) {
  let i = jwf(s.content);                                  // strips the sentinel, returns the plan text
  n = i !== null ? { kind:"teleport", plan:i } : { kind:"rejected", id:o5 };
} else n = { kind:"approved", plan: Gwf(s.content) };      // clean result → "## Approved Plan:" marker
```

**Injection point**: the literal sentinel appears in this binary *only* in the detector + the prompt
blobs (`grep` → `310949, 310987, 311011, 311038`). The local CLI **never constructs/sends** it — it is
injected as `ExitPlanMode` rejection feedback by the **server / web side** when the user chooses "send it
back here." The local terminal's role is purely to **detect** it in the polled event stream.

## (D) Cloud plan → local terminal handoff

1. **Launch** (`rCf`): `/ultraplan` → `w5` creates `ultraplan: <title>` cloud session, seeded with
   `set_permission_mode {mode:"plan", ultraplan:true}` + a planning prompt + optional draft plan.
2. **Poll** (`Zwf`→`O1l`, `311078`/`310895`): long-poll cloud events via `pollRemoteSessionEvents`
   (`hRe`) every `M1l=3000`ms, feeding `$1l.ingest`. Phase transitions `running → needs_input →
   plan_ready` update the task's `ultraplanPhase` and emit telemetry; on `plan_ready` the user is nudged
   to open the session URL to review.
3. **Resolve** — `ingest` yields one of:
   - `approved` → `executionTarget:"remote"` — *"executing in Claude Code on the web … lands as a pull
     request."*
   - `teleport` (sentinel) → `executionTarget:"local"` — stashes `ultraplanPendingChoice:{plan,
     sessionId, taskId}` in app state.
   - `terminated`/timeout/network → `Fde` (`UltraplanPollError`) → failure notification.
4. **Local handoff dialog** — when `ultraplanPendingChoice` is set, the REPL renders `Gyc`
   (`ha === "ultraplan-choice"`, `400812`/rendered `406984`), titled *"Ultraplan approved — How should the
   plan be implemented?"* with three options:
   - **Implement here** (`here`): inject the plan into the current conversation as a task-notification
     wrapped `<ultraplan>…</ultraplan>`.
   - **Start new session** (`fresh`): clear the conversation and re-prompt with the approved plan.
   - **Cancel**: write the plan to `…-ultraplan.md` and return.
   Then it archives the cloud session (`archiveRemoteSession` `C5`).

## (E) Governing constants (`310949`)

`var M1l = 3e3, Fwf = 5, Fde, Uwf = "__ULTRAPLAN_TELEPORT_LOCAL__";`

- **`M1l = 3000`** — poll interval (ms) between event-stream polls in `O1l`, also the retry backoff.
- **`Fwf = 5`** — max consecutive network-retry count; on exceed, `O1l` throws `Fde("Lost connection to
  the cloud session after repeated retries…")`; resets to 0 on any successful poll.
- **`Fde`** — the `UltraplanPollError` subclass (`310955`), carrying `reason`
  (`network_or_unknown`/`extract_marker_missing`/`terminated`/`timeout_pending`/`timeout_no_plan`),
  `rejectCount`, `eventStats`. Consumed by `Zwf` to emit `tengu_ultraplan_failed`.
- Overall timeout `zwf()` = `tengu_ultraplan_timeout_seconds` (default **5400 s = 90 min**, `311052`).

## Why this matters for the teleport picture

Ultraplan is the clearest demonstration that teleport is a **general bidirectional session-transport
primitive**, not just "resume a web session locally":
- the *push* half (`w5`) sends a plan-mode session to the cloud;
- the *poll* half (`hRe`/`Cgo`) observes it headlessly;
- a server-injected sentinel in the **event stream** flips a session's continuation from cloud to local;
- the same `archiveRemoteSession` lifecycle closes it.
All of it reuses the core module (`bGt`, `217904`) the `/teleport` and `--cloud` flows use.
