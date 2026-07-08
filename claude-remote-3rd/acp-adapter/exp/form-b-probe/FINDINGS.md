# Form-B Phase 0 — `spawnClaudeCodeProcess` graceful-teardown probe (D7 / design §6b)

**Status: PASS.** The single most load-bearing bet of the Form-B hybrid shim is proven on a real,
logged-in `claude` (CLI 2.1.202, SDK `@anthropic-ai/claude-agent-sdk`, linux-x64 sidecar binary).

Run: `node exp/form-b-probe/probe.mjs` from `acp-adapter/` (resolves the local SDK). One billed turn.
Machine-readable dump of this run: [`probe-result.json`](./probe-result.json).

## The three claims — all confirmed

1. **The SDK calls `options.spawnClaudeCodeProcess(o)` with a resolved `{command, args, cwd, env, signal}`.** [PASS]
2. **A wrapped `SpawnedProcess` (PassThrough stdin/stdout piped to a REAL child) flows frames end-to-end.** [PASS]
   6 stream-json frames observed on the child's stdout tap; the turn completed with result `"Hi"`.
3. **Propagating stdin `.end()` triggers the CLI's GRACEFUL shutdown, not the ~2 s hard-kill.** [PASS]
   Child exited **70.2 ms** after stdin EOF, `code=0 signal=null`, and the SDK **never called `kill()`**.
   70 ms is far under the ~2 s (`GRACEFUL_EXIT_TIMEOUT_MS`) grace window => the graceful path fired, not force-kill.

## Confirmed `opts` (SpawnOptions) shape — real values from this run

| field | value observed |
|---|---|
| `command` | `.../node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude` (the SDK's **bundled platform sidecar binary**, NOT `~/.local/bin/claude` and NOT `CLAUDE_CODE_EXECUTABLE`) |
| `args` | `["--output-format","stream-json","--verbose","--input-format","stream-json","--permission-mode","default"]` |
| `cwd` | `undefined` (this query set no `cwd`; `spawn` then inherits `process.cwd()`. A per-session `options.cwd` WOULD arrive here) |
| `env` | object of **134 keys** (approx `process.env` + SDK additions). `ANTHROPIC_API_KEY` was **absent** — auth came from the logged-in CLI credential store, not env (`apiKeySource:"none"`, `tokenSource:"ANTHROPIC_AUTH_TOKEN"`) |
| `signal` | a real `AbortSignal` — the SDK's **forwarded** `ProcessTransport` signal (per sdk.d.ts SpawnOptions, it aborts only AFTER stdin-EOF + grace, so passing it straight to `spawn({signal})` is safe). It did NOT fire in the happy path |

## `SpawnedProcess` methods the SDK actually exercised

Observed (each wrapper member logged on access):

```
stdin, stdout, exitCode, killed, on:exit, once:exit, on:error, once:error, off:error
```

Notes for the Phase-4 wrapper:
- **`stdin` / `stdout` getters** are read (the taps). Must return the PassThrough-wrapped streams.
- **`killed` and `exitCode` getters** ARE read by the SDK — implement both (delegate to child).
- The SDK registers **both `on` and `once`** for **`'exit'`** and **`'error'`**, and calls **`off('error', ...)`** during cleanup. Implement `on`/`once`/`off` for both events, delegating to the child.
- **`kill(signal)` was NOT invoked** in the graceful path — but it is part of the interface and WILL be
  called on abort/force teardown, so it must exist and delegate to `child.kill(signal)`.
- `off('exit', ...)` was NOT observed this run; still implement it (interface completeness).

## Graceful-teardown mechanics — what makes it work (Phase-4 MUST honor)

- **`inTap.pipe(child.stdin)` with pipe's default `end: true` is load-bearing.** When the SDK calls
  `stdin.end()` on our returned PassThrough (`inTap`), the pipe forwards EOF to the child's real stdin.
  The CLI treats stdin EOF as its shutdown signal and exits cleanly (70 ms here). **If Phase 4 ever pipes
  with `{ end: false }`, EOF will NOT reach the child**, the CLI will hang, and the SDK's ~2 s
  force-kill (via the forwarded `signal`) becomes the only exit — the exact failure this probe rules out.
- Do **not** attach the forwarded `o.signal` anywhere that force-kills earlier than stdin EOF; passing it to
  `spawn({ signal })` is correct (SDK guarantees it aborts only after the grace window).
- `stdio: ['pipe','pipe','inherit']` — child stderr inherited (diagnostics to the host's stderr; never the wire).

## Timing (this run)

| moment | value |
|---|---|
| stdin EOF -> child `exit` | **70.2 ms** (graceful; budget is ~2000 ms) |
| child exit | `code=0, signal=null`, `kill()` calls: **0** |
| total wall time (model turn) | 4131 ms (dominated by the model generating "Hi"; unrelated to teardown) |

## Fixture provenance (`test/fixtures/shim-stream.{in,out}.jsonl`)

Captured by tapping the raw bytes on this same run:
- **`shim-stream.in.jsonl`** (258 B, 2 frames) — bytes the SDK wrote to the child's stdin:
  `control_request:initialize`, then `user`. (String-prompt path: initialize + one user message, then EOF —
  no interrupt/close control frames.)
- **`shim-stream.out.jsonl`** (32.7 KB, 6 frames) — bytes the child wrote to stdout:
  `control_response`, `system:hook_started`, `system:hook_response`, `system:init`, `assistant`, `result:success`.

**Caveat for Phases 1/3:** the two `system:hook_*` frames come from the **operator's ambient global hook
config** (user `~/.claude/settings.json`), not from anything the shim/SDK query set — they are
environment-specific. Per the repo's `intercom-test-discipline` (**test behavior/structure, not byte-pinned
template text**), Phase 1/3 replay assertions should key on **frame *types* / byte-exact *passthrough*
(bytes in == bytes out)**, NOT on the exact frame *set* matching this capture. The fixture's value is being
real, valid NDJSON with representative frame variety to push through the tap — not a canonical frame list.

## Phase-4 gotchas (carry-forward)

1. **`o.command` is the SDK's own resolved path** (bundled sidecar binary by default). The shim spawns exactly
   `o.command`/`o.args` as handed in — do NOT re-resolve or override the path. (Client-supplied
   `pathToClaudeCodeExecutable`/`spawnClaudeCodeProcess` are stripped upstream per Global Constraints §9.2;
   whatever the SDK computes is authoritative here.)
2. **`o.cwd` may be `undefined`** — pass it straight to `spawn` (undefined => inherit); don't coerce to `""`.
3. **`o.env` is the full ~134-key env** and is where the child-env sanitize (§9.4: delete
   `CLAUDE_CODE_EXECUTABLE`, set `CLAUDE_ACP_SHIM=off`, keep PATH/HOME/`ANTHROPIC_API_KEY`) must operate.
   `ANTHROPIC_API_KEY` may legitimately be absent (logged-in credential store) — keep it *if present*, don't require it.
4. **Pipe stdin with default `end:true`** (see graceful mechanics) — this is the whole bet; a `{end:false}`
   regression silently degrades every teardown to the 2 s force-kill.
5. **`killed`/`exitCode` getters and `on`/`once`/`off` for both `'exit'` and `'error'` are all exercised** —
   the wrapper must implement the full `SpawnedProcess` surface, not just `stdin`/`stdout`/`kill`.
