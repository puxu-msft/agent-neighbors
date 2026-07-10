# Form C — buildable staged plan

MA-backed ACP execution + the permission control plane MA descoped. Shared worktree; each stage ends **build green -> pathspec commit** (commit only the stage's own paths). Paths are repo-relative to `/home/xp/src/neighbors/claude-remote-3rd`.

Workstreams:
- **A** = `managed-agents-api` permission control plane (`requires_action` / `user.tool_confirmation` gate over the raw claude control wire).
- **B** = `acp-adapter` `Driver` abstraction + `ManagedAgentsDriver`.
- **C** = 3-deep local-stack E2E + docs closeout.

Dependency order: **A0 (gate) -> A1 -> A2 -> A3** ; **B0 -> B1 -> B2 -> B3** ; **C1 needs A3+B3 ; C2 last.** A and B are independent until C1.

---

## Risks / unknowns found (beyond the brief's list)

- **R1 - `--permission-prompt-tool stdio` is NOT confirmed by the SDK bundle.** `acp-adapter/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs` contains `--permission-prompt-tool` but always pairs it with an **MCP tool name** (`mcp__...`), never the literal `stdio`. So "spawn with `--permission-prompt-tool stdio`" is an unverified assumption. **A0 must empirically discover the real enabling flag/value.** Do not write A1 until A0 prints a real `control_request{can_use_tool}` to stdout. Highest-risk item; all of A depends on it.
- **R2 - the `initialize` handshake may be mandatory for the control channel** even though it is not for plain turns. cloud-driver sends no `initialize` and plain turns work, but `ccr-ingress/src/protocol.mjs:69 initializeHooks` exists because the SDK registers hooks via an `initialize` control_request. Raw claude may gate `can_use_tool` on `initialize`. A0 tests both (no-init first; then minimal `initialize`).
- **R3 - `agent.tool_use` field-name break is a latent shipped bug.** `cloud-driver/translate.ts:11-12` emits `{tool_use_id, tool_name}`; oracle `events.d.ts:311-342 BetaManagedAgentsAgentToolUseEvent` pins `{id, name}`. The MA driver (B) keys `requires_action` resolution off the `agent.tool_use` `id` -> MUST reconcile in A1 or the bridge never finds the id. Fixing it changes `translate.test.ts:28-33` (currently asserts the wrong shape).
- **R4 - `requires_action` keeps status `idle`, and `makeSink` (`routes/server.ts:225-227`) sets `obj.status="idle"` on ANY `status_idle`.** Correct (requires_action is an idle sub-state) but the SSE idle-break gate in clients (`remote-client/client.mjs:66`, `live.smoke.test.ts`, `turn.e2e.test.ts:29`) breaks on `session.status_idle` and would terminate at the pause. The MA driver (B) must NOT treat `status_idle{requires_action}` as turn-end; A-side tool tests must read past the first idle. Pin gate to `status_idle && stop_reason.type !== "requires_action"`.
- **R5 - partial-resolution can wedge the claude child.** Raw claude resumes only when ALL open `control_request`s are answered. A subset resolution re-emits `status_idle{requires_action, remaining}` (per `events.d.ts:699-706`) but must NOT write a `control_response` for unresolved ones, and never drop a held `request_id`. Needs idempotency (double-confirm of a resolved id = no-op).
- **R6 - `event_ids` are MA event ids (`sevt_...`), not claude `request_id`/`tool_use_id`.** The id echoed in `user.tool_confirmation.tool_use_id` is the `agent.tool_use` **MA event id** (`events.d.ts:1325-1330`). A must hold a 3-way map: MA event id <-> claude `request_id` <-> claude `tool_use_id`.
- **R7 - acp-adapter has zero env/config plumbing.** `grep process.env acp-adapter/src` returns nothing; `index.ts`->`serve()`->`createAgent` hard-wires `defaultAgentSdk`. B0 adds the FIRST env read (`CLAUDE_ACP_BACKEND` + base/key/beta) threaded through `serve`/`createAgent`. Single config object, kept testable.
- **R8 - `authenticate` becomes live.** `agent.ts:28-30` is a no-op; MA needs `x-api-key`+`anthropic-beta`. Recommend env-at-construct for v1; leave `authenticate` no-op but document MA creds come from env.
- **R9 - usage/contextWindow synthesis + fidelity asymmetry.** MA driver synthesizes `system/init` (session_id + contextWindow) and `result` (stopReason + usage) so reducer (`reducer/reduce.ts`, `usage.ts`) + `tapSessionId` (`session.ts:359-373`) work unchanged. Real usage rides `span.model_request_end.model_usage` (`events.d.ts:898-961`), but the **local MA backend emits no span events** (translate.ts has no span case) -> over the local stack usage is synthesized/zero; over cloud MA it is real. C1 asserts shape, not token counts.

---

# Workstream A — managed-agents-api permission control plane

## Stage A0 — PoC GATE: prove the raw claude control wire (NO production code)

**Deliverable:** an executable scenario that spawns real `claude` with the candidate flag(s), drives one tool-using turn, captures the exact `control_request{subtype:"can_use_tool"}` on stdout, and proves a hand-written `control_response` (`ccr-ingress/src/protocol.mjs:64 controlResponse`) unblocks it. Resolves R1+R2.

**Files (create):**
- `managed-agents-api/scenarios/control-wire-gate.mjs` — gated by `RC_E2E_BILL=1` (mirrors `scenarios/bridge-turn-e2e.mjs:145`). argv = DEFAULT_ARGV (`main.ts:7`) + flag-under-test; sends a `user.message` forcing a tool (e.g. "create file x.txt"); on a stdout `control_request` logs the raw object then replies `controlResponse(request_id, {behavior:"allow", updatedInput, toolUseID})`; asserts a `result` follows.
- `managed-agents-api/test/fixtures/captured-can-use-tool.json` — the captured real `control_request` (oracle for A1).

**Probes (stop at first that emits `can_use_tool`):**
1. `[...DEFAULT_ARGV, "--permission-prompt-tool", "stdio"]`, no initialize.
2. same + a minimal `initialize` control_request first (`initializeHooks` shape, `protocol.mjs:69`).
3. fallback: `claude --help` for the real flag name/value; record inline.

**TDD / oracle:** the gate IS the test (live, billed). Its captured fixture is the deterministic oracle for A1. Reuse `ccr-ingress/src/protocol.mjs` (`findControlRequests`, `controlResponse`) verbatim.

**Exit criteria:** (a) the exact enabling argv written into the scenario header AND into `managed-agents-api/docs/2026-06-24-ma-local-backend-design.md` findings; (b) `captured-can-use-tool.json` exists; (c) a `control_response` resumes the turn. **If no probe produces `can_use_tool` -> STOP/escalate; A1+ blocked.**

**Commit pathspec:** `managed-agents-api/scenarios/control-wire-gate.mjs managed-agents-api/test/fixtures/captured-can-use-tool.json`

---

## Stage A1 — outbound: control_request -> MA tool_use (pure translate field-fidelity fix)

**Deliverable:** fix the `agent.tool_use` field names (R3). Keep translate PURE (it cannot hold request_id<->id state) — control_request handling lives in A2's Session, not in `claudeToMa`.

**Files (modify):**
- `managed-agents-api/cloud-driver/translate.ts:11-12` — emit `{type:"agent.tool_use", id:b.id, name:b.name, input:b.input}` (oracle `events.d.ts:311-342`). Leave `default:return[]` (`:34-35`) as-is; control_request is caught in Session (avoids leaking `request_id` through a pure fn — the brief's tension).
- `managed-agents-api/core/types.ts:69-72` — optional comment pinning `stop_reason`/`requires_action`/`event_ids`; keep events open-union (no breaking change).
- `managed-agents-api/test/translate.test.ts:28-33` — rewrite tool_use assertion to `{type:"agent.tool_use", id:"tu_1", name:"bash", input:{cmd:"ls"}}` (RED first).

**Exit criteria:** `translate.test.ts` green; full MA `bun test` green; `bridge-events.test.ts` (inherits fix via `bridge-driver/index.ts:46`) green.

**Commit pathspec:** `managed-agents-api/cloud-driver/translate.ts managed-agents-api/test/translate.test.ts managed-agents-api/core/types.ts`

---

## Stage A2 — requires_action state machine in `Session`

**Deliverable:** `cloud-driver/Session` catches `control_request{can_use_tool}` from claude stdout, emits `agent.tool_use` + `status_idle{stop_reason:{type:"requires_action", event_ids:[...]}}`, holds pending `request_id`s, and resolves `user.tool_confirmation` -> `control_response` on stdin. Partial resolution re-emits remaining (R5/R6).

**Files (modify) `managed-agents-api/cloud-driver/session.ts`:**
- new state: `private pending = new Map<string /*MA event id*/, {requestId:string; toolUseId:string; input:Record<string,unknown>}>()` (3-way map, R6). Key by the stamped `sevt_...` id from `emit()` (`:71-73`) — what the client echoes (`events.d.ts:1325-1330`).
- `pump()` (`:31-54`): before `claudeToMa`, detect `parsed.type==="control_request" && parsed.request?.subtype==="can_use_tool"` (use `protocol.mjs:48 findControlRequests`). For each: `emit({type:"agent.tool_use", id:request.tool_use_id, name:request.tool_name, input, evaluated_permission:"ask"})`, capture the stamped event id, `pending.set(eventId,{requestId, toolUseId, input})`. After draining a batch, if `pending` grew, emit `status_idle{stop_reason:{type:"requires_action", event_ids:[...pending.keys()]}}`.
- `send()` (`:56-69`): add `case "user.tool_confirmation"` BEFORE the `maToClaudeStdin` path (mirror the `user.interrupt` special-case `:57-61`). `const p = pending.get(event.tool_use_id)`; if found write `controlResponse(p.requestId, event.result==="allow" ? {behavior:"allow", updatedInput:p.input, toolUseID:p.toolUseId} : {behavior:"deny", message:event.deny_message ?? "denied", toolUseID:p.toolUseId})` to stdin (reuse `protocol.mjs:64`); `pending.delete`; if still non-empty re-emit `requires_action{remaining}`; if empty emit `session.status_running`. Double-confirm of resolved id = no-op (R5).

**New private methods:**
```
private handleControlRequest(line: ClaudeLine): void          // emits agent.tool_use, records pending, fires requires_action
private resolveConfirmation(ev: InboundEvent): Promise<void>  // writes control_response, re-emits remaining or running
private emitRequiresAction(): void                            // status_idle{stop_reason:{type:"requires_action", event_ids:[...keys]}}
```
- `cloud-driver/translate.ts:48 maToClaudeStdin` — leave `user.tool_confirmation` returning `null` (out-of-band, like interrupt); add a one-line comment.

**TDD / oracle:** add `managed-agents-api/test/fixtures/fake-claude-tool.mjs` (clone of `fake-claude.mjs`: on a magic prompt writes `control_request{can_use_tool}` then waits for a `control_response` on stdin before the `result`). New `session.test.ts` cases assert: (1) `agent.tool_use{id,name}` then `status_idle{requires_action, event_ids:[id]}`; (2) allow -> writes `control_response` -> `status_running` -> `status_idle{end_turn}`; (3) deny -> `{behavior:"deny"}`; (4) two pending, resolve one -> `requires_action{remaining}`. Oracle: `events.d.ts:699-706` + `:1315-1347`.

**Exit criteria:** new session.test cases green; `session.test.ts`, `turn.e2e.test.ts` unchanged-green.

**Commit pathspec:** `managed-agents-api/cloud-driver/session.ts managed-agents-api/cloud-driver/translate.ts managed-agents-api/test/session.test.ts managed-agents-api/test/fixtures/fake-claude-tool.mjs`

---

## Stage A3 — route plumbing + spawn flag + SSE gate

**Files (modify) `managed-agents-api/routes/server.ts`:**
- `:314-317` allow-list — add `"user.tool_confirmation"`; add `"user.custom_tool_result"` as a validated 400/501 stub (forward-shaped allow-list; see Scope). Keep "unrecognized -> 400".
- `:318-329` dispatch — already routes to `l.session.send(ev)`/`l.driver.send(sid,ev)`; no change once Session.send handles the type. Bridge confirmation routing (worker control wire in ccr-ingress) is **follow-on** — document, don't implement.
- `:222-229 makeSink` — confirm `status_idle`->`obj.status="idle"` (correct for requires_action); add comment (R4).
- `event_ids` durability rides the persisted `status_idle` MaEvent via `appendEvent` (`store.ts:106-115`); no store change. Assert in test.

**Files (modify):**
- `managed-agents-api/main.ts:7` DEFAULT_ARGV — append the A0-proven flag. Recommend always-on (or `MA_PERMISSIONS=1` default-on).

**TDD / oracle:** extend `server.errors.test.ts` (accept `user.tool_confirmation`; unknown still 400). Add `managed-agents-api/test/requires-action.e2e.test.ts` — full HTTP turn via `buildServer` + `fake-claude-tool.mjs`: create agent/env/session, open SSE, send tool prompt, assert `agent.tool_use` + `status_idle{requires_action}`, POST `user.tool_confirmation`, assert resume (`status_running` -> `agent.message` -> `status_idle{end_turn}`), assert `GET .../events` history has `event_ids`. Mirror `turn.e2e.test.ts` but **don't break on first idle** (R4). Extend `sdk.e2e.test.ts` to send `events.send({type:"user.tool_confirmation",...})` via the official `@anthropic-ai/sdk` (type-check oracle).

**Exit criteria:** full MA `bun test` green; `requires-action.e2e` green; `live.smoke.test.ts` (CCM_LIVE) still green (verify the flag doesn't perturb plain turns; gate it if it does).

**Commit pathspec:** `managed-agents-api/routes/server.ts managed-agents-api/main.ts managed-agents-api/test/server.errors.test.ts managed-agents-api/test/requires-action.e2e.test.ts managed-agents-api/test/sdk.e2e.test.ts`

---

# Workstream B — acp-adapter Driver abstraction + MA driver

## The `Driver` interface (exact shape both backends satisfy)

New `acp-adapter/src/driver/types.ts`. Per-turn-stream-producing + an out-of-band permission sink, so the local callback path and the MA SSE path both fit. The `Driver` yields the SAME internal `SdkMessage` union (`reducer/types.ts:113-118`) `driveTurn` already consumes -> `turn.ts`/`reduce.ts` untouched. The permission bridge REUSES `reducer/permission.ts` via a supplied `resolvePermission` callback (no duplicated mapping).

```ts
// acp-adapter/src/driver/types.ts
import type { SdkMessage } from "../reducer/types.ts";
import type { CanUseToolResult, PermissionSuggestion } from "../reducer/permission.ts";

export type ResolvePermission = (ask: {
  toolName: string;
  input: Record<string, unknown>;
  toolUseId: string;
  suggestions?: PermissionSuggestion[];
}) => Promise<CanUseToolResult>;

export interface RunTurnParams {
  prompt: string;
  cwd: string;
  sessionId: string;        // unified id: first prompt seeds it; later prompts resume
  firstPrompt: boolean;
  resumeSessionAt?: string; // gap-8 in-place rewind (local only; MA: ignore+warn)
  abort: AbortController;
  resolvePermission: ResolvePermission;
  onSessionId?: (id: string) => void; // captured from system/init
}

export interface Driver {
  runTurn(params: RunTurnParams): AsyncIterable<SdkMessage>;  // incl. synth system/init + terminal result
  forkSession(sessionId: string, opts: { dir: string; upToMessageId?: string }): Promise<{ sessionId: string }>;
  getSessionMessages(sessionId: string, opts: { dir: string }): Promise<unknown[]>;
}
```

**Refactor of `session.ts:258-280` with ZERO local-path behavior change:** replace direct `sdk.query({...})` + `tapSessionId(q,session)` with `driver.runTurn({...})`, where **`LocalSdkDriver`** wraps today's exact call. The `canUseTool` closure from `turn.ts:73-97 createCanUseTool` IS the `resolvePermission` passed straight into `sdk.query({options.canUseTool})`. `tapSessionId`'s session-id capture (`session.ts:359-373`) moves into LocalSdkDriver.runTurn. Because LocalSdkDriver reproduces the literal `sdk.query` arglist (cwd, firstPrompt->sessionId else resume, resumeSessionAt, abortController, canUseTool), **every existing acp-adapter test stays green** — `session.test.ts` injects `defaultAgentSdk` and never sees `Driver`.

## Stage B0 — introduce `Driver` + `LocalSdkDriver` (refactor-only)

**Files (create):**
- `acp-adapter/src/driver/types.ts` (above).
- `acp-adapter/src/driver/local-sdk.ts` — `createLocalSdkDriver(sdk: AgentSdk = defaultAgentSdk): Driver`. `runTurn` reproduces `session.ts:258-273`, wraps in moved `tapSessionId`, adapts `resolvePermission`->SDK `canUseTool` (`turn.ts:81-96`). `forkSession`/`getSessionMessages` delegate to `sdk.*`.
- `acp-adapter/src/driver/config.ts` — `BackendConfig { kind:"local"|"managed-agents"; maBaseUrl?; apiKey?; beta? }` + `backendFromEnv(env=process.env)` reading `CLAUDE_ACP_BACKEND` (default `"local"`), `CLAUDE_ACP_MA_BASE_URL`, `CLAUDE_ACP_API_KEY`, `CLAUDE_ACP_BETA`.

**Files (modify):**
- `acp-adapter/src/session.ts`: `createSessionManager(connection, driver: Driver = createLocalSdkDriver())`; replace `:258-280` body with `driver.runTurn({...})`; replace `sdk.forkSession`/`sdk.getSessionMessages` (`:189,206,341`) with `driver.*`. Build `resolvePermission` from `createCanUseTool` (`turn.ts:73`) — expose it as the resolver value (no duplication). Capture `sdkSessionId` via `onSessionId`.
- `acp-adapter/src/agent.ts:17` `createAgent(connection, driver)`; default `createLocalSdkDriver()`. `:28-30 authenticate` — comment that MA creds come from env (R8), still no-op.
- `acp-adapter/src/serve.ts:16-19` — `makeAgent` default builds driver from `backendFromEnv()`.

**TDD / oracle:** ALL existing acp tests are the oracle — pass unchanged (`session.test.ts`, `turn.test.ts`, `permission.test.ts`, `reducer.test.ts`, `smoke.test.ts`). Add `acp-adapter/test/driver-local.test.ts` (stub sdk -> runTurn yields stub messages; forwards resolvePermission into canUseTool). Pure refactor: RED = "tests still green after the seam moves".

**Exit criteria:** `acp-adapter` `bun test` fully green, no test edits except the new one; coverage unchanged.

**Commit pathspec:** `acp-adapter/src/driver/ acp-adapter/src/session.ts acp-adapter/src/agent.ts acp-adapter/src/serve.ts acp-adapter/test/driver-local.test.ts`

## Stage B1 — `ManagedAgentsDriver`: MA SSE -> SdkMessage (synth system/init + result)

**Files (create):**
- `acp-adapter/src/driver/managed-agents.ts` — `createManagedAgentsDriver(cfg: BackendConfig): Driver`. Uses `createSession`/`sendEvents`/`openEventStream` from `managed-agents-api/remote-client/client.mjs` (import the dependency-light `.mjs`). `runTurn`: first prompt `createSession(base,{agent,environmentId,beta})` (ids from cfg or lazily created), else reuse stored MA session id; synth-emit `{type:"system", subtype:"init", session_id:<ma id>}`; `openEventStream` onEvent maps `agent.message`->assistant text, `agent.thinking`->assistant thinking, `agent.tool_use`->assistant tool_use{id,name,input}, `agent.tool_result`->user tool_result, `status_running`->noop, `status_idle{end_turn}`->synth `result{success, stop_reason:"end_turn", usage}` + STOP, `status_idle{retries_exhausted}`->`result{error_max_turns}`, `session.error`->throw/`result{is_error}`, `status_idle{requires_action}`->B2.
- `acp-adapter/src/driver/ma-translate.ts` — pure `maEventToSdk(ev): SdkMessage | null` (inverse of `cloud-driver/translate.ts`; analogous to `rewind.ts:95 sessionMessageToSdk`).

**TDD / oracle:** `acp-adapter/test/ma-translate.test.ts` (fixtures-first golden MA events from `events.d.ts` shapes -> expected SdkMessage; oracle = `reducer/types.ts` union + `events.d.ts`). `acp-adapter/test/driver-ma.test.ts` drives `createManagedAgentsDriver` against a stub MA server (in-proc `buildServer` + `fake-claude.mjs`, like `sdk.e2e.test.ts`) asserting `system/init` ... `assistant` ... `result`.

**Exit criteria:** both new tests green; no existing test touched.

**Commit pathspec:** `acp-adapter/src/driver/managed-agents.ts acp-adapter/src/driver/ma-translate.ts acp-adapter/test/ma-translate.test.ts acp-adapter/test/driver-ma.test.ts`

## Stage B2 — out-of-band permission bridge (requires_action -> permission.ts -> user.tool_confirmation)

**Deliverable:** on `status_idle{requires_action, event_ids}` (preceded by `agent.tool_use{id,name,input}`), the driver calls `params.resolvePermission` (which runs `buildPermissionRequest`->ACP `session/request_permission`->`mapPermissionOutcome`, REUSED), then `sendEvents(user.tool_confirmation{result, tool_use_id:<event id>, deny_message?})` and KEEPS reading the same SSE stream (no turn-end). Resolves R4 client-side.

**Files (modify) `acp-adapter/src/driver/managed-agents.ts`:**
- track last `agent.tool_use` per id; on `requires_action` for each id call `resolvePermission({toolName,input,toolUseId:id,suggestions})`; map `behavior:"allow"`->`{result:"allow"}`, `behavior:"deny"`->`{result:"deny", deny_message:message}`; `sendEvents(base, sid, [{type:"user.tool_confirmation", result, tool_use_id:id, deny_message?}], beta)`; continue loop (no synth result). ACP `session/request_permission` happens INSIDE `resolvePermission`, off the SdkMessage stream — mirrors the local `canUseTool` being out-of-band w.r.t. the message loop.
- **`updatedInput` gap:** MA `user.tool_confirmation` has no `updatedInput` field (`events.d.ts:1351-1369`) — client input-rewrite-on-allow is **local-only**; over MA, allow = allow-as-is. Warn, do not silently drop.

The existing `createCanUseTool(connection, sessionId, cwd)` (`turn.ts:73`) already produces exactly a `ResolvePermission`-compatible function — pass it as the resolver. Both drivers consume the identical callback (the structural "reuse permission.ts").

**TDD / oracle:** `acp-adapter/test/driver-ma-permission.test.ts` — stub MA/SSE emits `agent.tool_use` + `requires_action`; stub `resolvePermission` (and the real `createCanUseTool` with a fake `connection.requestPermission`); assert `sendEvents(user.tool_confirmation{result:"allow", tool_use_id})` + resume. Oracle: `events.d.ts:1315-1347`.

**Exit criteria:** new test green; `permission.test.ts` unchanged-green (no mapping duplication/regression).

**Commit pathspec:** `acp-adapter/src/driver/managed-agents.ts acp-adapter/test/driver-ma-permission.test.ts`

## Stage B3 — backend selection + fork/load over MA + auth

**Files (modify):**
- `acp-adapter/src/serve.ts` / `agent.ts` — select driver from `backendFromEnv()`.
- `acp-adapter/src/driver/managed-agents.ts` — `getSessionMessages` (map MA `GET .../events` history -> the `SessionMessage[]` shape `rewind.ts` expects); `forkSession` -> `throw RequestError.invalidParams("fork not supported on managed-agents backend")` for v1 (MA has no fork).
- `acp-adapter/src/driver/config.ts` — `managed-agents` requires `maBaseUrl`+`apiKey` (throw at construct if missing).

**TDD / oracle:** `acp-adapter/test/driver-ma-select.test.ts` (`backendFromEnv` builds MA driver; missing base/key throws). loadSession-over-MA replay test against the stub MA server.

**Exit criteria:** full `acp-adapter` `bun test` green; local backend still default + unchanged.

**Commit pathspec:** `acp-adapter/src/serve.ts acp-adapter/src/agent.ts acp-adapter/src/driver/ acp-adapter/test/driver-ma-select.test.ts`

---

# Workstream C — integration + docs

## Stage C1 — the 3-deep local-stack E2E (the test that catches the gap)

**Deliverable:** `editor(TestAcpClient) -> acp-adapter(MA driver, baseURL->local managed-agents-api with fake-claude-tool) -> claude(fake, then real)` driving a tool-using turn through the full permission round-trip. Exercises A2+A3 (requires_action emit/resolve) AND B2 (request_permission bridge) together — the integration the deferred plan could not cover.

**Files (create):**
- `acp-adapter/test/ma-e2e.test.ts` — `TestAcpClient` (`acp-adapter/test/acp-client.ts`) with `env:{CLAUDE_ACP_BACKEND:"managed-agents", CLAUDE_ACP_MA_BASE_URL:<local>}`. Stands up local `managed-agents-api` `buildServer({claudeArgv:[node, fake-claude-tool.mjs]})` on an ephemeral port (mirror `sdk.e2e.test.ts`/`turn.e2e.test.ts`). `onPermission` -> `{outcome:"selected", optionId:"allow"}` (and a second run with `"reject"`). Assert: `session/update` shows `tool_call` (pending) then `tool_call_update` (completed) for allow; `agentRequests` has exactly one `session/request_permission` with the right `toolCall.toolCallId`; deny run yields denied/error tool result; NO `malformedStdoutLines` (stdout-pollution guard).
- live branch (extend the test or `acp-adapter/scenarios/ma-e2e-live.mjs`): swap `fake-claude-tool.mjs` for the real `claude` argv (A0 flag); gated `CCM_LIVE=1`/`RC_E2E_BILL=1` (`live.smoke.test.ts:5`, `scenarios/bridge-turn-e2e.mjs:145`).

**TDD / oracle:** `TestAcpClient` is the independent hand-rolled JSON-RPC oracle (`acp-client.ts:5-12`). Deterministic fake makes core CI-safe; live branch is the true 3-protocol-deep real-inference run.

**Exit criteria:** deterministic `ma-e2e.test.ts` green in CI; live branch green locally with creds (don't gate CI on it).

**Commit pathspec:** `acp-adapter/test/ma-e2e.test.ts acp-adapter/scenarios/`

## Stage C2 — docs closeout (un-defer Form C)

**Files (modify):**
- `acp-adapter/docs/plan.md`: `:125-128` "Drivers ... deferred abstraction" -> implemented (B0-B3), link `acp-adapter/src/driver/`; `:143` v2 "+ MA drivers" -> shipped; note the Local-callback vs MA-`requires_action` signature reconciliation solved via shared `ResolvePermission`/`createCanUseTool`.
- `acp-adapter/docs/managed-agents-and-acp.md`: fix ALL stale `../../sessions/` links -> `../../managed-agents-api/` (hrefs at `:8`, `:24`, `:25`, `:117`, `:126`, `:155-157`; prose "claude-remote-3rd/sessions" at `:78`, `:126`, `:133-134`, `:144`). Mark the Form C section (`:98-114`) realized; point to `acp-adapter/src/driver/managed-agents.ts` + the requires_action machine in `cloud-driver/session.ts`.
- `managed-agents-api/docs/2026-06-24-ma-local-backend-design.md`: section-2 out-of-scope (`:33`) — remove `tool_confirmation approval policies` (now A1-A3); keep custom tools/vaults/memory/deployments out. Update `:113` (the `requires_action` provisional note) with the A0-proven flag + that `requires_action`+`user.tool_confirmation` is live and `agent.tool_use` is `{id,name}`.
- Top-level: `README.md:37` (note `cloud-driver` now carries the permission control plane); `ROADMAP.md` (Form C closeout entry). No `ARCHITECTURE.md` exists; fold any architecture delta into `README.md` (and `docs/roles.md`/`docs/dispatch-internals.md` if they touch the permission gate).

**Exit criteria:** no remaining `../../sessions/` links in `managed-agents-and-acp.md`; Form C marked done in `plan.md` + the doc; out-of-scope corrected. Docs-only; run a link-check grep.

**Commit pathspec:** `acp-adapter/docs/plan.md acp-adapter/docs/managed-agents-and-acp.md managed-agents-api/docs/2026-06-24-ma-local-backend-design.md README.md ROADMAP.md`

---

# Scope call-out (core-now vs designed-follow-on)

**CORE NOW — permission/tool_confirmation gate.** Exactly what ACP `session/request_permission` needs: `can_use_tool` control_request <-> `control_response` (A) surfaced as `requires_action`/`user.tool_confirmation` (A) bridged to `session/request_permission` (B). Needs only A0 (wire), A1 (field-fidelity, also a latent-bug fix), A2 (Session machine), A3 (routes), B2 (driver bridge). Minimal closed loop that makes a tool turn safe over MA, reuses `permission.ts` wholesale, fully deterministic via `fake-claude-tool.mjs`.

**FOLLOW-ON #1 — custom_tool (client-implemented/MCP) round-trip.** `agent.custom_tool_use` -> idle -> `user.custom_tool_result` (`events.d.ts:87-113`, `:1149-1200`). Heavier: requires the adapter to EXECUTE a tool client-side (an MCP/ACP registry, the SDK's `SessionToolRunner` analog `events.d.ts:62-81`) and return content — not just allow/deny. No analog in `cloud-driver` (local backend runs all tools inside claude). Recommend A3 accepts `user.custom_tool_result` only as a validated 400/501 stub (forward-shaped allow-list) + a design doc; defer the executor. Orthogonal to the permission gate.

**FOLLOW-ON #2 — hosted-only primitives (vault/memory_store/deployment/self_hosted worker, span usage).** No local execution backend and no ACP concept (`managed-agents-and-acp.md:85-88`). Recommend pass-through `_meta` on the MA driver only when present; never synthesize locally; no implementation now.

---

# Build/commit boundary summary (shared worktree — pathspec commits only)

| Stage | Build-green gate | Commit pathspec (this stage only) |
|---|---|---|
| A0 | live gate prints `can_use_tool` + resume works | scenarios + captured fixture |
| A1 | translate.test + full MA suite green | translate.ts, types.ts, translate.test.ts |
| A2 | new session.test cases + suite green | session.ts, translate.ts, session.test.ts, fake-claude-tool.mjs |
| A3 | requires-action.e2e + server.errors + sdk.e2e green | server.ts, main.ts, 3 tests |
| B0 | ALL existing acp tests green (refactor) | driver/, session.ts, agent.ts, serve.ts, driver-local.test.ts |
| B1 | ma-translate + driver-ma green | managed-agents.ts, ma-translate.ts, 2 tests |
| B2 | driver-ma-permission + permission.test green | managed-agents.ts, driver-ma-permission.test.ts |
| B3 | full acp suite green | serve.ts, agent.ts, driver/, driver-ma-select.test.ts |
| C1 | ma-e2e.test.ts green (CI) | ma-e2e.test.ts, scenarios/ |
| C2 | link-check grep clean | 5 docs |

Each stage: tests/fixtures FIRST (RED) -> implement (GREEN) -> focused adversarial review -> precise-pathspec commit (only that stage's listed paths; never stage-all in the shared worktree).
