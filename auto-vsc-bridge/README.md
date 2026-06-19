# auto-vsc-bridge

A local **automation bridge** into a single VS Code window.

Any automation — a Claude Code slash command, an MCP server, a shell script —
can use it to drive VS Code's full command surface inside a *specific* window,
without depending on the broken `code --open-url` path or the Claude extension's
unreliable `vscode://…/open` URI route.

## How it works

- Runs in **every window's extension host** (`onStartupFinished`).
- Opens an **authenticated localhost HTTP endpoint** (`127.0.0.1:<random port>`).
- Advertises it via a lockfile `~/.claude/auto-vsc-bridge/<port>.lock`:

  ```json
  {
    "port": 51234,
    "token": "…",
    "windowId": "…",
    "exthostPid": 3780862,
    "workspaceFolders": ["/home/xp/src/neighbors"],
    "ideName": "Visual Studio Code",
    "focused": true
  }
  ```

### Knowing which window you are (the hard part, solved)

A Claude session has **no env var** binding it to a window, and Claude's own IDE
lockfiles (`~/.claude/ide/<port>.lock`) all carry the *shared* `server-main`
pid — so they only disambiguate by workspace folder (ambiguous when two windows
share one). The robust key is the **extension-host pid**, unique per window.

This extension's `process.pid` **is** that pid. A session finds *its own* window by
walking its process ancestry to the first `--type=extensionHost` ancestor, then
matching `exthostPid` in the lockfiles. `focused` + `workspaceFolders` are
secondary hints.

## Endpoints

All require header `x-bridge-token: <token from lockfile>`. Bound to 127.0.0.1.

| Method · path        | Body                                        | Effect |
|----------------------|---------------------------------------------|--------|
| `GET /whoami`        | —                                           | This window's identity |
| `POST /exec`         | `{command, args?}`                          | `vscode.commands.executeCommand(command, ...args)` |
| `POST /spawnSession` | `{prompt \| promptFile, sessionId?, newWindow?}` | Open a native Claude tab with an initial prompt (N route) |

`/exec` is the generic escape hatch; `/spawnSession` is a convenience built on it.

## Status

**M0 / untested scaffold.** Open questions still to validate live:
1. Does `claude-vscode.editor.open(undefined, prompt)` **auto-send** the prompt,
   or just pre-fill the box? (If pre-fill, add a send step.)
2. `newWindow` via `workbench.action.moveEditorToNewWindow` behaviour.
3. Reachability of this localhost endpoint from a WSL Claude session (the Claude
   IDE WS mechanism strongly implies yes).

## Install (dev)

Zero dependencies (Node built-ins + `vscode` API), no build step.

```bash
# symlink or copy into the VS Code (server) extensions dir, then reload the window
ln -s "$PWD" ~/.vscode-server/extensions/neighbors.auto-vsc-bridge-0.0.1
# Command Palette → Developer: Reload Window
```

> ⚠️ Reloading a window **restarts the Claude sessions in it**. Install/test in a
> window you are not actively depending on, or accept the reload.

## Security

`/exec` can run arbitrary VS Code commands → token-gated, localhost-only, lock is
`0600`. Single-user dev tool; do not expose the port beyond loopback.
