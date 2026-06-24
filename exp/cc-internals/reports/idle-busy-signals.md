# Claude Code idle/busy signals — what the binary actually exposes

> Part of `exp/cc-internals/` — this session's reverse-engineering of Claude Code internals. Scripts cited as `../tools/…` live in this item. Raw extracted data and large capture artifacts (`refs/claude-code-2.1.175/…` — `bundle.js`, `strings-n6.txt`, `*.raw`, `*.jsonl`, `*.log`) are **local-only / gitignored** (proprietary-derived); regenerate them with the tools. Builds: CLI 2.1.175 (static extract + live capture; the static binary was the file mislabeled `2.1.92`, since corrected).

Reverse-engineered from the Claude Code 2.1.175 bun binary (see `../README.md` for method). This
answers: *can an external process tell whether an interactive `claude` session is busy (mid-turn)
or idle, at finer granularity than the documented turn-boundary hooks?*

## TL;DR

- Claude Code **does** maintain a fine-grained internal busy flag — `isCLIActive` on a singleton
  activity tracker (`class b4H`). It is **true exactly while the working spinner is on screen**,
  bracketed per operation, far finer than the `Stop`/`UserPromptSubmit` turn boundaries.
- **EMPIRICALLY VERIFIED** (live build 2.1.175, raw pty capture — see next section): the busy/idle
  state is pushed to the terminal as the **OSC 0 title's leading glyph** — an animating braille
  frame (`⠂⠐…`, U+2800 block) while **busy**, the sparkle `✳` (U+2733) while **idle** — followed
  by the session title. This is the universal, always-on channel (every terminal has a title).
- The code also defines **OSC 1337 (iTerm2 progress)** and **OSC 133 (semantic prompt)** paths,
  but they are **capability-gated** (`TSH()` / `zAH()`) and did **not** fire in the captured
  session — they only emit to terminals that pass capability detection. The title-glyph fired
  reliably regardless.
- Also surfaced: the OTEL counter `claude_code.active_time.total` (cumulative, poll-only), and the
  spinner glyph in the body (scrapeable but fragile).

## EMPIRICAL RESULT — pty capture (live 2.1.175)

Reproduce with `../tools/pty-capture.py` (spawns `claude` on a PTY we own, captures raw bytes,
decodes OSC). A namespace-isolated session (`CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=test-…`)
presenting as iTerm2, given the prompt "Reply with exactly: ok":

```
OSC 0 title timeline:  IDLE → BUSY → BUSY → BUSY → BUSY → BUSY → IDLE
  '0;✳ Claude Code'                  -> IDLE   (sparkle ✳, app name, before the turn)
  '0;⠂ Claude Code'                  -> BUSY   (braille spinner frame, turn started)
  '0;⠐ Brief acknowledgment request' -> BUSY   (session auto-titled mid-turn)
  '0;✳ Brief acknowledgment request' -> IDLE   (sparkle ✳, turn done)
OSC 1337: absent.   OSC 133: absent.   (capability-gated; synthetic pty didn't pass the gate)
```

So the **robust, always-present external busy/idle signal is the OSC 0 title glyph**:
`✳`=idle / `⠿`(any braille)=busy. Parse the title stream from the pty:

```
ESC ] 0 ; <glyph> <space> <session title> BEL
       glyph ∈ U+2800..U+28FF  -> BUSY
       glyph == U+2733 (✳)     -> IDLE
```

> NB this **corrects** an earlier static read of 2.1.175 ("title only changes via `/rename`,
> `terminalTitleFromRename`"). There is a separate, always-on title-update path that writes the
> state glyph + auto-generated session title; the `/rename` gate only governs user-driven renames.
> (Static bundle and live build are the **same version, 2.1.175** — the `2.1.92` filename was a stale
> mislabel, not an older build; so this wasn't version drift. The earlier static read simply missed the
> always-on path; the live capture is authoritative as empirical truth.)

## Terminal escape signaling — the code paths (static, 2.1.175)

Claude Code's terminal module (`bundle.js`, grep `SEMANTIC_PROMPT`, `MSH.PROGRESS`) defines an
OSC code table and two *additional* (capability-gated) protocols for busy/waiting state:

```js
WO = { …, HYPERLINK:8, SEMANTIC_PROMPT:133, GHOSTTY:777, ITERM2_PROPRIETARY:1337, TAB_STATUS:21337 }
MSH = { NOTIFY:0, BADGE:2, PROGRESS:4 }                 // iTerm2 OSC 1337 subcommands
jSH = { CLEAR:0, SET:1, ERROR:2, INDETERMINATE:3 }      // progress states
bj(code, ...args) => `${ESC]}${code};${args.join(';')}${ST}`   // ST is BEL, or kitty variant
BZ(s)            => wraps s in `ESC P tmux; …` passthrough so it survives tmux
```

**1. OSC 1337 progress — the BUSY indicator.** A hook maps a state string to an escape, wrapped in
`BZ()` for tmux passthrough, gated by terminal capability `TSH()`:

```js
"indeterminate" -> bj(1337, 4, INDETERMINATE, "")  // ESC]1337;4;3 ST  -> busy, unknown duration
"running"       -> bj(1337, 4, SET, pct)           // ESC]1337;4;1;NN  -> busy with %
"completed"     -> bj(1337, 4, CLEAR, "")          // ESC]1337;4;0     -> done/idle
"error"         -> bj(1337, 4, ERROR, pct)
```

This is the iTerm2/WezTerm "progress in the tab/dock" protocol (cousin of Windows-Terminal
`OSC 9;4`). `indeterminate/set` = busy, `clear` = idle. Pushed on the edge.

**2. OSC 133 semantic prompt — the WAITING marker.** Gated by `!zAH() && terminal!=="WezTerm"`:

```js
H(bj(SEMANTIC_PROMPT,"A","redraw=0"))               // ESC]133;A  -> prompt starts (waiting for input)
H(bj(SEMANTIC_PROMPT,"C") + bj(SEMANTIC_PROMPT,"D")) // ESC]133;C + ;D -> command-start / command-end
```

`133;A` marks "a fresh input prompt is here" → Claude is idle/waiting. `133;C`/`133;D` bracket
command execution. This is the FinalTerm/iTerm2 shell-integration protocol; terminals use it for
prompt navigation and "command finished" notifications.

**3. Discrete attention notifications.** Separate subsystem (`preferredNotifChannel`) with channels
`terminal_bell` (BEL), `iterm2` / `iterm2_with_bell` (OSC 1337 `NOTIFY`), `kitty` (OSC 99),
`osascript` (macOS), `notify-send` (Linux) — fired on `idle_prompt` / `permission_prompt`
(needs-your-attention), i.e. the "waiting for user" event.

### Consuming it externally

If you own the pty (you launched `claude` inside it, directly or via tmux — `BZ()` makes the
escapes survive tmux), parse the byte stream for `ESC ] 1337 ; 4 ; {3|1}` (busy) vs `… ; 0`
(idle), and/or `ESC ] 133 ; A` (at prompt). This is a stable protocol, not UI rendering, so it
does not drift with themes/verbs/width the way spinner-scraping does. Caveat: emission is gated by
CC's terminal-capability detection — present the pty as a supported terminal (e.g. `TERM_PROGRAM`)
so the gates pass. Still does **not** solve waking a fully-idle session — orthogonal problem.

## The tracker (`class b4H`, singleton)

Recovered verbatim (minified) — see `refs/claude-code-2.1.175/raw/active-time-tracker-b4H.txt` and
`refs/claude-code-2.1.175/bundle.js` (grep `USER_ACTIVITY_TIMEOUT_MS`):

```js
class b4H {
  activeOperations = new Set;
  lastUserActivityTime = 0;
  isCLIActive = false;
  USER_ACTIVITY_TIMEOUT_MS = 5000;          // 5s activity window

  recordUserActivity() {                     // keystrokes / prompt submits
    if (!this.isCLIActive && this.lastUserActivityTime !== 0) {
      let gap = (now() - this.lastUserActivityTime) / 1000;
      if (gap > 0 && gap < 5) activeTimeCounter.add(gap, { type: "user" });
    }
    this.lastUserActivityTime = now();
  }

  startCLIActivity(id) {                      // an operation begins
    if (this.activeOperations.has(id)) this.endCLIActivity(id);
    let wasEmpty = this.activeOperations.size === 0;
    this.activeOperations.add(id);
    if (wasEmpty) { this.isCLIActive = true; this.lastCLIRecordedTime = now(); }
  }

  endCLIActivity(id) {                        // an operation ends
    if (this.activeOperations.delete(id), this.activeOperations.size === 0) {
      /* record elapsed CLI active duration, isCLIActive = false */
    }
  }

  async trackOperation(id, fn) { this.startCLIActivity(id); try { return await fn() } finally { this.endCLIActivity(id) } }
}
```

### What flips it busy

The decisive caller is the **spinner** itself (grep `startCLIActivity` in `bundle.js`):

```js
let id = "spinner-" + q;
fr.startCLIActivity(id);
return () => fr.endCLIActivity(id);   // cleanup when spinner unmounts
```

Also `startCLIActivity("print-ask")` in headless `-p` mode, and the generic `trackOperation`
wrapper. So:

> **`isCLIActive === (activeOperations.size > 0) === (spinner visible) === "agent is busy".`**

This brackets *each operation*, so it is strictly finer than the documented hooks, which only fire
at `Stop` (turn end) and `UserPromptSubmit` (turn start).

### Two activity classes

- `type:"user"` — human input gaps under the 5s window count as active time.
- CLI/agent — bracketed operation durations (`startCLIActivity`…`endCLIActivity`).

These feed the metric defined as:

```js
m$.activeTimeCounter = meter.createCounter("claude_code.active_time.total",
  { description: "Total active time in seconds", unit: "s" });
```

## The external surface (OpenTelemetry)

Full metric/event namespace recovered from the binary (grep `claude_code\.` in `refs/claude-code-2.1.175/strings-n6.txt`):

```
claude_code.active_time.total      <-- the busy/idle-derived counter
claude_code.tool.blocked_on_user   <-- time a tool waited on a human (permission)
claude_code.interaction
claude_code.llm_request
claude_code.tool.execution
claude_code.token.usage      .cost.usage   .session.count
claude_code.subagent.spawn   .mcp.rpc      .hook   .events   .tracing
```

To consume busy/idle externally you would enable OTEL metrics export and **watch
`active_time.total` advance (busy) vs plateau (idle)** — a polled, derived signal, not an edge.
`claude_code.tool.blocked_on_user` is a related useful one (distinguishes "busy working" from
"stalled waiting for a human").

## Coarse / unrelated idle knobs (don't confuse with the above)

- `CLAUDE_CODE_IDLE_THRESHOLD_MINUTES` (default **75**) + `CLAUDE_CODE_IDLE_TOKEN_THRESHOLD`
  (default **1e5** tokens): drive a long-idle *away-summary* feature, not live busy/idle.
- `Notification` hook matcher `idle_prompt` ("Claude is done and waiting for your next prompt"):
  state-based turn-end notification, no timer — same granularity as `Stop`.
- `CLAUDE_STREAM_IDLE_TIMEOUT_MS` / `CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS`: API stream-stall
  watchdogs, unrelated to UI idle.
- `lastActivityTimestamp` / `maybeStartIdleTimer` / `enterIdle` near `channelzInfoTracker`,
  `LoadBalancingCall`, `ConnectivityState`: **vendored grpc-js** connection management — NOT
  Claude's UI state. Don't conflate.

## Bottom line for the neighbors/intercom design question

The hooks aren't unsatisfying because the granularity doesn't exist — it does (`isCLIActive`,
spinner-precise) — and it isn't even unexposed: Claude Code **pushes** the busy↔waiting edges to
its controlling terminal as **OSC 1337 progress** (`indeterminate/set` busy → `clear` idle) and
**OSC 133 semantic-prompt** markers (`133;A` = at prompt/waiting). A supervisor that owns the pty
(directly or via tmux — the escapes are tmux-passthrough wrapped) can parse these edges from a
stable protocol, no glyph scraping or OTEL polling required.

The genuine limits for a peer-liveness layer are narrower:
1. You must **own the pty** — you can read these escapes only from sessions you launched inside a
   terminal you control; peers that started independently emit them to their own ttys, out of reach.
2. Emission is **gated by CC's terminal-capability detection** — present the pty as a supported
   terminal so the gates pass.
3. None of this solves **waking** a fully-idle session — still no documented mechanism.

Ranked options to detect a peer's busy/idle: **(a) parse the OSC 0 title glyph from its pty**
(empirically the always-on channel: `✳`=idle / braille=busy) > (b) OSC 1337/133 if the terminal
passes CC's capability gate (cleaner protocol, but not guaranteed to fire) > (c) the
`session.status_running`/`session.status_idle` events over the IDE SSE bridge (cleanest of all, but
GUI/SDK path — see `vscode-extension-ipc.md`) > (d) poll `claude_code.active_time.total` OTEL
counter > (e) scrape the spinner glyph (fragile) > (f) turn-boundary hooks (coarse, but the only
one needing no pty ownership).
