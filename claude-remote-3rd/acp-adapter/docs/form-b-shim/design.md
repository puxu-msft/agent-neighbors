# Design — Form-B `CLAUDE_CODE_EXECUTABLE` stream-json shim (v2 Stage 6)

> **AS-BUILT (2026-07-08) — SHIPPED.** Both wirings landed and are live-proven end-to-end
> ([`../scenarios/shim-e2e.mjs`](../../scenarios/shim-e2e.mjs); wiring + fidelity gates green on real
> `claude`). This doc is the **design of record**; it is kept as-written EXCEPT for three reconciled
> spots where the shipped code refined the design (marked **[as-built]** inline): **§9.6** — the OUT
> parent dir refuses only a group/other-*writable* dir (a legit `0755` is allowed; it is not forced to
> `0700`), while capture *files* are `0600` unconditionally; **§11** — the shim bin ships with a `bun`
> shebang (the project runs on Bun), so a node-runnable bundled `.mjs` is a roadmap follow-up, not
> shipped; **D5** — the egress shipped exactly as described (in-process JSONL sink + bounded in-memory
> ring). One forward-contract note is added under **§9.2**. Authoritative current state: the
> [`README`](../../README.md) "Below-SDK stream-json tap" section + [`../overview-plan.md`](../overview-plan.md#stage-6--form-b-shim-integration--shipped-2026-07-08);
> phased as-built: [`plan.md`](plan.md).

Status: draft v0.2 (2026-07-08; folds two adversarial reviews — see §14). Audience: implementers.
Builds on [`../overview-design.md`](../overview-design.md) (§ "Form B"), [`../overview-spec.md`](../overview-spec.md) (§2, §6, §9), [`../overview-plan.md`](../overview-plan.md#stage-6--form-b-shim-integration),
and productizes the validated lineage in
[`../../../exp/cc-internals/tools/proto-sniff.mjs`](../../../../exp/cc-internals/tools/proto-sniff.mjs) +
[`../../../exp/cc-internals/tools/cli-proxy.mjs`](../../../../exp/cc-internals/tools/cli-proxy.mjs).

> **Roadmap placement:** v2 "governance gateway" track, Stage 6. Follows Stage 4 (telemetry
> pipeline, shipped: [`src/pipeline/`](../../src/pipeline)) and precedes/parallels Stage 5 (governance
> enforcement, **not built**). This iteration ships **capture with enforce-ready seams** — Stage 5
> later fills the seams without a rewrite.

## 1. Goal (one line)

Tap the SDK↔`claude` stream-json channel — **byte-exact passthrough** both directions + decode every
newline-delimited frame + emit a **versioned frame-record stream** — via **one shared tap core**
hosted two ways: an **in-process spawn hook** (our engine, hybrid) and a **standalone
`CLAUDE_CODE_EXECUTABLE` bin** (foreign/stock adapter). This iteration: the **observe** path is live;
**mutate/deny** are stubbed enforce-ready seams. Passthrough == "all seams off".

## 2. Decisions locked (brainstorm + review, 2026-07-08)

| # | Decision | Rationale |
|---|----------|-----------|
| D1 | **Capture now, enforce-ready seams** | Ship observability without depending on unbuilt Stage 5; seams let governance plug in later with no rewrite. |
| D2 | **Two wirings serve two real use cases** | Standalone bin = govern a *stock* adapter we don't control. Hybrid = below-SDK depth for our *own* fork. |
| D3 | **Method C sink**: emit versioned **JSONL**; the shim/tap carries **no** network exporter | Standalone is a separate process that can't share the in-memory pipeline; a per-subprocess HTTP/OTEL exporter duplicates Stage 4 in the wrong layer. Unification is host-side. |
| D4 | **JSONL is the emission/at-rest format** | Streaming append+flush, crash-partial-tolerance, tail-while-writing, zero serialization deps, `jq`-inspectable; the wire is already ndjson. Columnar/binary are downstream **compaction** targets (§10), strictly worse for a live append+tail stream. |
| D5 | **Unification built this iteration** — hybrid's production egress is the **JSONL sink written in-process** (via `emit.ts`, when `OUT` is set) — *no cross-process file-tail round-trip* (the win vs the rejected "engine tails the shim file" approach) — plus an optional **bounded** in-memory ring for future in-process consumers/tests; standalone writes the same JSONL as a subprocess | Closes the loop this cycle with a real, bounded egress. **Revised (Arch-4):** target is a *new* `ShimFrameSink`, NOT the content-free `TurnRecord` sink (§5, §7). **Revised (plan-review F3):** the in-memory sink is bounded (drop-oldest) — an unbounded record buffer with no consumer would leak on a long session. **[as-built]** Shipped exactly so: `createJsonlSink` (in-process, when `OUT` is set) is the egress; `createMemorySink` is the bounded (default 1024, drop-oldest) in-memory ring for the no-`OUT` / in-process-consumer path. |
| D6 | **Content-bearing capture is default-OFF, loud opt-in** | `raw` frames carry plaintext prompts / tool args / outputs / secrets; redaction (Stage 5) is not active. Explicit `CLAUDE_ACP_SHIM_CAPTURE=frames` + a warning gate it (§8). |
| **D7** | **Hybrid uses the SDK's `spawnClaudeCodeProcess` seam (in-process tap); the bin is for standalone only** | **Adopted from review (Arch-2).** The seam hands us the SDK's already-resolved `{command,args,cwd,env,signal}` — dissolving real-claude resolution (Arch-1), env-replace (Arch-3), and orphan reaping (Arch-5) for hybrid in one move. The env-var+bin mechanism is kept **only** where it's unavoidable: the foreign wiring. |

## 3. Architecture

```
 SHARED TAP CORE (host-agnostic):  decode.ts · intercept.ts · record.ts · emit.ts
        ▲                                                        ▲
        │ hosted in-process                                      │ hosted as a subprocess
 ┌──────┴─────────────────────────────┐              ┌───────────┴──────────────────────────┐
 │ HYBRID (our engine)                │              │ STANDALONE (foreign/stock adapter)     │
 │ src/shim/spawn-hook.ts:            │              │ bin/claude-acp-shim (src/shim/main.ts):│
 │  sdk.query({ options:{             │              │  a foreign adapter sets                │
 │    spawnClaudeCodeProcess: hook }})│              │  CLAUDE_CODE_EXECUTABLE=<bin>          │
 │  hook(SpawnOptions)→SpawnedProcess:│              │  reads process.stdin/stdout            │
 │   child = spawn(real, argv, env,   │              │  spawns real claude (§7 resolution)    │
 │            signal)  ← SDK-resolved  │              │  emits JSONL (Method C)                │
 │   wrap child.stdio with tap core   │              │                                        │
 │   feed ShimFrameSink (in-memory)   │              │                                        │
 │   +optional JSONL                  │              │                                        │
 └────────────────────────────────────┘              └────────────────────────────────────────┘
```

- **Passthrough is decoupled from decode.** Bytes are forwarded synchronously in the data handler
  *before* any await; decode/emit run off a copy. A decode bug can't reorder or corrupt the wire
  (fail-open). **Backpressure is honored** (review Arch-6): the forwarding leg respects `.write()`
  backpressure (pause/resume or `stream.pipeline` with a passive tap) — the prototypes ignore it and
  would buffer unboundedly under a slow consumer.
- **Hybrid tap is in-process** (D7): the SDK's `spawnClaudeCodeProcess(opts): SpawnedProcess`
  ([sdk.d.ts:1965](../../node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts)) gives us `opts.command`
  (the SDK-resolved native claude — musl/glibc/bunfs already handled by the SDK), `opts.args` (the
  full stream-json argv), `opts.env` (already merged), and `opts.signal` (a *graceful* forwarded
  abort: fires only after stdin-EOF + ~2 s). We spawn the real child and return a `SpawnedProcess`
  **per the pinned wrapper contract in §6b** (stdin `end()`→child EOF, backpressure-honoring stdout,
  full kill/getter/listener delegation, `opts.signal` forwarded to the real spawn) — this is the
  load-bearing part of D7, not a detail. No file, no path guessing.
- **Standalone tap is a subprocess** — genuinely separate; JSONL is its only egress (Method C).

## 4. Components (single-purpose, independently testable)

| Module | Responsibility | Host |
|--------|----------------|------|
| `src/shim/decode.ts` | ndjson framing (partial-line buffer) + **version-tolerant** classify → `{type, subtype?, correlationId?, build?}`; unknown → `type:"unknown"`. **Owns** version tolerance (review Arch-9). | shared |
| `src/shim/intercept.ts` | Ordered stages `observe → mutate(stub:identity) → deny(stub:never)` + verdict. All-off == identity. | shared |
| `src/shim/record.ts` | `ShimFrameRecord` builder + CAPTURE-gated `raw`; serializer. | shared |
| `src/shim/emit.ts` | Records → JSONL append (mode `0600`) + bounded rotation + flush; crash-partial-safe. | shared |
| `src/shim/tap.ts` | Wire a stdin/stdout pair through decode→intercept→(forward + record→sink); backpressure-aware. | shared |
| `src/shim/sink.ts` | `ShimFrameSink` interface + a JSONL sink + an in-memory sink (hybrid). **Separate** from `pipeline/` `TelemetrySink` (§5). | shared |
| `src/shim/config.ts` | Parse `CLAUDE_ACP_SHIM*` → validated `ShimConfig`; fail-closed on contradictions. | shared |
| `src/shim/main.ts` | **Standalone host.** argv/env parse, resolve real claude (§7), run the tap, JSONL out, signal/orphan handling (§9.5). Built to `bin/claude-acp-shim` (ship the `.mjs` too, §9.6). | bin |
| `src/shim/spawn-hook.ts` | **Hybrid host.** Build the `spawnClaudeCodeProcess` hook; spawn real child; return a tap-wrapped `SpawnedProcess`; feed the in-memory `ShimFrameSink`. | engine |
| `src/shim/wire.ts` | **Engine glue.** When `CLAUDE_ACP_SHIM=on`, inject the hook into LocalSdkDriver query options ([`src/driver/local-sdk.ts`](../../src/driver/local-sdk.ts)); enforce the operator-lock strip (§9.2); surface shim stderr/diagnostics via engine logs (§9.7). | engine |

## 5. Frame-record envelope (contract + enforce-ready seam)

```ts
interface ShimFrameRecord {
  schemaVersion: 1;
  ts: string;               // ISO-8601 emit time
  dir: "in" | "out";        // in = SDK→claude, out = claude→SDK
  seq: number;              // monotonic per-process; sink side detects gaps/loss
  sessionId?: string;
  frameType: string;        // system | assistant | user | result | control_request | control_response | stream_event | "unknown"
  frameSubtype?: string;    // init | hook_* | ...
  correlationId?: string;   // control_request/response request_id
  build?: string;           // claude_code_version, from system:init
  raw?: unknown;            // ★CONTENT-BEARING★ full original frame — ONLY when CAPTURE=frames (§8)
  // Stage 5 later attaches: mutated?, denied?, redactions?[]  — additive; spine unchanged.
}
```

- **Distinct stream from `TurnRecord`** ([`src/pipeline/record.ts`](../../src/pipeline/record.ts), which
  is *content-free by construction*: closed type + runtime key-whitelist). `ShimFrameRecord` is
  per-frame and content-bearing. The two are **separate streams with separate sinks**.
- **Why hybrid does NOT feed the `TurnRecord` sink** (review Arch-4 + Sec-§5): our engine *already*
  derives content-free `TurnRecord`s from the SDK stream in-process (Stage 4). The shim's value-add is
  the *below-SDK raw frames the SDK abstracts away* — those go to the new `ShimFrameSink` (raw/audit),
  never verbatim into the content-free telemetry sink. A per-turn unified projection would require a
  frame→turn reducer (which duplicates Stage 4) — **out of scope this iteration** (§10).

## 6. Two wirings

**Standalone / foreign adapter.** A stock `claude-agent-acp` we don't control sets
`CLAUDE_CODE_EXECUTABLE=/path/to/bin/claude-acp-shim` (or the `.mjs`, §9.6). The bin resolves the real
claude (§7), taps, writes JSONL. Trust model = "whoever controls the launch env" (§9.7 caveat).

**Hybrid (our engine).** `CLAUDE_ACP_SHIM=on` → `wire.ts` injects `spawnClaudeCodeProcess` into the
LocalSdkDriver query options. The tap runs in-process; below-SDK frames flow to the in-memory
`ShimFrameSink` (+ optional JSONL). `off` (default) = byte-identical to today (no hook, zero cost).

## 6b. Hybrid `SpawnedProcess` wrapper contract (review Arch round-2, MAJOR — load-bearing)

The `spawnClaudeCodeProcess` hook returns an object the SDK's `ProcessTransport` fully exercises
([`SpawnedProcess` sdk.d.ts:6105](../../node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts)). A
tap-wrapped process satisfies the contract, **but the graceful stdin-EOF→~2 s teardown works only if
these are wired** — omit them and every hybrid turn silently degrades to the SDK's 2 s hard-kill:

- **stdin (Writable):** forward bytes to `child.stdin` **and propagate `end()`→`child.stdin.end()`**
  (a `PassThrough` piped to `child.stdin` does this natively; a manual tee must call
  `child.stdin.end()` on its own `_final`/`'finish'`). The SDK's graceful shutdown *is*
  `processStdin.end()` — no EOF propagation ⇒ CLI `gracefulShutdown` never runs. Must expose a real
  `write()` boolean (backpressure — the SDK checks it) and `writableEnded`.
- **stdout (Readable):** the readable end of a **backpressure-honoring `pipeline`/Transform tap**, not
  a flowing-mode `child.stdout.on('data')` manual tee (which drops downstream backpressure, Arch-6).
- **spawn call:** `spawn(opts.command, opts.args, { cwd: opts.cwd, env: sanitize(opts.env),
  signal: opts.signal })`. **Pass `opts.signal`** (the forwarded, post-grace signal) — **never the
  caller's raw `abortController.signal`** (the SDK docstring warns it races ahead of the grace path;
  on Windows `TerminateProcess` is instant/uncatchable). `sanitize` = §9.4 child-env scrub.
- **delegation:** `kill(sig)`→`child.kill(sig)` (the SDK's global exit-reaper calls this — no
  delegation ⇒ orphaned claude on SDK-process exit, §9.5), `killed`/`exitCode` getters mirror the
  child, `on/once/off('exit','error')` mirror the child (surface spawn errors like ENOENT on a bad
  real path).

## 7. Resolving the real `claude` — **standalone bin only** (hybrid gets it free via D7)

Hybrid no longer resolves anything: `spawnClaudeCodeProcess` hands us `opts.command`. The **bin**
resolves the real claude, first hit wins:

1. `CLAUDE_ACP_SHIM_REAL_EXECUTABLE` env (explicit).
2. Trailing `-- <real-claude> [args]` argv.
3. `claude` on `PATH`.

**Not adopted (review Arch-1):** `require.resolve` of the SDK's bundled cli — the built-in executable
is a **native ELF binary chosen by private musl/glibc logic** and, under Bun-bundled deployments,
lives in `$bunfs` extracted to a runtime temp path; the SDK exports no resolver. Reverse-engineering it
is brittle across SDK versions and impossible for the bunfs case. Hybrid sidesteps this entirely (D7);
the bin uses explicit/PATH resolution only.

**Argv discipline (review Arch-10):** proto-sniff's positional-sniff (first non-flag = real) **must
NOT** survive into the product — fed the SDK argv (`--output-format stream-json --verbose
--input-format stream-json`) it would parse `real="stream-json"`. The bin forwards *all* SDK-supplied
argv to the real claude unchanged and only takes the real path from env / explicit `--`.

## 8. Version gating / fail-open

`decode.ts` owns version tolerance: unknown `type`/`subtype` → `frameType:"unknown"`, **still
byte-exact forwarded**; decode/emit failures are caught, never reach the wire. `src/version.ts`
(`parseClaudeVersion`, `claudeBuildFromInit`, `FIXTURE_CLAUDE_BUILD`) is reused **only** to extract
the build string for the record + a drift note — it does not provide decode tolerance (review Arch-9).

## 9. Security invariants (folded from the security review — all "make-default-safe")

**9.1 Trace is classification-only unless CAPTURE=frames (Sec-F1, BLOCKER-for-leak).** The productized
trace/`CLAUDE_ACP_SHIM_TRACE` emits **classification metadata only** (type/subtype/dir/seq/counts/
latency) — it MUST NOT port proto-sniff's `preview(textOf(...))` text/delta/tool-arg previews, which
are content-bearing. Any preview-bearing output is the same tier as `raw`: gated by `CAPTURE=frames`,
same warning, same operator-lock.

**9.2 Operator-lock enforcement seam (Sec-F2 + N1).** `wire.ts` MUST, before the query options/env are
composed, **strip/reject** client-supplied `_meta.claudeCode.options` that could bypass the tap, on
**two** doors:
  - **env door:** any `options.env` key matching `CLAUDE_ACP_SHIM*` or `CLAUDE_CODE_EXECUTABLE`.
  - **tap-selecting SDK-options door (N1):** `options.spawnClaudeCodeProcess`, `options.pathToClaudeCodeExecutable`,
    and `options.stderr` — a client-set hook/path/stderr would otherwise **replace our tap** (capture
    bypass), point execution at a non-shim binary, or redirect diagnostics, escaping the capture/audit
    policy without touching an env var.

The operator-injected shim env **and** `spawnClaudeCodeProcess` hook are applied **last (highest
precedence)**, mirroring the env-only pattern in [`src/websearch/config.ts`](../../src/websearch/config.ts) /
[`src/pipeline/config.ts`](../../src/pipeline/config.ts). Required: a fail-closed validator + tests that a
client `options.env` cannot flip `CAPTURE`/`SHIM` or move `OUT`, **and** that a client
`options.spawnClaudeCodeProcess`/`options.pathToClaudeCodeExecutable` cannot displace the tap.
(`spec.md §6` already flags that the stock path lets a whole SDK `Options` through per session — this is
the lock for the shim-relevant subset.)

> **[as-built]** The operator-lock strip (`stripClientOptions` in `wire.ts`) shipped and is unit-tested,
> but it is a **forward contract**: the production local path (`local-sdk.ts`) has no client-supplied
> options surface today, so `clientMeta` is `undefined` and the strip is inert (a no-op on `undefined`).
> When a client-options surface IS wired, it MUST route the client `_meta.claudeCode.options` through
> `stripClientOptions` → merge → set the operator's `spawnClaudeCodeProcess` **last** (operator-last),
> so the lock is enforced at the moment it becomes reachable — not retrofitted.

**9.3 Env is REPLACED not merged (Arch-3).** `sdk.mjs` uses `env:c={...process.env}` as a destructuring
*default* — supplying `options.env` replaces the environment. `wire.ts`/`spawn-hook.ts` MUST compose
into the merged map (`{...process.env, ...shimVars}`, as [`src/frontend/server.ts:86`](../../src/frontend/server.ts)
and `envForSession` already do), else the child loses PATH/HOME/ANTHROPIC_API_KEY. In hybrid via the
seam, `opts.env` is already correct — only the standalone bin composes.

**9.4 Child-env sanitize — no shim recursion (Sec-F4).** Before spawning the real claude, the tap host
MUST delete `CLAUDE_CODE_EXECUTABLE` and set `CLAUDE_ACP_SHIM=off` in the child env (forwarding
credentials etc. intact), else a nested SDK use inside claude re-points at the shim → nested capture /
fork loop. Stated as an invariant.

**9.5 Orphan reaping is an invariant, not an open question (Sec-F5 + Arch-5).** SDK teardown is
SIGTERM→SIGKILL@5s. The tap host MUST trap SIGTERM/SIGINT/SIGHUP → forward to child → exit on child
exit, and treat **stdin EOF** as shutdown. Hybrid via the seam additionally gives the engine the child
handle + the graceful `opts.signal`, so the engine kills the tree on query teardown (same discipline as
the existing subprocess reaper; guards the WSL orphan-accumulation failure mode).

**9.6 `CLAUDE_ACP_SHIM_OUT` file safety (Sec-F3).** `emit.ts` opens the JSONL with mode `0600` (dirs
`0700`), refuses (fail-closed) a target that is group/other-readable or a symlink escaping the intended
dir (`O_NOFOLLOW` / realpath check); rotation successors are never world-readable.

> **[as-built]** The shipped `emit.ts` refines this: capture **files are `0600` unconditionally**
> (`O_NOFOLLOW`, plus fail-closed refusal of a group/other-*accessible* target, a hardlinked target
> `nlink>1`, or any symlink), and rotation successors inherit `0600` via `rename`. The **parent dir** is
> NOT forced to literal `0700`: a fresh dir is created `0700`, but an *existing* dir is left as the
> operator set it and refused ONLY if it is group/other-**writable** (`mode & 0o022`) — so a legitimate
> `0755` capture dir is accepted, while a writable dir (which would let another user relink the file out
> from under `O_NOFOLLOW` between opens) is a fail-closed config error. The check is on *writability*,
> not the exact `0700` bits.

**9.7 Bounded retention + trust-model honesty (Sec-F6, F7).** Rotation keeps a **bounded ring**
(max count / total bytes, drop-oldest) — captured files are secrets under the operator's retention
policy. The operator-lock (9.2) is an **engine-front-end** guarantee; the **standalone bin trusts its
launch env** — a foreign adapter forwarding per-session `options.env` inherits the footgun and must
apply the same whitelist. Documented, not silently assumed.

**9.8 Diagnostics visibility in hybrid (Arch-7 + N2).** The SDK sets the child's stderr to `"ignore"`
unless `options.stderr` is set. So the D6 capture warning + fail-closed messages MUST be surfaced
through a channel the engine reads (`wire.ts` logs them itself, since the hook runs in-process) — not
the child stderr, which is discarded. **Invariant (N2):** because raw frames now live *in the engine
process*, diagnostic/error logs MUST NOT include `raw` — a careless `log.error("emit failed", record)`
would leak plaintext prompts/secrets into engine logs (a leak the old subprocess-JSONL design
structurally prevented). Diagnostics log only `seq`/`dir`/`frameType`/`frameSubtype`/`correlationId`,
the same discipline as `record.ts`'s key-whitelist.

## 9b. Config surface (`CLAUDE_ACP_SHIM*`)

| Env | Default | Meaning |
|-----|---------|---------|
| `CLAUDE_ACP_SHIM` | `off` | `on` = engine auto-wires the in-process tap (hybrid, D7). |
| `CLAUDE_ACP_SHIM_REAL_EXECUTABLE` | — | Real `claude` path — **standalone bin only** (hybrid gets it from the seam). |
| `CLAUDE_ACP_SHIM_OUT` | — | File/dir for JSONL (mode `0600`/`0700`, §9.6). Absent → no JSONL. |
| `CLAUDE_ACP_SHIM_CAPTURE` | `off` | `frames` = include `raw` + preview traces (content-bearing, §8/§9.1). |
| `CLAUDE_ACP_SHIM_TRACE` | `off` | `on` = classification-only trace (§9.1). |
| `CLAUDE_ACP_SHIM_ROTATE_BYTES` | `104857600` | JSONL rotation threshold. |
| `CLAUDE_ACP_SHIM_RETAIN` | `8` | Max rotated files in the bounded ring (§9.7). |

Fail-closed at startup on contradictions (e.g. `CAPTURE=frames` with no `OUT`). All shim vars are
operator-locked (§9.2, §9.7).

## 10. Non-goals this iteration (roadmap, not cut)

- **Governance enforcement (Stage 5)** — mutate/deny are stubs.
- **Frame→turn reducer / unified per-turn shim telemetry** — hybrid engine already has `TurnRecord`s; a
  below-SDK reducer duplicating Stage 4 is deferred (§5).
- **Downstream columnar/SQLite compaction** of the JSONL — engine-side/offline analytics.
- **Network exporter inside the tap** — precluded by Method C (D3).
- **Persistent raw-audit sink** (content-bearing → durable store) — needs Stage-5 redaction first
  (fail-closed-for-audit); this iteration writes local JSONL under explicit opt-in only.

## 11. Cross-platform / runtime (review Arch-8)

> **[as-built, updated 2026-07-08]** The shipped `bin/claude-acp-shim` is an **extensionless bin with a
> `#!/usr/bin/env bun` shebang** (the project runs on Bun; the bun shebang suffices for the foreign-Unix
> wiring). The **node-runnable bundled `.mjs`** (once a roadmap follow-up) **is now shipped**: `bun run
> build` emits `dist/claude-acp-shim.mjs` from a dedicated `.ts` entry (`src/shim/standalone-entry.ts`)
> with a `#!/usr/bin/env node` shebang + exec bit, `--target=node`. The shim host (`main.ts`) is
> runtime-agnostic (zero Bun deps, verified) so it runs identically under node and bun; a subprocess
> smoke (`test/dist-smoke.test.ts`) drives the built `.mjs` under **real node** with byte-exact
> passthrough. **Known limitation (NOT closed):** the host's real-cli spawn (`main.ts:133`) is a bare
> `spawn(exe, args)` — it does **not** replicate the SDK's prepend-runtime logic, so a **JS** real-cli
> still fails (native binaries and shebang'd scripts are fine). The hybrid wiring (`CLAUDE_ACP_SHIM=on`,
> in-process) sidesteps the bin entirely and is the recommended default.
>
> **Correction to the bullet below:** empirically (`grep execPath sdk.mjs` = 0) the SDK does **not**
> prepend `node|bun` when `pathToClaudeCodeExecutable` is a `.mjs`; it `spawn`s the path **directly**.
> That is why the shipped `.mjs` needs a real shebang + exec bit (both provided). The "SDK runs `node|bun
> <shim>`" wording below is inaccurate for this SDK version and is kept only for historical record.

- Point `pathToClaudeCodeExecutable`/`CLAUDE_CODE_EXECUTABLE` at the **`.mjs`**, not an extensionless
  bin: the SDK's `CB(path)` treats non-`.js/.mjs/...` paths as native binaries and execs them directly
  (no shebang on Windows). A `.mjs` → SDK runs `node|bun <shim>` cross-platform. Ship the extensionless
  bin only for the foreign-Unix case.
- ~~The script-path host is launched under the **SDK's own runtime** (`bun` if the SDK runs under bun,
  else `node`) — the shebang is ignored.~~ **[corrected 2026-07-08 — see banner]** empirically the SDK
  does NOT prepend a runtime for a `.mjs` at `pathToClaudeCodeExecutable`; it `spawn`s it directly, so
  the shebang + exec bit ARE used (both shipped on `dist/claude-acp-shim.mjs`). The tap host must be
  **runtime-agnostic** (node + bun) and, if it must spawn a **JS** real-cli, replicate the SDK's
  prepend-runtime logic (`spawn(real)` fails on a `.js`). For the default native-binary real, direct
  spawn is fine.
- `NODE_OPTIONS` is deleted by the SDK before spawn — the host cannot rely on it.

## 12. Testing

- **Unit:** decode (framing / partial line / unknown frame / correlation); record serializer (CAPTURE
  gate drops `raw`); intercept seam identity; config (defaults, contradictions fail-closed);
  **operator-lock strip** (client `options.env` shim vars rejected AND client
  `options.spawnClaudeCodeProcess`/`pathToClaudeCodeExecutable`/`stderr` cannot displace the tap, 9.2/N1);
  **env compose** (child keeps
  PATH/API key, 9.3); **child-env sanitize** (CLAUDE_CODE_EXECUTABLE deleted, SHIM=off, 9.4).
- **Integration (both hosts):** feed recorded stream-json fixtures ([`test/fixtures/`](../../test/fixtures))
  through (a) the bin and (b) the spawn-hook; assert **stdout bytes == stdin passthrough bytes**
  (independent oracle) AND records produced; **crash-partial** (kill mid-stream → JSONL parses to last
  complete record); **backpressure** (slow consumer → bounded memory, 3/§Arch-6); **orphan** (kill the
  host → no stranded claude, 9.5); **graceful teardown (hybrid, §6b oracle)** — on normal query close
  the child observes stdin EOF and exits via `gracefulShutdown` (NOT the 2 s hard-kill), and on cancel
  the child is dead within grace+ε: the independent oracle that stdin-`end()` propagation + `opts.signal`
  forwarding are actually wired; **file perms** `0600`/`0700` (9.6).
- **E2E (real-claude gate, opt-in):** `CLAUDE_ACP_SHIM=on` end-to-end turn under the hybrid hook; assert
  the turn completes AND the `ShimFrameSink` sees below-SDK frames. Behind the scenarios real-claude gate
  ([`scenarios/README`](../../scenarios)).

## 13. Not-adopted alternatives (recorded)

- **Env-var+bin mechanism for hybrid** — rejected for hybrid (Arch-1/3/5 footguns); kept for the foreign
  wiring where it's unavoidable. (D7)
- **`require.resolve` of the SDK cli for hybrid real-claude resolution** — rejected (native/musl/bunfs,
  no exported resolver). (§7)
- **Feeding shim frames into the content-free `TurnRecord` sink** — rejected (schema + content mismatch;
  would need a frame→turn reducer duplicating Stage 4). New `ShimFrameSink` instead. (§5, Arch-4)
- **Per-subprocess network exporter (HTTP/OTEL) in the shim** — rejected (duplicates Stage 4 in the
  wrong layer). Method C. (D3)

## 14. Review provenance

Two adversarial reviews (2026-07-08) drove v0.2. **Architecture/feasibility** (verdict FIX-THEN-SHIP):
adopt `spawnClaudeCodeProcess` for hybrid (Arch-2, → D7), env-replace (Arch-3, §9.3), ShimFrameSink not
TurnRecord sink (Arch-4, §5), orphan mechanism (Arch-5, §9.5), backpressure (Arch-6, §3), stderr
swallowed (Arch-7, §9.8), cross-platform runtime (Arch-8, §11), version.ts scope (Arch-9, §8), argv
discipline (Arch-10, §7). **Security** (verdict FIX-DEFAULTS-THEN-SHIP): trace content-bearing (F1,
§9.1), operator-lock seam (F2, §9.2), file perms (F3, §9.6), child-env recursion (F4, §9.4), orphan
(F5, §9.5), retention (F6, §9.7), standalone trust (F7, §9.7); confirmed §D6 (content default-off) and
§5 (separate streams) sound. **Closure (round 2):** security verified F1/F3/F4/F5/F6/F7 resolved and
raised N1 (widen §9.2 operator-lock to reject client `spawnClaudeCodeProcess`/`pathToClaudeCodeExecutable`/
`stderr`, not just env) + N2 (§9.8 diagnostics must never log `raw`) — both folded here → security
verdict SECURE-DEFAULTS-OK. **Architecture closure (round 2):** 9/10 findings AGREED; one MAJOR
spec-completeness gap raised — pin the hybrid `SpawnedProcess` wrapper contract (stdin `end()`→child
EOF propagation, `opts.signal`→real-spawn forwarding, kill/getter/listener delegation, backpressure)
+ a graceful-teardown integration oracle — folded here as §6b + §12. **Both loops fully closed:**
security → SECURE-DEFAULTS-OK; architecture → FINAL SIGN-OFF, all 10 findings AGREED, verdict SHIP
(design-level, no blocking architecture issues). All findings adopted.
