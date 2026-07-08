# Form-B Shim — Implementation Plan (TDD)

> **For agentic workers:** REQUIRED SUB-SKILL: use `superpowers:subagent-driven-development` (recommended)
> or `superpowers:executing-plans` to implement this task-by-task. Steps use `- [ ]` for tracking.

Spec/design of record: [`form-b-shim-design.md`](form-b-shim-design.md) (v0.2, both design reviews closed:
security SECURE-DEFAULTS-OK, architecture FINAL SIGN-OFF). This plan folds **two plan reviews** (see
"Plan review record"). Delivery: subagent-driven in a fresh session — kickoff in
[`form-b-shim-kickoff.md`](form-b-shim-kickoff.md).

**Goal:** Ship Form-B (v2 Stage 6) — a stream-json tap over the SDK↔`claude` channel, byte-exact
passthrough + versioned JSONL frame records, capture live with mutate/deny stubbed as enforce-ready seams.
Two hosts: a standalone `CLAUDE_CODE_EXECUTABLE` bin and an in-process hybrid spawn-hook.

**Architecture:** One host-agnostic tap core (`decode·record·intercept·config·sink·emit·tap`) hosted two
ways — `main.ts` (standalone subprocess, JSONL egress) and `spawn-hook.ts` (hybrid, in-process via the
SDK's `spawnClaudeCodeProcess`, JSONL egress + bounded memory ring), wired by `wire.ts` under `CLAUDE_ACP_SHIM=on`.

**Tech Stack:** TypeScript, Bun (`bun test`), `@anthropic-ai/claude-agent-sdk`, `node:child_process`,
`node:stream` (`PassThrough`/`pipeline`), `node:fs`. No new runtime deps. (Bun harness verified: `O_NOFOLLOW`,
`pipeline`/`PassThrough`, mode bits on ext4, subprocess spawn all work.)

## Global Constraints (copied from the spec — apply to every task)

- **Runtime-agnostic** (node + bun); the script host runs under the SDK's own runtime, shebang ignored (§11).
  No reliance on `NODE_OPTIONS` (SDK deletes it). **In tests spawn `process.execPath`, never a literal `'node'`.**
- **Byte-exact passthrough decoupled from decode** — forward bytes synchronously before any await; decode/emit
  failures are caught + counted, **never reach the wire** (§3, §8). This fail-open is a *tested* invariant (P3).
- **Backpressure honored** — never flowing-mode `on('data')` tee; use `pipeline`/`PassThrough`, respect
  `write()` return (§3, Arch-6). Tested by asserting `write()===false` propagates + src is paused (P3).
- **Content-bearing `raw` is CAPTURE-gated at record construction** — default `CLAUDE_ACP_SHIM_CAPTURE=off`
  ⇒ metadata-only; loud warning on opt-in (stderr for bin, engine `log` for hybrid). Trace is
  classification-only unless `CAPTURE=frames` (§9.1). **Diagnostics/error logs MUST NOT contain `raw`** (§9.8/N2).
- **Config operator-locked** — engine strips client `_meta.claudeCode.options` `env` keys matching
  `CLAUDE_ACP_SHIM*`/`CLAUDE_CODE_EXECUTABLE` **and** the options `spawnClaudeCodeProcess`/
  `pathToClaudeCodeExecutable`/`stderr`; operator values last (§9.2/N1).
- **Hybrid must NOT rewrite `options.env`** — `params.env` carries shipped per-session isolation
  (`CLAUDE_CONFIG_DIR/<sid>` + intercom namespace, [`src/frontend/server.ts:86`](../src/frontend/server.ts)
  `makeEnvForSession`). `shimQueryOptions` sets ONLY `spawnClaudeCodeProcess` + strip; leaves `options.env`
  intact (plan-review F1). **Only the standalone bin composes `{...process.env, ...}`** (§9.3).
- **Child-env sanitize before spawn** — delete `CLAUDE_CODE_EXECUTABLE`, set `CLAUDE_ACP_SHIM=off`, keep
  PATH/HOME/`ANTHROPIC_API_KEY` (§9.4). Applies to both hosts (the hook `sanitize`s `opts.env`).
- **`CLAUDE_ACP_SHIM_OUT` files `0600`/dirs `0700`, `O_NOFOLLOW`/realpath refusal, non-world-readable
  rotations, bounded ring (`CLAUDE_ACP_SHIM_RETAIN`, default 8)** (§9.6, §9.7).
- **Orphan-reaping invariant** — trap SIGTERM/SIGINT/SIGHUP → forward → exit on child exit; stdin EOF =
  shutdown (child self-closes); hybrid delegates to the child handle + graceful `opts.signal` (§9.5).
- **`CLAUDE_ACP_SHIM=off` (default) = byte-identical to today, zero cost** (no hook, no host); tested by an
  identity check on the query options when off.
- Tests: `bun test`, flat `test/<topic>.test.ts`; fixtures in `test/fixtures`, helpers in `test/support`.
- Commit discipline: pathspec `git add -- <paths>`, never `-A`; conventional commits; commit each green
  deliverable (Phases 3/4 have two commit boundaries each: tap|main, spawn-hook|wire).

---

## Phase 0 — de-risk D7: `spawnClaudeCodeProcess` probe (KEPT under exp/, per repo PoC-retention)

The hybrid design rests on: (1) the SDK calls `options.spawnClaudeCodeProcess(opts)` with resolved
`{command,args,env,signal}`; (2) a wrapped `SpawnedProcess` (PassThrough stdin/stdout piped to a real child)
flows frames end-to-end; (3) propagating stdin `.end()` triggers the CLI's **graceful** shutdown, not the 2 s
hard-kill. Prove before building.

- [ ] Create `exp/form-b-probe/probe.mjs`: `sdk.query({ prompt:<one message>, options:{ spawnClaudeCodeProcess(o){ const c=spawn(o.command,o.args,{cwd:o.cwd,env:o.env,signal:o.signal,stdio:['pipe','pipe','inherit']}); const inTap=new PassThrough(); inTap.pipe(c.stdin); const outTap=new PassThrough(); c.stdout.pipe(outTap); return { stdin:inTap, stdout:outTap, get killed(){return c.killed}, get exitCode(){return c.exitCode}, kill:s=>c.kill(s), on:(e,l)=>c.on(e,l), once:(e,l)=>c.once(e,l), off:(e,l)=>c.off(e,l) }; } } })`. Log every `o.command`/`o.args`, count frames on `outTap`, time stdin-`end`→child-exit, and record which `SpawnedProcess` methods the SDK actually calls.
- [ ] Run against a logged-in `claude`. Confirm frames flow, the turn completes, and child exit follows stdin EOF **fast** (< the ~2 s grace ⇒ graceful fired). If ~2 s, `.end()` propagation is wrong — fix until graceful.
- [ ] Also in Phase 0: **record a real stream-json fixture** — run `proto-sniff --jsonl` (or the probe with a dump) once and save `test/fixtures/shim-stream.in.jsonl` / `.out.jsonl` (the in/out frames Phases 1/3 assert against). Commit these fixtures.
- [ ] Write `exp/form-b-probe/FINDINGS.md`: confirmed `opts` shape, graceful-teardown timing, `SpawnedProcess` methods the SDK exercised, fixture provenance. **Commit `exp/form-b-probe/` + the fixtures** (repo PoC-retention rule — findings must live in a durable doc, not only a commit message; plan-review F5).

**Gate:** D7 mechanics proven on real `claude`; fixture + FINDINGS committed, before `spawn-hook.ts`.

---

## Phase 1 — shared pure core: decode · record · config · intercept (unit-tested, zero I/O)

**Files:** Create `src/shim/decode.ts`, `src/shim/record.ts`, `src/shim/config.ts`, `src/shim/intercept.ts`;
Test `test/shim-decode.test.ts`, `test/shim-record.test.ts`, `test/shim-config.test.ts`, `test/shim-intercept.test.ts`.
(Four independent files → fan out to 4 subagents.)

**Interfaces (Produces):**
```ts
// decode.ts
export interface DecodedFrame { type: string; subtype?: string; correlationId?: string; build?: string; }
export function classifyFrame(obj: unknown): DecodedFrame;         // unknown/garbage shape → { type:"unknown" }
export class FrameSplitter { push(chunk: Buffer): { line: string; obj: unknown | undefined }[]; }
//   partial-line-safe ndjson framing FOR DECORATION ONLY (raw bytes forwarded elsewhere, never rebuilt here);
//   obj=undefined when JSON.parse throws (no throw to caller).
// record.ts
export interface ShimFrameRecord { schemaVersion: 1; ts: string; dir: "in"|"out"; seq: number;
  sessionId?: string; frameType: string; frameSubtype?: string; correlationId?: string; build?: string; raw?: unknown; }
export function buildRecord(a:{ dir:"in"|"out"; seq:number; frame:DecodedFrame; obj:unknown; captureRaw:boolean; sessionId?:string }): ShimFrameRecord;
export function serializeRecord(r: ShimFrameRecord): string;       // one JSONL line; key-whitelist (mirrors pipeline/record.ts)
export function redactForLog(r: ShimFrameRecord): object;          // §9.8/N2: seq/dir/frameType/frameSubtype/correlationId ONLY — never raw
// config.ts
export interface ShimConfig { on:boolean; realExecutable?:string; out?:string; capture:"off"|"frames"; trace:boolean; rotateBytes:number; retain:number; }
export function readShimConfig(env: Record<string,string|undefined>): ShimConfig;   // throws ShimConfigError on contradiction
export class ShimConfigError extends Error {}
// intercept.ts
export type Verdict = { frame: unknown; forward: boolean; };
export function intercept(obj: unknown, dir:"in"|"out"): Verdict;  // stub: { frame:obj, forward:true } — observe live; mutate=identity; deny=never
```

**TDD (failing test → `bun test test/shim-<m>.test.ts` see fail → implement → pass → commit):**
- `decode`: `classifyFrame({type:"system",subtype:"init",claude_code_version:"2.1.9"})`→`{type:"system",subtype:"init",build:"2.1.9"}`; `{type:"control_request",request_id:"r1"}`→`correlationId:"r1"`; `{foo:1}`→`{type:"unknown"}`; `"garbage"`→`{type:"unknown"}`. `FrameSplitter.push` reassembles a frame split mid-line across two `push()`; a non-JSON line → `{line,obj:undefined}` (no throw). Reuse `parseClaudeVersion`/`claudeBuildFromInit` from [`../src/version.ts`](../src/version.ts) for build extraction only (§8).
- `record`: `captureRaw:false` omits `raw`; `true` includes it. `serializeRecord` round-trips via `JSON.parse`, keys ⊆ whitelist, an injected extra field is dropped (whitelist at serializer). `redactForLog` output contains none of `raw` and only the five metadata keys (N2 unit).
- `config` (**table-driven property, not one sample — plan-review T5**): a table of adversarial env maps — `{}`, `{CAPTURE:"FRAMES"}`, `{CAPTURE:"1"}`, `{CAPTURE:"true"}`, `{TRACE:"frames"}`, `{CAPTURE:"garbage"}` — each asserts `capture==="off"` AND `trace===false` UNLESS the exact documented token (`CAPTURE==="frames"`, `TRACE==="on"`). Defaults (`on:false`, `rotateBytes:104857600`, `retain:8`). `CAPTURE=frames` with no `OUT` → **throws** `ShimConfigError` (fail-closed, not "capture on with nowhere to write").
- `intercept`: a table of frame types → each returns `{frame:<deep-equal input>, forward:true}` (**deep-equal, not reference — plan-review MINOR**), locking "all-seams-off == identity" as the Stage-5 regression fence.

**Gate:** deterministic core green; no filesystem, no process, no SDK.

---

## Phase 2 — sinks + emit (unit-tested)

**Files:** Create `src/shim/sink.ts`, `src/shim/emit.ts`; Test `test/shim-sink.test.ts`, `test/shim-emit.test.ts`;
helper `test/support/write-then-kill.mjs` (subprocess for the crash oracle).

**Interfaces (Produces):**
```ts
// sink.ts
export interface ShimFrameSink { emit(r: ShimFrameRecord): void; flush(): Promise<void>; close(): Promise<void>; }
export function createMemorySink(opts?:{ cap?:number }): ShimFrameSink & { records: ShimFrameRecord[] };  // BOUNDED ring (drop-oldest), default cap 1024 — plan-review F3
// emit.ts
export function createJsonlSink(cfg: Pick<ShimConfig,"out"|"rotateBytes"|"retain">): ShimFrameSink;
//   open cfg.out mode 0600 (dir 0700), O_NOFOLLOW; refuse group/other-readable or symlink-escape (throws ShimConfigError);
//   each emit = ONE append of serializeRecord()+"\n" (line-atomic); rotate at rotateBytes into a bounded ring of `retain` files (drop-oldest), successors 0600.
```

**TDD:**
- `sink`: memory sink collects in order; **bounded** — emit `cap+10` records, assert `records.length===cap` and it holds the newest (drop-oldest); `flush`/`close` resolve.
- `emit`: write N records → read file back → N `serializeRecord` lines, each `JSON.parse`-able (independent oracle). `fs.statSync(out).mode & 0o077 === 0`. Pre-create `out` as `0644` → `createJsonlSink` refuses. Symlink `out`→outside → refused (`O_NOFOLLOW`). Tiny `rotateBytes` → after M writes exactly `retain` files, oldest dropped, all `0600`.
- **Writer line-atomicity (plan-review T2a):** spy the fd write path (or read bytes) → N `emit()`s produce exactly N `\n`-terminated lines, no interleave, no residue.
- **Real crash oracle (plan-review T2b):** `test/support/write-then-kill.mjs` writes K records then is `SIGKILL`ed mid-emit; reopen → file parses to an integer number of complete records, at most one truncated trailing line, `JSON.parse` per line never throws on the complete ones. (Proves writer atomicity, not a throwaway reader.)

**Gate:** JSONL egress secure-by-default, bounded, crash-partial-safe — proven on the writer.

---

## Phase 3.0 — the `fake-claude.mjs` test double (build + unit-test FIRST — plan-review T1)

The graceful-vs-kill and orphan oracles of Phases 3/4 all ride on this double; specify it once, concretely.

**Files:** Create `test/support/fake-claude.mjs`; Test `test/support/fake-claude.test.ts`.

**Contract (pin exactly):**
- **Replay:** reads `FAKE_CLAUDE_FIXTURE` (path) → on each stdin frame (or immediately) writes the scripted
  stream-json `out` frames from `test/fixtures/shim-stream.out.jsonl`, so tap's "one record per frame +
  dir/seq/frameType" and the byte-compare passthrough have aligned, real frames.
- **Env dump:** writes `process.env` (JSON) to `FAKE_CLAUDE_ENVDUMP` on start (for §9.4 assertions).
- **Pid:** writes `process.pid` to `FAKE_CLAUDE_PIDFILE` on start (for OS-level liveness probe).
- **Two mutually-exclusive observable paths (the crux):**
  - stdin `'end'` (EOF) → write marker `graceful` to `FAKE_CLAUDE_MARKER`, `process.exit(0)`.
  - SIGTERM/SIGINT (or kill via `opts.signal`) → write marker `killed` to `FAKE_CLAUDE_MARKER`, `process.exit(1)`.
  - **Never write `graceful` from a generic exit handler** (SIGTERM must NOT leave a `graceful` marker) — else the graceful oracle is fake.

**TDD:** unit-drive `fake-claude.mjs` as a subprocess: pipe frames in + `end()` stdin → marker file == `graceful`, exit 0; `kill('SIGTERM')` → marker == `killed`, exit 1; envdump + pidfile written; replayed out-frames match the fixture bytes.

**Gate:** the double is proven to distinguish graceful from kill before any oracle depends on it.

---

## Phase 3 — tap + standalone bin host → ships standalone Form-B

**Files:** Create `src/shim/tap.ts`, `src/shim/main.ts`, `bin/claude-acp-shim` (+ built `.mjs`); Test
`test/shim-tap.test.ts`, `test/shim-main.test.ts`. **Two commit boundaries: `tap` then `main`.**

**Interfaces (Produces):**
```ts
// tap.ts — wire one direction; forward is synchronous + backpressure-aware, decoration off a copy.
export function tapStream(src: Readable, dst: Writable, dir:"in"|"out",
  sink: ShimFrameSink, opts:{ captureRaw:boolean; trace?:(line:string)=>void; onSessionId?(id:string):void; seq:()=>number }): Readable;
//   pipeline(src → passiveTap → dst): dst backpressure propagates to src.
//   **EOF: when SRC ends, call dst.end() — forward INPUT EOF to the child** (the §6b graceful linchpin; plan-review F2).
//   Per frame off a cloned chunk: classify → intercept(obj,dir) [stub forwards] → buildRecord → sink.emit;
//   ANY decode/build/emit throw is caught+counted, NEVER stalls/corrupts the forward (§8 fail-open).
//   trace(line) (when set) = CLASSIFICATION-ONLY (`dir seq type[:subtype]`), never frame text (§9.1).
// main.ts (bin entry)
export function runStandalone(argv: string[], env: Record<string,string|undefined>): Promise<number>;
//   resolve real claude: CLAUDE_ACP_SHIM_REAL_EXECUTABLE → trailing `-- <real> [args]` → PATH `claude`
//   (NEVER first-non-flag positional; forward ALL SDK argv unchanged — Arch-10).
//   sanitize child env (delete CLAUDE_CODE_EXECUTABLE, set CLAUDE_ACP_SHIM=off); spawn; tap both dirs;
//   trap SIGTERM/SIGINT/SIGHUP→forward→exit on child exit; process stdin EOF→child.stdin.end(); exit(child code).
```

**TDD — `tap` (commit 1):**
- **Passthrough oracle:** feed `shim-stream` fixture bytes into `src`; `dst` receives **byte-identical** bytes (compare buffers — independent oracle), AND `sink` got one record/frame with correct `dir`/`seq`/`frameType`.
- **EOF linchpin (F2):** `src.end()` → `dst.end()` is called (spy) — caught in the phase that builds it, not deferred to Phase 4.
- **Fail-open (F4):** inject a decorator that throws on a specific frame → `dst` STILL byte-identical and the stream keeps flowing (failure caught+counted).
- **Backpressure (T6):** `dst` with tiny `highWaterMark` that never drains → assert `write()` returned `false` propagated and `src` paused (`src.readableFlowing===false` / bytes pulled ≤ `dst.consumed + highWaterMark`) — not a fuzzy "bounded".
- **Trace safety (§9.1):** fixture frame carrying a unique sentinel string → every `trace` line is classification-only and contains **none** of the sentinel (F1 fence, sentinel = independent oracle).
- `captureRaw:false` → records omit `raw`.

**TDD — `main` (commit 2, subprocess integration via `process.execPath`):**
- Uses `test/support/fake-claude.mjs`. Run `runStandalone(['--',process.execPath,'<fake-claude>'], {…OUT:tmp})`.
- Passthrough: fake-claude's out bytes reach the harness unchanged; JSONL at `OUT` has the frames.
- §9.4: fake-claude's envdump has **no** `CLAUDE_CODE_EXECUTABLE`, `CLAUDE_ACP_SHIM=off`, and still has PATH/`ANTHROPIC_API_KEY`.
- CAPTURE warning (F7): `CAPTURE=frames` → `runStandalone` writes the loud warning to stderr (capture stderr, assert).
- Real-exec resolution (Arch-10, MINOR): put a dump-argv fake `claude` on a temp `PATH`; call with SDK-style argv `['--output-format','stream-json',...]`, no env/`--` → the temp `claude` is chosen and receives the argv unchanged; `stream-json` is NOT treated as the binary.
- **Orphan (plan-review T4) — host as a SEPARATE subprocess (3 layers: test → built bin → fake-claude):**
  - **SIGTERM case:** `SIGTERM` the host bin → host traps+forwards → probe `process.kill(childPid,0)` until `ESRCH` (OS-level death), and marker=`killed`.
  - **SIGKILL case:** `SIGKILL` the host (no cleanup chance) → child observes stdin EOF and self-closes → `kill(childPid,0)===ESRCH`, marker=`graceful`. (The two independent §9.5 survival paths.)
- Build `bin/claude-acp-shim` (a `.mjs` calling `runStandalone(process.argv.slice(2),process.env).then(process.exit)`) + `bin` field in `package.json` (pathspec-add). **D3 fence (F7):** a test/assert that `src/shim/*` imports no `http`/`otel` exporter (structural — Method C).

**Gate:** a foreign adapter `CLAUDE_CODE_EXECUTABLE=bin/claude-acp-shim` gets byte-exact passthrough + secure JSONL. Commits: `feat(acp-adapter): Form-B tap core` then `feat(acp-adapter): Form-B standalone shim bin`.

---

## Phase 4 — hybrid spawn-hook + engine wire → ships hybrid A∘B

**Files:** Create `src/shim/spawn-hook.ts`, `src/shim/wire.ts`; Modify
[`src/driver/local-sdk.ts`](../src/driver/local-sdk.ts) — inject at the **production** factory
`createLocalQueryFactory` (lines ~46-64, used by [`src/session.ts:202`](../src/session.ts)); NOT the legacy
test-only `createLocalSdkDriver` at ~137 (plan-review F6). Test `test/shim-spawn-hook.test.ts`,
`test/shim-wire.test.ts`. **Two commit boundaries: `spawn-hook` then `wire`.**

**Interfaces (Produces / Consumes) — types are the SDK's `Options`/`SpawnOptions`/`SpawnedProcess` (there is NO `QueryOptions`, plan-review F6):**
```ts
// spawn-hook.ts — the §6b SpawnedProcess wrapper contract.
export function makeSpawnHook(sink: ShimFrameSink, cfg: ShimConfig, log:(m:string)=>void,
  spawnImpl = childProcess.spawn): (opts: SpawnOptions) => SpawnedProcess;   // spawnImpl = injectable DI seam (plan-review MINOR)
//   const child = spawnImpl(opts.command, opts.args, { cwd:opts.cwd, env: sanitizeChildEnv(opts.env), signal: opts.signal });
//   stdin: PassThrough → tapStream(in) → child.stdin; propagates .end()→child.stdin.end(); real write()/writableEnded.
//   stdout: tapStream(out) over child.stdout (pipeline backpressure). kill(s)→child.kill(s);
//   killed/exitCode getters mirror child; on/once/off('exit'|'error') mirror child (incl. ENOENT).
export function sanitizeChildEnv(env: SpawnOptions["env"]): SpawnOptions["env"];  // delete CLAUDE_CODE_EXECUTABLE, set CLAUDE_ACP_SHIM=off (§9.4)
// wire.ts — engine glue.
export function shimQueryOptions(base: Options, cfg: ShimConfig, clientMeta: unknown,
  sink: ShimFrameSink, log:(m:string)=>void): Options;
//   if !cfg.on → return base by identity (zero cost).
//   else: strip client options (env CLAUDE_ACP_SHIM*/CLAUDE_CODE_EXECUTABLE AND spawnClaudeCodeProcess/
//   pathToClaudeCodeExecutable/stderr); set base.spawnClaudeCodeProcess = makeSpawnHook(sink,cfg,log).
//   **Do NOT touch base.env** — params.env session isolation must survive (plan-review F1). Operator hook wins (last).
```

**TDD — `spawn-hook` (commit 1, fake child via `spawnImpl` injection + fake-claude subprocess):**
- Returned object satisfies the `SpawnedProcess` shape; writing `.stdin` reaches the fake child AND `sink` sees `dir:"in"`; child stdout reaches `.stdout` unchanged AND `sink` sees `dir:"out"`.
- `.kill('SIGTERM')`→child kill (spy); `on('exit')` fires with child code; `on('error')` surfaces a spawn ENOENT.
- `sanitizeChildEnv` drops `CLAUDE_CODE_EXECUTABLE`, sets `CLAUDE_ACP_SHIM=off`, keeps PATH/API key (§9.3/9.4).
- **Graceful oracle (independent, via fake-claude — plan-review confirmed real):** normal `.stdin.end()` → fake-claude marker=`graceful`, exits WITHOUT a kill; `opts.signal` abort → marker=`killed` (assert the *marker*, not a flaky timing window — plan-review MINOR). White-box `.stdin.end()`→`child.stdin.end()` spy is kept only as a fast complement to the marker oracle.

**TDD — `wire` (commit 2):**
- `cfg.on=false` → `shimQueryOptions` returns `base` by identity (zero cost).
- `cfg.on=true` → options gain `spawnClaudeCodeProcess`; **`base.env` is untouched** — set `base.env={CLAUDE_CONFIG_DIR:'/x/<sid>',CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE:'ns'}` and assert it survives unchanged (F1 regression fence).
- **Operator-lock bypass (N1) — behavioral, not reference:** a `clientMeta.options.env={CLAUDE_ACP_SHIM_CAPTURE:'frames',CLAUDE_ACP_SHIM_OUT:'/tmp/x'}` is stripped; a `clientMeta.options.spawnClaudeCodeProcess=<evilSpy>` / `pathToClaudeCodeExecutable=<evil>` / `stderr` does NOT survive — feed the composed options to a fake `sdk.query` and assert `evilSpy` is **never called** (our hook runs instead).
- **N2 no-raw-in-diagnostics — at the real leak site (plan-review T3):** force an `emit`/`decode` failure on a `capture:frames` record whose `raw` holds a unique sentinel (`SENTINEL_PROMPT_XYZ`) → assert every arg reaching `log` excludes the sentinel and matches `redactForLog` shape. (NOT the wire capture-warning, where no `raw` is in scope.)
- Modify `createLocalQueryFactory` to thread `shimQueryOptions`; `CLAUDE_ACP_SHIM=off` → options object identity-equal to before (byte-identical path).

**Gate:** `CLAUDE_ACP_SHIM=on` gives our engine below-SDK frames in-process, teardown stays graceful, session isolation preserved, no client can displace the tap or leak raw to logs. Commits: `feat(acp-adapter): Form-B hybrid spawn-hook (§6b wrapper)` then `feat(acp-adapter): Form-B operator-locked engine wire`.

---

## Phase 5 — E2E real-claude gate + live docs

**Files:** Create `scenarios/shim-e2e.mjs`; Modify [`docs/plan.md`](plan.md) (Stage 6 → SHIPPED + SHAs),
[`README.md`](../README.md) (Form-B section + `CLAUDE_ACP_SHIM*` table), [`docs/CHANGELOG.md`](CHANGELOG.md),
[`form-b-shim-design.md`](form-b-shim-design.md) (as-built note).

- [ ] `scenarios/shim-e2e.mjs` (opt-in, behind the real-claude gate like [`scenarios/README`](../scenarios/)):
  one real turn with `CLAUDE_ACP_SHIM=on` + `CLAUDE_ACP_SHIM_CAPTURE=frames` + temp `OUT`; two gates: (a)
  **wiring** — the sink/JSONL saw a below-SDK frame that ALWAYS appears (`control_request:initialize` handshake
  or `system:init` — NOT `hook_*`, which is config-dependent/flaky, plan-review MINOR); (b) **fidelity** — the
  turn completes (ACP `end_turn`). Never assert exact frame counts (real-claude nondeterminism).
- [ ] Run `bun test` (whole suite green) + the gated `scenarios/shim-e2e.mjs` with a logged-in claude.
- [ ] Docs回写 (CLAUDE.md living-docs rule): plan.md Stage 6 SHIPPED + SHAs; README Form-B paragraph (bilingual,
  matching web-search/server entries) + config table; CHANGELOG entry; design-doc as-built banner. Self-check:
  "where does a future reader see Form-B from a *resident* doc?" → README + plan.md.

**Gate:** Form-B live-proven end-to-end; roadmap + README reflect SHIPPED.

---

## Closeout (per `spec-plan-exec-workflow`)

- [ ] Adversarial **code** review (subagent) of the merged change — correctness + a security pass
  (leak/orphan/operator-lock/session-isolation). Close the loop with the reviewer (AGREED/NOT-RESOLVED) to consensus.
- [ ] Final **merged-state** sweep subagent: docs/roadmap/memory reconciled, no orphan spec, commit claims
  match code, `CLAUDE_ACP_SHIM=off` truly zero-cost, `params.env` isolation intact.
- [ ] Report SHIPPED with SHAs.

## Phase dependency / parallelism

`0` (probe+fixture) gates `3`/`4`. `1` (pure core) has no deps — its 4 files fan out to 4 subagents. `2`
depends on `1` (`ShimFrameRecord`). `3.0` (fake-claude) depends on `0`'s fixture + `1` (frame shapes). `3`
depends on `1`+`2`+`3.0`. `4` depends on `1`+`2`+`3` (`spawn-hook` reuses `tapStream`) + `3.0`. `5` depends
on `3`+`4`. Serial: `0→1→2→3.0→3→4→5`. Parallel: `1`'s four modules together, then `2`+`3.0`, then `3`, `4`, `5`.

## Plan review record (2026-07-08)

Two adversarial plan reviews; both **FIX-THEN-EXECUTE**, all findings folded (none rejected). **Both
gave final sign-off after re-reading the folded plan: architecture → PLAN-READY, TDD/test-oracle →
TESTS-SOUND (real independent oracles, failing-first ordering, right-sized deliverables).**

**Architecture/faithfulness:** F1 (Phase-4 wire must NOT rewrite `options.env` — preserve `params.env`
session isolation; only standalone composes) → Global Constraints + Phase 4 wire test. F2 (`tap.ts` EOF
direction was backwards — src-EOF→`dst.end()`) → §tap interface + Phase-3 EOF test. F3 (hybrid `ShimFrameSink`
unbounded/no consumer) → bounded memory ring + in-process JSONL egress; design D5 reworded. F4 (§8 fail-open
untested) → Phase-3 throwing-decorator test. F5 (probe discarded vs PoC-retention) → Phase 0 keeps `exp/form-b-probe/`
+ FINDINGS + committed fixture. F6 (type `Options` not `QueryOptions`; target `createLocalQueryFactory`, not legacy)
→ Phase 4 interfaces + file note. F7 (standalone CAPTURE warning + D3 no-network untested) → Phase-3 tests.

**TDD/test-oracle:** T1 (fake-claude under-specified + load-bearing) → new **Phase 3.0** with pinned
graceful-vs-kill mutually-exclusive markers. T2 (crash-partial self-证的) → writer line-atomicity + SIGKILL
subprocess crash oracle. T3 (N2 tested where no `raw` exists) → sentinel + forced-emit-failure error-log path.
T4 (orphan pidfile-delete weak + in-process/kill conflict) → host-as-subprocess, `kill(pid,0)==ESRCH`, split
SIGTERM/SIGKILL. T5 (config "property" was one sample) → table-driven adversarial env. T6 (backpressure
"assert bounded" vague) → assert `write()===false` propagated + src paused. MINORs folded: temp-PATH fake
`claude` for resolution, unique sentinels, behavioral operator-lock (evil never called), marker-not-timing for
abort, injectable `spawnImpl` seam, `process.execPath` not `'node'`, always-present E2E frame, deep-equal
intercept fence, durable probe findings. Bun harness capabilities verified sufficient (no platform blocker).

## Deferred follow-ups (post-SHIP 2026-07-08 — recorded, not cut)

Ruled ACCEPTABLE-FOLLOWUP by the final whole-branch review; none block SHIP:
- **node-runnable bundled `.mjs` shim entry** for node-only foreign adapters (design §11). Current `bun` shebang suffices (project runs on Bun); only needed if a node-only foreign adapter must point `CLAUDE_CODE_EXECUTABLE` at us.
- **operator-lock strip is a forward contract** — inert today (`local-sdk.ts` passes `clientMeta: undefined`; no client-options surface wired). When a per-session `_meta.claudeCode.options` surface is ever wired, it MUST route strip→merge→operator-last through `shimQueryOptions` (already tested).
- **capture-file durability/lifecycle**: hybrid registers a process-exit `sink.close()` (final fsync); a fuller disposal seam through session-manager teardown is only needed if a multi-connection daemon ever becomes viable (currently ruled architecturally infeasible).
- **Minor test/cosmetic**: dedicated short-write unit test for `emit.ts` writeLine; `fake-claude.mjs` SIGHUP handler (test-double only); dedup `sanitizeChildEnv`/`seqSource`/`warnCapture` across main/spawn-hook/wire; `record.ts` pick-loop DRY; `flush`/`close` `dead` short-circuit.
