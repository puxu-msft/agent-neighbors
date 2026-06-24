# Claude Code VSCode extension — how it talks to the CLI (and does it use the OSC scheme?)

> Part of `exp/cc-internals/` — this session's reverse-engineering of Claude Code internals. Scripts cited as `../tools/…` live in this item. Raw extracted data and large capture artifacts (`refs/claude-code-2.1.175/…` — `bundle.js`, `strings-n6.txt`, `*.raw`, `*.jsonl`, `*.log`) are **local-only / gitignored** (proprietary-derived); regenerate them with the tools. Builds: CLI 2.1.175 (static extract + live capture; the static binary was the file mislabeled `2.1.92`, since corrected).

Analysis of `anthropic.claude-code-2.1.178` (`~/.vscode-server/extensions/...`,
`extension.js` 2.2 MB + `webview/`), cross-checked against the CLI binary (2.1.175 extract).

> **⚠️ SUPERSEDED IN PART by empirical findings — see
> [`ide-cli-ipc-channels.md`](ide-cli-ipc-channels.md).** This doc was static-only and conflated
> two things the PoCs later separated: (1) the **IDE lockfile-WS** channel carries editor MCP tools,
> **not** agent status; (2) `session.status_*` belong to the **cloud managed-agents API**
> (`/v1/sessions/<id>/events`), not the local IDE bridge. The "be the IDE to get session.status"
> implication at the bottom is **wrong** — keep this doc for the IPC/transport detail, but trust
> `ide-cli-ipc-channels.md` for which channel carries what.

## Question

Does the VSCode extension use the terminal OSC busy/idle scheme (OSC 0 title glyph / OSC 1337 /
OSC 133) that the interactive CLI uses?

## Answer: No — it uses a structured IPC bridge, not terminal escapes

`extension.js` contains **zero** references to `1337`, `SEMANTIC_PROMPT`, `OSC 133`, `OSC 633`.
The panel is a **webview**, not a terminal, so there is no tty to carry escapes. Instead it uses a
structured transport and explicit state events.

### Transport: a local SSE / WebSocket bridge discovered via lockfile + env

- The extension writes a **lock file** and sets **`CLAUDE_CODE_SSE_PORT`** in the environment:
  ```js
  log(`Created lock file at ${s}`);
  await setEnv(r, "CLAUDE_CODE_SSE_PORT", String(n));   // n = server port
  ```
- The CLI side reads it (confirmed in the CLI binary, `strings`/`bundle.js`):
  ```js
  let q = process.env.CLAUDE_CODE_SSE_PORT, K = q ? parseInt(q) : null; …  // GP8()
  ```
  `CLAUDE_CODE_SSE_PORT` is also in the CLI's env-propagation allowlist alongside `WT_SESSION`,
  `FORCE_CODE_TERMINAL`, etc. The CLI discovers the IDE server (`ide_*`, `CLAUDE_CODE_IDE*`,
  182× `lockfile` references) and connects to it.
- Markers in `extension.js`: `WebSocket`, `createServer`, `sse`(33×), `CLAUDE_CODE_SSE`,
  `stream-json`, `--output-format`, `sdk`(17×), `query(`, `control_request`/`control_response`.

### Busy/idle is a first-class event, not an escape

The extension consumes explicit session-status events off the stream:

```js
… a.event === "session.status_running"      // BUSY
|| a.event === "session.status_idle"         // IDLE / waiting
|| a.event === "session.status_rescheduled"
```

The **CLI emits these** (binary: `session.status_running` ×6, `session.status_idle` ×22). The
CLI even ships SDK example code consuming them:

```python
elif event.type == "session.status_idle":
    print("\n--- Agent idle ---")
    break
# (note in the binary: "~1–3s indexing lag between session.status_idle and files.list output")
```

Plus Anthropic-API stream events (`message_start` / `message_delta` / `message_stop` / `result`)
for token-level streaming, and `control_request`/`control_response` for the agent control
protocol.

## The two-world picture

| | Terminal CLI (pty) | VSCode extension / SDK |
|---|---|---|
| Medium | tty byte stream | local SSE/WebSocket bridge |
| Busy/idle signal | **OSC 0 title glyph** (`✳`=idle / braille=busy); OSC 1337/133 if gated-in | **`session.status_running` / `session.status_idle`** events |
| Discovery | n/a (it owns the tty) | lockfile + `CLAUDE_CODE_SSE_PORT` |
| Robustness | escape parsing, capability-gated | named events, structured |

Same concept (tell the outside world "busy vs waiting"), two implementations, each native to its
medium. The GUI/SDK channel is strictly cleaner.

## Implication for the neighbors/intercom liveness problem

The cleanest way to get a peer's busy/idle is **not** OSC scraping — it's to **be the IDE**: launch
the peer CLI with `CLAUDE_CODE_SSE_PORT` (and the lockfile handshake) pointing at a small SSE
server you run, and receive `session.status_running` / `session.status_idle` directly as events.
Caveats: this is the semi-internal IDE-integration protocol (version-dependent, undocumented as a
public API), and it requires you to launch the peer with that env — so it fits a supervisor that
spawns peers, not peers that start independently. Still, it is far more robust than parsing escapes
or scraping the spinner, and it is the same channel Anthropic's own GUI relies on.
