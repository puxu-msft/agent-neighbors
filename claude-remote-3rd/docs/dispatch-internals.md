# Background Agents / FleetView — deep reverse-engineering of `claude agents` & `--bg`

> **Abstract (EN).** This is the deep companion to [`dispatch-surface.md`](dispatch-surface.md). That page answered one question — *does Dispatch need Desktop?* (no). This one reverse-engineers the **whole background-agent subsystem** behind `claude agents` / `--bg` / `/background`: a local **daemon** that supervises **PTY-hosted worker processes**, driven over a **unix-domain control socket**, with a file-drop fallback, a per-job state dir, a worker state machine, a security model, the **coordinator** orchestration role, the **teammate** mailbox, and — the headline — a **fully-built but dormant remote/cloud backend** that, if enabled, would surface claude.ai cloud code-sessions over the same `/v1/sessions` + `/v1/code/sessions` cloud-session machinery that Remote Control and Teleport ride.
>
> **摘要(中).** 本文是 [`dispatch-surface.md`](dispatch-surface.md) 的深度姊妹篇。那页只回答一个问题——*Dispatch 要不要 Desktop?*(不要)。本文逆向 `claude agents` / `--bg` / `/background` 背后**整个后台 agent 子系统**:一个本地 **daemon** 监管 **PTY 托管的 worker 进程**、经 **unix 域控制 socket** 驱动、带文件投递回退、每 job 一个状态目录、worker 状态机、安全模型、**coordinator** 编排角色、**teammate** 信箱,以及——头条——一条**已完整构建但休眠的远端/云后端**:一旦启用,它会把 claude.ai 云 code-session 经与 Remote Control、Teleport 相同的 `/v1/sessions` + `/v1/code/sessions` 云会话机制呈现出来。

> **Source & method.** Binary `refs/claude-code-claude/app.pretty.js`, self-reports **2.1.181** (GIT_SHA `2b2bfc5e`, built 2026-06-17), **linux x64** specialization (cross-platform branches are partly DCE'd — macOS/Windows behavior is [I] from surviving FFI/strings). Line numbers reference that file. **[C]** = certain (quoted code), **[I]** = inferred. Findings produced by 6 independent reverse-engineering passes (daemon / worker / IPC / grammar / coordinator+TUI / remote-backend) and an adversarial verification pass. Per the deep-RE convention (cf. `control/reports/`), the body is English; the abstract/verdict are bilingual.

---

## 1. Surfaces & entry points

Everything funnels into one TUI (`mountFleetView`, `r1f` at 390463) or one direct-dispatch path. [C]

| Surface | Reaches | Note |
|---|---|---|
| `claude agents` (TTY) | `agentsCommandHandler` (`sjf`, 404903) → `mountFleetView` | the "FleetView" dashboard; "Manage background agents" (406541) |
| `claude agents --json [--all]` | `printAgentsJson` (404904) | scriptable list, no TTY needed |
| bare `claude` + `defaultToAgentsView` | main entry (408985) → `mountFleetView` | opens FleetView by default if configured |
| `claude --bg` / `--background <prompt>` | `handleBgFlag` (`Eff`, 324309) → `spawnBgSession` | **direct dispatch, no TUI**; supports `--exec <cmd>`, `--name` |
| `/background` (alias `/bg`) | slash cmd `Fff` (325026) | detaches the *current* REPL session to background |
| `claude attach\|logs\|stop\|kill\|respawn\|rm <id>` | pre-parse verb branch (408942) | direct daemon control, no TUI |

The verbs are **not** Commander subcommands — they are intercepted in an early pre-parse branch (408942) and routed to handlers in module `CPl` (324245). The whole surface is gated by `disableAgentView` / `CLAUDE_CODE_DISABLE_AGENT_VIEW=1` (35151), which disables `claude agents`, `--bg`, `/background`, and the on-demand daemon together. [C]

## 2. The daemon — lifecycle, origins, service-ization

The subsystem is supervised by a **local daemon** (`I_()` = "daemon"/"background service", 89606). [C]

**Three origins** (`dlc`, 408497): `transient` (on-demand, dies when idle / on logout), `service` (installed OS service, survives reboot), `foreground` (attached `claude daemon run`); `auto`→`transient`. The daemon CLI exposes `run / install / uninstall / start / stop / restart / status / logs / list / scheduled / remote-control / hub` (parser `mlc`, 408481), default subcommand `hub` on TTY else `run`. [C]

**Installed service = systemd --user** on linux (`rWt`, 282990): writes `~/.config/systemd/user/com.anthropic.claude-daemon.service` (`Dye`, 283084) with `ExecStart=<claude> daemon … --origin service`, `Restart=always`, then `systemctl --user enable --now`. Uninstall/start/stop/status proxy to `systemctl --user`. macOS launchd / Windows service writers are **not present as live code** in this linux build — only inferred [I] from FFI symbols (`getpeereid`), the `\\.\pipe\cc-daemon-…` named-pipe string (283120), `tengu_bg_daemon_wmi_fallback`, and `taskkill` text.

**On-demand cold start** (`zW`, 323088): if no daemon is reachable, the CLI spawns one itself — `claude daemon run --origin transient --spawned-by <label/cwd/pid>` (323110). The `daemonColdStart` setting (35153, values `transient`|`ask`; default `transient`, or `ask` under the `tengu_quiet_harbor` gate) decides whether to instead **offer to install** a persistent service (prompt `y/N/never/once`, eligibility `NDl` requires systemd present + no `CLAUDE_CONFIG_DIR`). On cold start the daemon **drains** pre-existing dispatch files from the watch dir (`u3f`, 407527). [C]

**Origin precedence** (`alc`, 408163): a starting service/foreground daemon asks a running **transient** one to `yield` (≤5s, re-adopting its workers); a transient daemon **never displaces** a running one. **Idle exit**: a transient daemon exits after `leaseCount + liveHandles == 0` for 5s (50s at startup). **Upgrade**: binary mtime/path change (polled 60s) → self-restart (`tengu_daemon_self_restart_on_upgrade`). Single-instance via `daemon.lock` (`flag:"wx"`); liveness by `kill(pid,0)` + `/proc/<pid>/cmdline` + start-time match (defeats PID reuse). A `roster.json` tracks `{supervisorPid, workers}`; a 30s rendezvous heartbeat runs. `claude daemon stop --any` (`ZCo`, 323342) reaps orphaned workers. [C]

## 3. The dispatch path — grammar, job model, sources

**Grammar** (`parseDispatch` / `YMo`, 388768) parses a typed line into `{template, intent, exec?, cwd?, routine?}`: [C]
- leading `!` → `exec` (raw shell command; gate `Wqt` is hardcoded `true`);
- `a:` / `s:` / `o:` prefixes → filter queries, bail to `null` (never dispatched);
- `@token` → resolves (priority) to an agent template / routine / cwd, stripped from text;
- else first word tried as a template name; remainder becomes `intent`.

**Job identity**: the canonical id is the **`short`** = first 8 hex of the session UUID (`/^[a-f0-9]{8}$/`, 117357). Each job has a dir `<config>/jobs/<short>/` holding `state.json` (≤8 MB, mode 0600), built by the seed builder `Cie` (117291): `{state, tempo, intent, name, template, sessionId, resumeSessionId, daemonShort, cwd, backend:"daemon", …}`. `preSeedReplBgJob` (`_Io`, 324249) writes this *before* the worker spawns (with `tempo:"blocked"`, `needs:"send a prompt to start"`) so FleetView shows the row immediately. [C]

**Five dispatch sources** (schema enum, 276120): [C]

| source | trigger |
|---|---|
| `shell` | `claude --bg …` from a terminal |
| `slash` | from the interactive REPL (`source==="repl"` is rewritten to `"slash"`, 324293) |
| `fleet` | from FleetView UI / programmatic dispatch |
| `spare` | a **pre-warmed** idle worker (`lzn` eagerly spawns one ahead of demand; `iPl` **claims** it on real dispatch to skip cold-start — `[PERF:bg-claim-start]`) |
| `respawn` | restart an existing job onto the current binary (`Emt`, 323858; `claude respawn <id>|--all`) |

**Fork/resume**: backgrounding a live REPL (`spawnBackgroundFork` / `hzn`, 324881) resumes the current transcript with `--resume <path> --fork-session` — `--fork-session` **forces a fork into a new session id** so the foreground session id isn't hijacked (`P = _ && !b ? ["--fork-session"] : []`, 324279). [C]

## 4. The worker — PTY-host model, state machine, env

**The worker is a PTY-hosted CLI.** The supervisor spawns a **second copy of the same binary** in PTY-host mode (`P0o`, 341867): `Bun.spawn([<claude>, …, "--bg-pty-host", ptySock, cols, rows, "--", <file>, …args], {detached:true})` (341875). That host opens a `Bun.Terminal`, runs the *real* CLI inside the PTY, and exposes it over `ptySock`. **If `Bun.Terminal` is unavailable (running under Node), there is no fallback** — the worker immediately settles `crashed` and emits `tengu_bg_pty_unavailable` (342290). [C]

**State machine** (class `xV`, 341953). Two layers: [C]
- internal `phase` (validated by `bSf`, 341934): `spawning → running → (upgrading → spawning…) | (retiring{reason: reap|grace|stop} → retired)`; `retired` is absorbing; illegal transitions emit `tengu_bg_phase_illegal`.
- user-facing `record.state` strings (via `patch`): `starting / running / resuming / adopted / crashed / stopped`; plus orthogonal `tempo ∈ active|idle|blocked`. Terminal `settle` outcomes: `done / crashed / killed` (`tengu_bg_settle`).

**Launch argv** (`KNl`, 341882) branches exec / resume-with-pending-messages / resume / prompt; `--resume` re-attaches a transcript, `--fork-session` branches it.

**Resource management**: free-memory gate before spawn (`tzn`: 1 GiB on linux, **disabled on macOS**; under low mem retires settled workers and **drops spare dispatches**, `tengu_bg_dispatch_low_mem`, 407626); respawn backoff 10s / max 20 attempts; a dispatch colliding with a still-settling handle retries 30×, escalating **SIGTERM→SIGKILL at round 15** (`tengu_bg_dispatch_sigkill_escalate`, 407616), killing the process **group** first. [C]

**Worker env contract** (`YNl`, 341888): `CLAUDE_CODE_SESSION_KIND=bg`, `CLAUDE_BG_BACKEND=daemon`, `CLAUDE_BG_SOURCE`, `CLAUDE_JOB_DIR`, `CLAUDE_BG_RENDEZVOUS_SOCK`, `BROWSER=true` (headless), socket-auth tokens, etc. Exec-mode workers scrub all `CLAUDE_*`/`OTEL_*` except `CLAUDE_JOB_DIR`/`CLAUDE_CONFIG_DIR`/`CLAUDE_BG_PTY_AUTH` and set `CLAUDE_PTY_HOST_EXEC=1`; the exec command is wrapped `$SHELL -c <cmd>` (`bff`, 324246). [C]

## 5. IPC — the daemon control socket + per-worker channels

**Transport**: a single line-delimited-JSON **unix-domain socket** per uid+repo (`nX()` → `control.sock` in `/tmp/cc-daemon-<uid>/<sha256(repo)[:8]>/`, 283264/283277; Windows: named pipe). Client `Cb` (283313): connect → write `JSON\n` → read one reply → close. 1 MiB request cap. [C]

**`op:` verbs** (handler switch, 407258): `ping / dispatch / await-ack / list / has / kill / reply / attach / resize / subscribe / respawn-stale / lease / leases / shutdown / nudge / yield / ensure-spare / permission-response`. [C]

- **`dispatch`** spawns a worker (or, in fallback, a JSON file is dropped into `<config>/daemon/dispatch/` and ingested by a chokidar watcher; file validation rejects symlink / non-file / >256 KiB / bad-json / schema-fail / >24h-stale into a `rejected/` dir — `jac`, 407490). Returns `{pid, messagingSock, via}`.
- **`reply`** injects a prompt into a running worker — either as a **bracketed-paste write** to its PTY (`\x1B[200~…\x1B[201~` then Enter, `xV.reply` 342227) or a `{type:"reply"}` frame on the rendezvous socket when the worker is `blocked`.
- **`attach`** wires the local terminal to the worker's `ptySock` (with auto-wake of a stopped session and reconnect); `subscribe` streams structured `snapshot/stream/state/settled` events without a PTY; `logs` is a one-shot `subscribe` returning the captured `streamTail`.

Per-worker socket roles: `ptySock` (raw terminal I/O), `rendezvousSock`/`rvSock` (control/reply frames), `messagingSock` (the worker's **SDK messaging socket**, `messagingSocketPath` from its `system:init` — the programmatic channel handed to non-PTY consumers). [I for the messagingSock=SDK-socket identity — inferred from naming + roster co-location + the init payload field; no single line binds the same string to both a `.listen()` and the dispatch return.]

## 6. Security model

- **Control key**: a 128-bit hex secret at `<config>/daemon/control.key` (mode 0600, generated lazily, `Bal` 283127). Privileged ops (`dispatch`/`reply`/`attach`/`permission-response`) require it; compared with `crypto.timingSafeEqual` (`Wte`, 263606). Failure → `EAUTH`. [C]
- **Peer-UID gate**: every control-socket connection's peer uid is read via `SO_PEERCRED`/`getpeereid` (FFI); mismatch → `EPEERUID` + `tengu_daemon_peer_uid_reject`. Legacy keyless clients are allowed **only** via peer-uid. [C]
- **Rendezvous auth**: a separate `CLAUDE_BG_RV_AUTH` token gates the PTY/rendezvous channel. **Dir ownership**: the daemon refuses a daemon dir not owned by `getuid()` and re-chmods to 0700. [C]

## 7. Coordinator mode — the orchestrator session role

This is a **session role**, *distinct from* FleetView (FleetView is the dispatcher TUI; coordinator mode is how a session *behaves*). Gated by `CLAUDE_CODE_COORDINATOR_MODE` (predicate `tI`, 135372; a secondary guard `GI() && !_a() && !CLAUDE_CODE_REMOTE` disables it in one non-remote context; alias `isCoordinatorMode`). When on, the session: [C]

1. **swaps its system prompt** to the orchestrator prompt ("You are a coordinator … orchestrates software engineering tasks across multiple workers", 135421);
2. **swaps in coordinator agents** (`getCoordinatorAgents`, 273309);
3. **force-enables** the Agent(spawn-worker)/TaskStop/SendMessage/Workflow tools (`NR`, 252523);
4. **filters the tool list down to an orchestration+comms allowlist** `MWr = Set([Agent, TaskStop, SendMessage, StructuredOutput, Workflow])` (135329) plus MCP tools with `role==="comms"` — i.e. it is **stripped of normal file/bash tools**.

So coordinator mode is precisely the multi-agent / SendMessage-teammate mode. (A disabled "CCR coordinator" variant `isCcrCoordinator` is hard-`false`, 135390.) `tengu_init` records `is_coordinator`. [C]

## 8. Teammates — a separate mailbox substrate

`SendMessage`'s teammate routing is a **different system from bg-worker IPC — no shared socket**. [C]

- `teammateMode ∈ {auto, tmux, in-process}` (34620; default **in-process**, 169308). `tmux` modes launch a fresh `claude` **subprocess** in a split-pane / new-window carrying `--agent-id/--agent-name/--team-name/--parent-session-id`; `in-process` spawns the agent **inside the current process** as a task with `pendingUserMessages`.
- **Routing** (`SendMessage.call`, 251205): `to:"main"` → queue to the main turn; a live teammate → push onto its in-memory `pendingMessages`; a stopped agent → resume from transcript; otherwise → write to a **file mailbox** `<…>/<team>/inboxes/<agent>.json` (lockfile-guarded, `Og` 213154).
- Cross-session peers are addressable via `uds:<target>` (same machine) / `bridge:<target>` (cross-machine Remote Control), discovered via `ListAgents`; inbound peer messages arrive as `<cross-session-message>` and are treated as untrusted input. [C]
- A spawned worker/teammate knows it is a child via `CLAUDE_CODE_CHILD_SESSION=1` (`Eot`, 168078; tmux fallback probe `DLu`); child non-leads suppress their own session persistence (`jOe`, 60950). [C]

## 9. The DORMANT remote/cloud backend — the headline

FleetView is architecturally a **local frontend over a currently-disabled cloud backend**. The render/map/merge pipeline is **fully built and live-wired into the 30s poll loop**, but the two functions that (a) enable the remote tab and (b) supply the session list are hardcoded stubs: [C]

```
366418  function vVl() { return false; }     // remote-tab gate — hardcoded off
366421  async function wVl() { return []; }   // remote-session source — hardcoded empty
389568  if (ft === "remote" && !vVl()) return;          // tab switch refused
389551  wVl().then((rows) => { … CVl(row) … IVl(…) })   // poll → map → merge, every 30s
```

The mapper `CVl` (366424) turns a cloud session `{id, worker_status, config.sources[git_repository], created_at, last_event_at}` into a FleetView row with `backend:"remote"`, id `remote-<last8>`; `CPf` (366441) maps `worker_status` → state/tempo (`requires_action`→blocked, `idle`→done); `IVl` (366428) merges over local `remote-pending-` placeholders, dedup-keyed on sessionId with `^(?:session|cse)_` prefixes stripped. [C]

**If enabled, this would surface claude.ai cloud code-sessions over the same cloud-session machinery Remote Control and Teleport ride — [I], with [C] supporting facts.** The mapper `CVl` consumes a **raw** `/v1/code/sessions` row (`{worker_status, config.sources[git_repository], external_metadata, last_event_at, title}`); the claude.ai code-sessions endpoint that serves exactly those raw rows is `GET {BASE_API_URL}/v1/code/sessions` (fetched by `SOr`, 88047/88049 — though `SOr` itself *remaps* them into a different Teleport-TUI shape, so the live source feeding `wVl` would be the raw endpoint, not `SOr`'s output). [C] The cloud bg-agent **create** path (`oW`, 211919) POSTs `${BASE_API_URL}/v1/sessions` (211937) with `anthropic-beta: ccr-byoc-2025-07-29` (211937) and an injected `environment_id` (`NOt`, 172473) + `session_context.sources=[{type:"git_repository", …}]` — i.e. the **same CCR/BYOC cloud-session beta that the Remote Control bridge and Teleport use** (cf. `control/reports/01`), *not* the public Managed-Agents `managed-agents-2026-04-01` beta (that is a separate SDK client at 4208–5340). The `session_`↔`cse_` id-bridging (144747) is the same prefix-stripping `IVl` does. [C] So the dormant remote tab would be a client of the CCR/BYOC `/v1/sessions` + `/v1/code/sessions` plane — the same cloud-session machinery this project's `control`/`ingress` members impersonate — **not** a separate bg backend. [I — the architectural identity; the create beta and endpoints are [C], but no live `wVl→source` edge proves the activation.]

Supporting settings already ship (35153), all gated behind `allow_remote_sessions` / `allow_remote_control` policy: `remote.defaultEnvironmentId` ("Default environment ID to use for cloud sessions" — binds a bg-agent to an `env_`, exactly like the CCR/MA environment concept), `autoUploadSessions` ("Mirror local sessions to claude.ai as view-only"), `remoteControlAtStartup` ("Start Remote Control bridge automatically each session"). [C]

[I] That the live source feeding `wVl` is the raw `/v1/code/sessions` endpoint is inferred from `CVl`'s input shape matching that endpoint's raw row; it is **not** literally `wVl→SOr` (`SOr` remaps the rows, dropping `worker_status`), and no `wVl` body in this build calls it — so the activation wiring is inferred, not proven.

## 10. Relationship to the cloud spectrum & `dispatch-surface.md`

[`dispatch-surface.md`](dispatch-surface.md) frames Dispatch as "off the cloud-engine axis." That holds for the **active transport in 2.1.181** (local socket + detached PTY children; no cloud session record). This deep dive refines the picture: the bg-agent subsystem is **not local-by-construction-forever** — it is a local frontend with a **dormant cloud backend that, once enabled, would surface CCR/BYOC cloud code-sessions** (the `ccr-byoc-2025-07-29` `/v1/sessions` plane that `control`/`ingress` study, not the public `managed-agents-2026-04-01` API that `sessions` impersonates). So the honest statement is:

- **Active path (2.1.181): local.** No member impersonates it because there is no live cloud wire — the surface is a local socket + OS protocol handler.
- **Dormant path (gated off): cloud.** If switched on it would surface `/v1/code/sessions` (the CCR/BYOC cloud-session plane shared with Remote Control & Teleport) in a FleetView "remote" tab — i.e. Dispatch's *remote* tab would be another client of that plane, not a fourth axis.

## Citation index (load-bearing anchors)

| Area | Symbol / fact | line |
|---|---|---|
| entry | `command("agents")` "Manage background agents" | 406541 |
| entry | `mountFleetView` (`r1f`) | 390463 |
| entry | verb pre-parse branch (attach/logs/stop/…) | 408942 |
| entry | `disableAgentView` | 35151 |
| daemon | origins validator `dlc` | 408497 |
| daemon | systemd unit `com.anthropic.claude-daemon` | 283084 |
| daemon | on-demand `daemon run --origin transient` (`zW`) | 323088 / 323110 |
| daemon | `daemonColdStart` setting | 35153 |
| daemon | dispatch-file validation `jac` (256 KiB / 24 h) | 407490 |
| dispatch | `parseDispatch` (`YMo`) | 388768 |
| dispatch | seed-state `Cie`; preSeed `_Io` | 117291 / 324249 |
| dispatch | source enum (shell/slash/fleet/spare/respawn) | 276120 |
| dispatch | forced fork `--fork-session` | 324279 |
| worker | PTY spawn `Bun.spawn([…,"--bg-pty-host",…],{detached})` | 341875 |
| worker | phase validator `bSf`; `tengu_bg_pty_unavailable` | 341934 / 342290 |
| worker | low-mem gate `tzn` (mac-disabled); SIGKILL escalation | 323320 / 407616 |
| worker | env builder `YNl` (`CLAUDE_BG_BACKEND:"daemon"`) | 341888 / 341889 |
| IPC | control socket `nX`/`control.sock`; client `Cb` | 283264 / 283313 |
| IPC | op switch (dispatch/reply/attach/subscribe/…) | 407258 |
| IPC | reply bracketed-paste inject (`xV.reply`) | 342227 |
| security | control.key `Bal` + `timingSafeEqual` (`Wte`) | 283126 / 263606 |
| security | peer-uid `getpeereid`/`EPEERUID` gate | 407086 / 407133 |
| coordinator | predicate `tI` (`CLAUDE_CODE_COORDINATOR_MODE`) | 135372 |
| coordinator | orchestrator system prompt | 135421 |
| coordinator | tool allowlist `MWr=Set([…])` | 135329 |
| coordinator | force-enable tools in `NR` | 252523 |
| teammates | `teammateMode` enum; default in-process | 34620 / 169308 |
| teammates | SendMessage routing; file mailbox `Og` | 251205 / 213154 |
| teammates | child env `CLAUDE_CODE_CHILD_SESSION` (`Eot`) | 168078 |
| remote | stubs `vVl`/`wVl`; poll/guard | 366418 / 366421 / 389551 / 389568 |
| remote | mapper `CVl`; merge `IVl`; status `CPf` | 366424 / 366428 / 366441 |
| remote | source `SOr` = `GET /v1/code/sessions` (remaps rows) | 88047 / 88049 |
| remote | cloud create `oW` → POST `/v1/sessions` (beta `ccr-byoc-2025-07-29`) | 211919 / 211937 |
| remote | settings (defaultEnvironmentId/autoUploadSessions/remoteControlAtStartup) | 35153 |

## Provenance / caveats

`refs/` is local-only / git-ignored (regenerate via `exp/patch-full-claude-binary/extract-bundle.mjs`). This is a **linux x64** build — macOS launchd / Windows service install mechanics are not present as live code and are marked [I]. The remote-backend activation edge (`wVl→SOr`) and the `messagingSock=SDK-socket` identity are the two main [I] load points; everything tagged [C] resolves to quoted code at the cited line. Findings were cross-checked by an adversarial verification pass before commit.
